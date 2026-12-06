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
import { errorText, isNotFound, keyedSerial, sql } from "./kernel";
import { isHumanDispatch, isHumanReply } from "./message-lanes";
import { pluginInput, sendFromThread, senderFor, type StandInSender } from "./plugin-send";
import { reviewerBot } from "./raises";
import {
  DIGEST_AFTER_USER_MS, DIGEST_CLAIM_LEASE_MS, DIGEST_CRON, DIGEST_MAX_CHARS, DIGEST_MAX_ITEMS, digestBatch, digestDue, digestKey, digestVerdict, formatDigest,
  type DigestItem, type DigestVerdict,
} from "./main-digest";

const itemSchema: z.ZodType<DigestItem> = z.object({
  id: z.string(), toBotId: z.string(), threadId: z.string(), fromBotId: z.string().nullable(), senderThreadId: z.string(),
  text: z.string(), repeats: z.number(), queuedAt: z.number(), lastAt: z.number(),
});
const ITEMS = `SELECT id, to_bot_id AS toBotId, thread_id AS threadId, from_bot_id AS fromBotId, sender_thread_id AS senderThreadId, text, repeats, queued_at AS queuedAt, last_at AS lastAt
  FROM bot_digest_items WHERE flushed_at IS NULL`;
/** Delivered relays are kept this long for the record, then removed. */
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60 * 1000;
/** One flush sends at most this many digests in a row; the rest wait for the next tick. */
const MAX_BATCHES_PER_FLUSH = 10;

export type MainDigestDeps = {
  bots: () => BotMetadata[];
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  /** Whether a thread is one of the bot's conversation segments. */
  isConversation: (botId: string, threadId: string) => Promise<boolean>;
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** The hidden stand-in sender (lib/plugin-send.ts), when no sender of a held relay still exists. */
  standInSender: StandInSender;
};

type HoldResult = { held: false; verdict: DigestVerdict } | { held: true; id: string; repeats: number; waiting: number };

export function createMainDigest(bb: BbPluginApi, deps: MainDigestDeps) {
  const q = sql(bb.storage.database());
  const warn = (message: string) => { bb.log.warn(`Main digest: ${message}`); };
  const botName = (botId: string) => deps.bots().find((bot) => bot.id === botId)?.name ?? null;
  const mainBotId = () => reviewerBot(deps.bots())?.id ?? null;
  const serial = keyedSerial();

  // No send survives a restart: a claim still set now was left by one that died before BB answered.
  q.run("UPDATE bot_digest_items SET claimed_at = NULL WHERE flushed_at IS NULL AND claimed_at IS NOT NULL");

  /** Every relay not yet delivered, claimed or not: what `bb bots digest` lists. */
  const pending = (toBotId: string | null = null) => q.all(itemSchema, `${ITEMS} AND (? IS NULL OR to_bot_id = ?) ORDER BY queued_at, rowid`, toBotId, toBotId);
  const threadsOf = (toBotId: string) => [...new Set(pending(toBotId).map((item) => item.threadId))];
  /** Relays for one conversation that no live send holds. */
  const available = (toBotId: string, threadId: string, now: number) =>
    q.all(itemSchema, `${ITEMS} AND to_bot_id = ? AND thread_id = ? AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY queued_at, rowid`, toBotId, threadId, now - DIGEST_CLAIM_LEASE_MS);

  const claim = (items: readonly DigestItem[], now: number) => q.transaction(() => items.filter((item) =>
    q.run("UPDATE bot_digest_items SET claimed_at = ? WHERE id = ? AND flushed_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)", now, item.id, now - DIGEST_CLAIM_LEASE_MS) > 0));
  const release = (items: readonly DigestItem[], claimedAt: number) => q.transaction(() => {
    for (const item of items) q.run("UPDATE bot_digest_items SET claimed_at = NULL WHERE id = ? AND claimed_at = ? AND flushed_at IS NULL", item.id, claimedAt);
  });
  /** After BB accepted the send (or the target is gone for good). Failures here are logged, never undone. */
  const settle = (items: readonly DigestItem[], now: number, outcome: string) => {
    try {
      q.transaction(() => { for (const item of items) q.run("UPDATE bot_digest_items SET flushed_at = ?, claimed_at = NULL, outcome = ? WHERE id = ? AND flushed_at IS NULL", now, outcome, item.id); });
    } catch (error) { warn(`${items.length} relays were ${outcome} but could not be recorded (${errorText(error)}); they may be delivered again.`); }
    try { q.run("DELETE FROM bot_digest_items WHERE flushed_at IS NOT NULL AND flushed_at < ?", now - KEEP_DELIVERED_MS); }
    catch (error) { warn(`could not prune delivered relays: ${errorText(error)}`); }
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
  const unlessGone = (error: unknown) => { if (isNotFound(error)) return null; throw error; };

  /** Holds one relay for Main's digest, or says why it goes now. The same words from the same sender to one conversation count once more. */
  function hold(input: { toBotId: string; threadId: string; fromBotId: string | null; senderThreadId: string | null; text: string; urgent: boolean }, now = Date.now()): HoldResult {
    const verdict = digestVerdict({ ...input, mainBotId: mainBotId() });
    const { senderThreadId } = input;
    if (!verdict.hold || senderThreadId === null) return { held: false, verdict };
    const key = digestKey(senderThreadId, input.text);
    const result = q.transaction(() => {
      const same = q.one(z.object({ id: z.string(), repeats: z.number() }), "SELECT id, repeats FROM bot_digest_items WHERE flushed_at IS NULL AND claimed_at IS NULL AND to_bot_id = ? AND thread_id = ? AND dedup_key = ?", input.toBotId, input.threadId, key);
      if (same) {
        q.run("UPDATE bot_digest_items SET repeats = repeats + 1, last_at = ? WHERE id = ?", now, same.id);
        return { id: same.id, repeats: same.repeats + 1 };
      }
      const id = `digest_${randomUUID().replaceAll("-", "")}`;
      q.run(`INSERT INTO bot_digest_items(id, to_bot_id, thread_id, from_bot_id, sender_thread_id, text, dedup_key, repeats, queued_at, last_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, id, input.toBotId, input.threadId, input.fromBotId, senderThreadId, input.text, key, now, now);
      return { id, repeats: 1 };
    });
    const waiting = available(input.toBotId, input.threadId, now).length;
    if (waiting >= DIGEST_MAX_ITEMS) void flush(input.toBotId, input.threadId).catch((error: unknown) => { warn(errorText(error)); });
    return { held: true, ...result, waiting };
  }

  /**
   * A pass-through relay to Main's conversation carries what is held for that same conversation, so Main wakes
   * once, but only when all of it fits beside the message; otherwise null, and the caller flushes it separately
   * after its send. Claimed now: call done() once BB accepted the send, or failed() to release the claim.
   */
  function rideAlong(toBotId: string, threadId: string, messageChars: number, now = Date.now()) {
    if (toBotId !== mainBotId()) return null;
    const ready = available(toBotId, threadId, now);
    if (ready.length === 0 || digestBatch(ready, DIGEST_MAX_CHARS - messageChars).length < ready.length) return null;
    const items = claim(ready, now);
    if (items.length === 0) return null;
    const digest = formatDigest(items, botName);
    return {
      parts: pluginInput(`\n\n---\n\n${digest.visible}`, digest.agentOnly),
      count: items.length,
      done: () => { settle(items, now, "sent"); },
      failed: () => { release(items, now); },
    };
  }

  /** Sends one batch for one stored conversation. Returns how many relays it settled, 0 when none was ready. */
  async function sendBatch(toBotId: string, threadId: string, now: number): Promise<number> {
    const items = claim(digestBatch(available(toBotId, threadId, now)), now);
    if (items.length === 0) return 0;
    try {
      const to = await target(toBotId, threadId);
      const dropped = (why: string, outcome: string) => {
        warn(`dropped ${items.length} relays to ${botName(toBotId) ?? toBotId}: conversation ${to} ${why}.`);
        settle(items, now, `dropped: ${outcome}`);
        return items.length;
      };
      const recipient = await bb.sdk.threads.get({ threadId: to }).catch(unlessGone);
      // The conversation is gone for good: retrying would never deliver. Recorded as dropped, logged once.
      if (recipient === null) return dropped("is missing", "conversation missing");
      if (recipient.archivedAt !== null || recipient.deletedAt !== null) return dropped("is archived or deleted", "conversation archived or deleted");
      // The conversation moved to another bot or was unbound: never deliver Main's backlog to it.
      const owner = await deps.resolveOwner(to).catch(unlessGone);
      if (owner === null) return dropped("no longer belongs to it", "conversation no longer belongs to bot");
      if (owner !== toBotId) return dropped(`no longer belongs to it (now ${botName(owner) ?? owner})`, `conversation reassigned to ${owner}`);
      // From a sender that still exists, live first, so BB draws "Message from <that agent>"; else the stand-in.
      const senderThreadId = await senderFor(bb, to, items.map((item) => item.senderThreadId), () => Promise.resolve(recipient), deps.standInSender);
      const digest = formatDigest(items, botName);
      await sendFromThread(bb, { threadId: to, mode: "queue-if-active", senderThreadId, input: pluginInput(digest.visible, digest.agentOnly) });
    } catch (error) {
      release(items, now);
      throw error;
    }
    settle(items, now, "sent");
    return items.length;
  }

  /**
   * Sends what is held for a bot's conversations, one flush per conversation at a time (the next waits for the
   * last, then finds nothing left to claim twice), as queued digests: it never steers into a running turn.
   * With `dueOnly`, a conversation's relays go only while digestDue says so.
   */
  async function flushThreads(toBotId: string, threads: readonly string[], dueOnly: boolean, now: number) {
    let sent = 0;
    for (const stored of threads) {
      sent += await serial(`${toBotId}:${stored}`, async () => {
        let count = 0;
        for (let batch = 0; batch < MAX_BATCHES_PER_FLUSH; batch++) {
          if (dueOnly && !digestDue(available(toBotId, stored, now), now)) break;
          const settled = await sendBatch(toBotId, stored, now);
          if (settled === 0) break;
          count += settled;
        }
        return count;
      });
    }
    return { sent };
  }
  /** Sends what is held for a bot, or for one of its conversations, now. */
  const flush = (toBotId: string, threadId?: string) => flushThreads(toBotId, threadId === undefined ? threadsOf(toBotId) : [threadId], false, Date.now());

  // Every minute: flush each conversation whose held relays are due. A failed flush keeps its relays for the next tick.
  bb.background.schedule("main-digest", DIGEST_CRON, async () => {
    const now = Date.now();
    for (const toBotId of new Set(pending().map((item) => item.toBotId))) {
      try { await flushThreads(toBotId, threadsOf(toBotId), true, now); }
      catch (error) { warn(`could not deliver held relays to ${botName(toBotId) ?? toBotId}: ${errorText(error)}`); }
    }
  });

  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });
  /**
   * Dhiyaan's own message reached one of Main's conversations: what is held for that conversation follows his
   * turn, queued behind it. Sent shortly after, never from inside the dispatch.
   */
  async function userMessage(threadId: string) {
    try {
      const botId = await deps.resolveOwner(threadId);
      if (botId === null) return;
      const matching: string[] = [];
      for (const id of threadsOf(botId)) if (id === threadId || await target(botId, id) === threadId) matching.push(id);
      if (matching.length === 0) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        for (const id of matching) void flush(botId, id).catch((error: unknown) => { warn(errorText(error)); });
      }, DIGEST_AFTER_USER_MS);
      timers.add(timer);
    } catch (error) { warn(errorText(error)); }
  }
  // A queued message of his that actually went, including one sent with BB's Send now.
  bb.events.on("message.dispatched", async ({ entry }) => { if (isHumanReply(entry, bb.pluginId)) await userMessage(entry.threadId); });

  return {
    hold, rideAlong, flush, mainBotId,
    /** A message he sent straight into a thread (no queue row): flush now. A queued one waits for message.dispatched. */
    onDispatch: async (ctx: MessageDispatchHookContext) => { if (isHumanDispatch(ctx, bb.pluginId)) await userMessage(ctx.thread.id); },
    pending: (toBotId?: string) => pending(toBotId),
    available: (toBotId: string, threadId: string) => available(toBotId, threadId, Date.now()),
  };
}

export type MainDigest = ReturnType<typeof createMainDigest>;
