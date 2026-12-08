// Storage, flushing and sends for Main's digest (lib/main-digest.ts). Held relays live in
// bot_digest_items (#36), keyed by the bot and the conversation they were sent to.
//
// Delivery is at least once, never zero: a send claims its rows (claimed_at, a lease) and stamps
// flushed_at only after BB accepted it. A failed send releases the claim; a claim left behind by a
// process that died mid-send is cleared at the next start, and an expired lease is taken again. Rows
// BB accepted are never put back, even if bookkeeping after the send fails.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotMetadata } from "../contract";
import { errorText, isNotFound } from "./boundary";
import { readRow, readRows } from "./sql-store";
import { sendFromThread } from "./plugin-send";
import { reviewerBot } from "./raises";
import { dispatchAuthor, isHumanReply } from "./raises-server";
import {
  DIGEST_AFTER_USER_MS, DIGEST_CLAIM_LEASE_MS, DIGEST_CRON, DIGEST_MAX_CHARS, DIGEST_MAX_ITEMS, digestBatch, digestDue, digestKey, digestVerdict, formatDigest,
  type DigestItem, type DigestVerdict,
} from "./main-digest";

const COLUMNS = `id, to_bot_id AS toBotId, thread_id AS threadId, from_bot_id AS fromBotId, sender_thread_id AS senderThreadId, text, repeats, queued_at AS queuedAt, last_at AS lastAt`;
/** Delivered relays are kept this long for the record, then removed. */
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60 * 1000;
/** One flush sends at most this many digests in a row; the rest wait for the next tick. */
const MAX_BATCHES_PER_FLUSH = 10;

export interface MainDigestDeps {
  bots: () => BotMetadata[];
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  /** Whether a thread is one of the bot's conversation segments. */
  isConversation: (botId: string, threadId: string) => Promise<boolean>;
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** The hidden stand-in sender (lib/plugin-send.ts), when no sender of a held relay still exists. */
  standInSender: (near: { projectId: string; environmentId: string | null }) => Promise<string>;
}

export type HoldResult = { held: false; verdict: Exclude<DigestVerdict, { hold: true }> } | { held: true; id: string; repeats: number; waiting: number };
type DigestPart = { type: "text"; text: string; mentions: []; visibility?: "agent-only" };
type Author = { initiator: string; senderThreadId: string | null; originPluginId: string | null; content?: readonly unknown[] };

const digestItemRowSchema = z.object({
  id: z.string(),
  toBotId: z.string(),
  threadId: z.string(),
  fromBotId: z.string().nullable(),
  senderThreadId: z.string(),
  text: z.string(),
  repeats: z.number(),
  queuedAt: z.number(),
  lastAt: z.number(),
});
const sameDigestRowSchema = z.object({ id: z.string(), repeats: z.number() });

export function createMainDigest(bb: BbPluginApi, deps: MainDigestDeps) {
  const db = bb.storage.database();
  const botName = (botId: string) => deps.bots().find((bot) => bot.id === botId)?.name ?? null;
  const mainBotId = () => reviewerBot(deps.bots())?.id ?? null;

  // No send survives a restart: a claim still set now was left by one that died before BB answered.
  db.prepare("UPDATE bot_digest_items SET claimed_at = NULL WHERE flushed_at IS NULL AND claimed_at IS NOT NULL").run();

  const selectHasPending = db.prepare("SELECT 1 FROM bot_digest_items WHERE flushed_at IS NULL LIMIT 1");
  const selectPendingAll = db.prepare(`SELECT ${COLUMNS} FROM bot_digest_items WHERE flushed_at IS NULL ORDER BY queued_at, rowid`);
  const selectPendingForBot = db.prepare(`SELECT ${COLUMNS} FROM bot_digest_items WHERE flushed_at IS NULL AND to_bot_id = ? ORDER BY queued_at, rowid`);
  const selectAvailable = db.prepare(`SELECT ${COLUMNS} FROM bot_digest_items
    WHERE flushed_at IS NULL AND to_bot_id = ? AND thread_id = ? AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY queued_at, rowid`);
  const markClaimed = db.prepare("UPDATE bot_digest_items SET claimed_at = ? WHERE id = ? AND flushed_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)");
  const unmarkClaimed = db.prepare("UPDATE bot_digest_items SET claimed_at = NULL WHERE id = ? AND claimed_at = ? AND flushed_at IS NULL");
  const markFlushed = db.prepare("UPDATE bot_digest_items SET flushed_at = ?, claimed_at = NULL, outcome = ? WHERE id = ? AND flushed_at IS NULL");
  const pruneDelivered = db.prepare("DELETE FROM bot_digest_items WHERE flushed_at IS NOT NULL AND flushed_at < ?");

  /** Every relay not yet delivered, claimed or not: what `bb bots digest` lists. */
  const pending = (toBotId?: string): DigestItem[] => toBotId ? readRows(selectPendingForBot, digestItemRowSchema, toBotId) : readRows(selectPendingAll, digestItemRowSchema);
  /** Relays for one conversation that no live send holds. */
  const available = (toBotId: string, threadId: string, now: number): DigestItem[] => readRows(selectAvailable, digestItemRowSchema, toBotId, threadId, now - DIGEST_CLAIM_LEASE_MS);

  const claim = (items: readonly DigestItem[], now: number) => db.transaction(() =>
    items.filter((item) => markClaimed.run(now, item.id, now - DIGEST_CLAIM_LEASE_MS).changes > 0),
  ).immediate();
  const release = (items: readonly DigestItem[], claimedAt: number) => {
    db.transaction(() => { for (const item of items) unmarkClaimed.run(item.id, claimedAt); })();
  };
  /** After BB accepted the send (or the target is gone for good). Failures here are logged, never undone. */
  const settle = (items: readonly DigestItem[], now: number, outcome: string) => {
    try {
      db.transaction(() => { for (const item of items) markFlushed.run(now, outcome, item.id); })();
    } catch (error) { bb.log.warn(`Main digest: ${items.length} relays were ${outcome} but could not be recorded (${errorText(error)}); they may be delivered again.`); }
    try { pruneDelivered.run(now - KEEP_DELIVERED_MS); }
    catch (error) { bb.log.warn(`Main digest: could not prune delivered relays: ${errorText(error)}`); }
  };

  const parts = (items: readonly DigestItem[]): DigestPart[] => {
    const digest = formatDigest(items, botName);
    return [{ type: "text", text: digest.visible, mentions: [] }, { type: "text", text: digest.agentOnly, mentions: [], visibility: "agent-only" }];
  };

  /**
   * Where a conversation's held relays go now. A relay to an earlier segment of the bot's conversation goes to
   * its newest segment (as `bb bots message` itself redirects); any other conversation (a --thread side chat)
   * is delivered where it was sent, never to Main's main chat.
   */
  async function target(toBotId: string, threadId: string): Promise<string> {
    if (!await deps.isConversation(toBotId, threadId).catch(() => false)) return threadId;
    return await deps.botConversation(toBotId).catch(() => null) ?? threadId;
  }

  /** Holds one relay for Main's digest, or says why it goes now. The same words from the same sender to one conversation count once more. */
  function hold(input: { toBotId: string; threadId: string; fromBotId: string | null; senderThreadId: string | null; text: string; urgent: boolean }, now = Date.now()): HoldResult {
    const verdict = digestVerdict({ ...input, mainBotId: mainBotId() });
    if (!verdict.hold) return { held: false, verdict };
    const senderThreadId = input.senderThreadId!;
    const key = digestKey(senderThreadId, input.text);
    const result = db.transaction(() => {
      const same = readRow(db.prepare("SELECT id, repeats FROM bot_digest_items WHERE flushed_at IS NULL AND claimed_at IS NULL AND to_bot_id = ? AND thread_id = ? AND dedup_key = ?"), sameDigestRowSchema, input.toBotId, input.threadId, key);
      if (same) {
        db.prepare("UPDATE bot_digest_items SET repeats = repeats + 1, last_at = ? WHERE id = ?").run(now, same.id);
        return { id: same.id, repeats: same.repeats + 1 };
      }
      const id = `digest_${randomUUID().replaceAll("-", "")}`;
      db.prepare(`INSERT INTO bot_digest_items(id, to_bot_id, thread_id, from_bot_id, sender_thread_id, text, dedup_key, repeats, queued_at, last_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, input.toBotId, input.threadId, input.fromBotId, senderThreadId, input.text, key, now, now);
      return { id, repeats: 1 };
    }).immediate();
    const waiting = available(input.toBotId, input.threadId, now).length;
    if (waiting >= DIGEST_MAX_ITEMS) void flush(input.toBotId, input.threadId).catch((error) => bb.log.warn(`Main digest: ${errorText(error)}`));
    return { held: true, ...result, waiting };
  }

  /**
   * A pass-through relay to Main's conversation carries what is held for that same conversation, so Main wakes
   * once, but only when all of it fits beside the message; otherwise null, and the caller flushes it separately
   * after its send. Claimed now: call done() once BB accepted the send, or failed() to release the claim.
   */
  function rideAlong(toBotId: string, threadId: string, messageChars: number, now = Date.now()): { parts: DigestPart[]; count: number; done: () => void; failed: () => void } | null {
    if (toBotId !== mainBotId()) return null;
    const ready = available(toBotId, threadId, now);
    if (!ready.length || ready.length > DIGEST_MAX_ITEMS || digestBatch(ready, DIGEST_MAX_CHARS - messageChars).length < ready.length) return null;
    const items = claim(ready, now);
    if (!items.length) return null;
    const [visible, agentOnly] = parts(items);
    return {
      parts: [{ ...visible!, text: `\n\n---\n\n${visible!.text}` }, agentOnly!],
      count: items.length,
      done: () => settle(items, now, "sent"),
      failed: () => release(items, now),
    };
  }

  /** Sends one batch for one stored conversation. Returns how many relays it settled, 0 when none was ready. */
  async function sendBatch(toBotId: string, threadId: string, now: number): Promise<number> {
    const items = claim(digestBatch(available(toBotId, threadId, now)), now);
    if (!items.length) return 0;
    let accepted = false;
    try {
      const to = await target(toBotId, threadId);
      const recipient = await bb.sdk.threads.get({ threadId: to }).catch((error: unknown) => { if (isNotFound(error)) return null; throw error; });
      if (!recipient || recipient.archivedAt || recipient.deletedAt) {
        // The conversation is gone for good: retrying would never deliver. Recorded as dropped, logged once.
        bb.log.warn(`Main digest: dropped ${items.length} relays to ${botName(toBotId) ?? toBotId}: conversation ${to} is ${recipient ? "archived or deleted" : "missing"}.`);
        settle(items, now, `dropped: ${recipient ? "conversation archived or deleted" : "conversation missing"}`);
        return items.length;
      }
      const owner = await deps.resolveOwner(to).catch((error: unknown) => { if (isNotFound(error)) return null; throw error; });
      if (owner !== toBotId) {
        // The conversation moved to another bot or was unbound: never deliver Main's backlog to it.
        bb.log.warn(`Main digest: dropped ${items.length} relays to ${botName(toBotId) ?? toBotId}: conversation ${to} no longer belongs to it${owner ? ` (now ${botName(owner) ?? owner})` : ""}.`);
        settle(items, now, owner ? `dropped: conversation reassigned to ${owner}` : "dropped: conversation no longer belongs to bot");
        return items.length;
      }
      // From a sender that still exists, live first, so BB draws "Message from <that agent>"; else the stand-in.
      const candidates = await Promise.all([...new Set(items.map((item) => item.senderThreadId))].filter((id) => id !== to)
        .map((id) => bb.sdk.threads.get({ threadId: id }).catch(() => null)));
      const existing = candidates.filter((thread) => thread !== null && !thread.deletedAt);
      const senderThreadId = (existing.find((thread) => !thread!.archivedAt) ?? existing[0])?.id
        ?? await deps.standInSender({ projectId: recipient.projectId, environmentId: recipient.environmentId });
      await sendFromThread(bb, { threadId: to, mode: "queue-if-active", senderThreadId, input: parts(items) });
      accepted = true;
    } catch (error) {
      if (!accepted) release(items, now);
      throw error;
    }
    settle(items, now, "sent");
    return items.length;
  }

  const locks = new Map<string, Promise<unknown>>();
  /** One flush per conversation at a time: the next waits for the last, then finds nothing left to claim twice. */
  function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    locks.set(key, next);
    void next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => undefined);
    return next;
  }

  /**
   * Sends what is held for a bot (or one of its conversations) as queued digests: it never steers into a running
   * turn. With `dueOnly`, a conversation's relays go only while digestDue says so.
   */
  async function flush(toBotId: string, threadId?: string, { dueOnly = false, now = Date.now() }: { dueOnly?: boolean; now?: number } = {}): Promise<{ sent: number }> {
    const threads = threadId ? [threadId] : [...new Set(pending(toBotId).map((item) => item.threadId))];
    let sent = 0;
    for (const stored of threads) {
      sent += await serial(`${toBotId}:${stored}`, async () => {
        let count = 0;
        for (let batch = 0; batch < MAX_BATCHES_PER_FLUSH; batch++) {
          if (dueOnly && !digestDue(available(toBotId, stored, now), now)) break;
          const settled = await sendBatch(toBotId, stored, now);
          if (!settled) break;
          count += settled;
        }
        return count;
      });
    }
    return { sent };
  }

  /** Flushes every conversation whose held relays are due. A failed flush keeps its relays for the next tick. */
  async function sweep(now = Date.now()) {
    let sent = 0;
    for (const toBotId of [...new Set(pending().map((item) => item.toBotId))]) {
      try { sent += (await flush(toBotId, undefined, { dueOnly: true, now })).sent; }
      catch (error) { bb.log.warn(`Main digest: could not deliver held relays to ${botName(toBotId) ?? toBotId}: ${errorText(error)}`); }
    }
    return { sent };
  }

  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });
  /**
   * Dhiyaan's own message reached one of Main's conversations: what is held for that conversation follows his
   * turn, queued behind it. Sent shortly after, never from inside the dispatch.
   */
  async function userMessage(threadId: string, knownBotId?: string | null) {
    if (!selectHasPending.get()) return;
    const botId = knownBotId !== undefined ? knownBotId : await deps.resolveOwner(threadId);
    if (!botId) return;
    const stored = [...new Set(pending(botId).map((item) => item.threadId))];
    if (!stored.length) return;
    const matching: string[] = [];
    for (const id of stored) if (id === threadId || await target(botId, id) === threadId) matching.push(id);
    if (!matching.length) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      for (const id of matching) void flush(botId, id).catch((error) => bb.log.warn(`Main digest: ${errorText(error)}`));
    }, DIGEST_AFTER_USER_MS);
    timers.add(timer);
  }
  const his = (author: Author) => isHumanReply(author, bb.pluginId);

  /** A message he sent straight into a thread (no queue row): flush now. A queued one waits for message.dispatched. */
  async function onDispatch(ctx: MessageDispatchHookContext, knownBotId?: string | null) {
    try {
      if (ctx.queuedMessages.length || !his(dispatchAuthor(ctx))) return;
      await userMessage(ctx.thread.id, knownBotId);
    } catch (error) { bb.log.warn(`Main digest: ${errorText(error)}`); }
  }
  // A queued message of his that actually went, including one sent with BB's Send now.
  bb.events.on("message.dispatched", async ({ entry }) => {
    try { if (his(entry)) await userMessage(entry.threadId); }
    catch (error) { bb.log.warn(`Main digest: ${errorText(error)}`); }
  });

  bb.background.schedule("main-digest", DIGEST_CRON, async () => { await sweep(); });

  return { hold, rideAlong, flush, sweep, onDispatch, pending: (toBotId?: string) => pending(toBotId), available: (toBotId: string, threadId: string) => available(toBotId, threadId, Date.now()), mainBotId };
}

export type MainDigest = ReturnType<typeof createMainDigest>;
