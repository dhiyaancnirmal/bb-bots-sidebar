// Storage, flushing and sends for Main's digest (lib/main-digest.ts). Held relays live in
// bot_digest_items (#32) until a send that carries them succeeds: a failed send releases them for
// the next try, so a relay is never dropped, and a claim keeps two flushes from sending one twice.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import type { BotMetadata } from "../contract";
import { sendFromThread } from "./plugin-send";
import { reviewerBot } from "./raises";
import { isHumanReply } from "./raises-server";
import { DIGEST_AFTER_USER_MS, DIGEST_CRON, DIGEST_MAX_ITEMS, digestDue, digestKey, digestVerdict, formatDigest, type DigestItem, type DigestVerdict } from "./main-digest";

const COLUMNS = `id, to_bot_id AS toBotId, thread_id AS threadId, from_bot_id AS fromBotId, sender_thread_id AS senderThreadId, text, repeats, queued_at AS queuedAt, last_at AS lastAt`;
/** Delivered relays are kept this long for `bb bots digest`, then removed. */
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60 * 1000;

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

export function createMainDigest(bb: BbPluginApi, deps: MainDigestDeps) {
  const db = bb.storage.database();
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  const botName = (botId: string) => deps.bots().find((bot) => bot.id === botId)?.name ?? null;
  const mainBotId = () => reviewerBot(deps.bots())?.id ?? null;
  const pending = (toBotId?: string) => (toBotId
    ? db.prepare(`SELECT ${COLUMNS} FROM bot_digest_items WHERE flushed_at IS NULL AND to_bot_id = ? ORDER BY queued_at, rowid`).all(toBotId)
    : db.prepare(`SELECT ${COLUMNS} FROM bot_digest_items WHERE flushed_at IS NULL ORDER BY queued_at, rowid`).all()) as DigestItem[];

  /** Marks a bot's held relays as going out now; only the caller that claims them sends them. */
  const claim = (toBotId: string, at: number) => db.transaction(() => {
    const items = pending(toBotId);
    const mark = db.prepare("UPDATE bot_digest_items SET flushed_at = ? WHERE id = ? AND flushed_at IS NULL");
    return items.filter((item) => mark.run(at, item.id).changes > 0);
  }).immediate();
  /** Puts claimed relays back after a failed send, so the next flush carries them. */
  const release = (items: readonly DigestItem[], at: number) => {
    const unmark = db.prepare("UPDATE bot_digest_items SET flushed_at = NULL WHERE id = ? AND flushed_at = ?");
    db.transaction(() => { for (const item of items) unmark.run(item.id, at); })();
  };
  const prune = (now: number) => { db.prepare("DELETE FROM bot_digest_items WHERE flushed_at IS NOT NULL AND flushed_at < ?").run(now - KEEP_DELIVERED_MS); };

  const parts = (items: readonly DigestItem[]): DigestPart[] => {
    const digest = formatDigest(items, botName);
    return [{ type: "text", text: digest.visible, mentions: [] }, { type: "text", text: digest.agentOnly, mentions: [], visibility: "agent-only" }];
  };

  /** Holds one relay for Main's digest, or says why it goes now. The same words from the same sender count once more. */
  function hold(input: { toBotId: string; threadId: string; fromBotId: string | null; senderThreadId: string | null; text: string; urgent: boolean }, now = Date.now()): HoldResult {
    const verdict = digestVerdict({ ...input, mainBotId: mainBotId() });
    if (!verdict.hold) return { held: false, verdict };
    const senderThreadId = input.senderThreadId!;
    const key = digestKey(senderThreadId, input.text);
    const result = db.transaction(() => {
      const same = db.prepare("SELECT id, repeats FROM bot_digest_items WHERE flushed_at IS NULL AND to_bot_id = ? AND dedup_key = ?").get(input.toBotId, key) as { id: string; repeats: number } | undefined;
      if (same) {
        db.prepare("UPDATE bot_digest_items SET repeats = repeats + 1, last_at = ? WHERE id = ?").run(now, same.id);
        return { id: same.id, repeats: same.repeats + 1 };
      }
      const id = `digest_${randomUUID().replaceAll("-", "")}`;
      db.prepare(`INSERT INTO bot_digest_items(id, to_bot_id, thread_id, from_bot_id, sender_thread_id, text, dedup_key, repeats, queued_at, last_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, input.toBotId, input.threadId, input.fromBotId, senderThreadId, input.text, key, now, now);
      return { id, repeats: 1 };
    }).immediate();
    const waiting = pending(input.toBotId).length;
    if (waiting >= DIGEST_MAX_ITEMS) void flush(input.toBotId).catch((error) => bb.log.warn(`Main digest: ${errorText(error)}`));
    return { held: true, ...result, waiting };
  }

  /**
   * A pass-through relay to Main carries every held relay with it, so Main still wakes once. The relays
   * are claimed now: call done() after the send succeeds, or failed() to put them back.
   */
  function rideAlong(toBotId: string, now = Date.now()): { parts: DigestPart[]; count: number; done: () => void; failed: () => void } | null {
    if (toBotId !== mainBotId()) return null;
    const items = claim(toBotId, now);
    if (!items.length) return null;
    const [visible, agentOnly] = parts(items);
    return {
      parts: [{ ...visible!, text: `\n\n---\n\n${visible!.text}` }, agentOnly!],
      count: items.length,
      done: () => { prune(now); },
      failed: () => { release(items, now); },
    };
  }

  const flushing = new Map<string, Promise<{ sent: number }>>();
  /** Sends a bot's held relays as one queued message: it never steers into a running turn. */
  function flush(toBotId: string, now = Date.now()): Promise<{ sent: number }> {
    const running = flushing.get(toBotId);
    if (running) return running.catch(() => undefined).then(() => flush(toBotId, now));
    const next = (async () => {
      const items = claim(toBotId, now);
      if (!items.length) return { sent: 0 };
      try {
        const threadId = await deps.botConversation(toBotId).catch(() => null) ?? items.at(-1)!.threadId;
        // From a sender that still exists, live first, so BB draws "Message from <that agent>"; else the stand-in.
        const candidates = await Promise.all([...new Set(items.map((item) => item.senderThreadId))].filter((id) => id !== threadId)
          .map((id) => bb.sdk.threads.get({ threadId: id }).catch(() => null)));
        const existing = candidates.filter((thread) => thread !== null && !thread.deletedAt);
        let senderThreadId = (existing.find((thread) => !thread!.archivedAt) ?? existing[0])?.id ?? null;
        if (!senderThreadId) {
          const target = await bb.sdk.threads.get({ threadId });
          senderThreadId = await deps.standInSender({ projectId: target.projectId, environmentId: target.environmentId });
        }
        await sendFromThread(bb, { threadId, mode: "queue-if-active", senderThreadId, input: parts(items) });
        prune(now);
        return { sent: items.length };
      } catch (error) {
        release(items, now);
        throw error;
      }
    })().finally(() => { if (flushing.get(toBotId) === next) flushing.delete(toBotId); });
    flushing.set(toBotId, next);
    return next;
  }

  /** Flushes every bot whose held relays are due. A failed flush keeps its relays for the next sweep. */
  async function sweep(now = Date.now()) {
    const byBot = new Map<string, DigestItem[]>();
    for (const item of pending()) byBot.set(item.toBotId, [...byBot.get(item.toBotId) ?? [], item]);
    let sent = 0;
    for (const [toBotId, items] of byBot) {
      if (!digestDue(items, now)) continue;
      try { sent += (await flush(toBotId, now)).sent; }
      catch (error) { bb.log.warn(`Main digest: could not deliver ${items.length} held relays: ${errorText(error)}`); }
    }
    return { sent };
  }

  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });
  /** Dhiyaan writing to Main: held relays follow his turn, queued behind it. Never throws into his send. */
  async function onDispatch(ctx: MessageDispatchHookContext) {
    try {
      if (!isHumanReply(ctx, bb.pluginId)) return;
      const botId = await deps.resolveOwner(ctx.thread.id);
      if (!botId || !pending(botId).length || !await deps.isConversation(botId, ctx.thread.id)) return;
      // Sent after his dispatch has gone through, never from inside it.
      const timer = setTimeout(() => {
        timers.delete(timer);
        void flush(botId).catch((error) => bb.log.warn(`Main digest: ${errorText(error)}`));
      }, DIGEST_AFTER_USER_MS);
      timers.add(timer);
    } catch (error) {
      bb.log.warn(`Main digest: ${errorText(error)}`);
    }
  }

  bb.background.schedule("main-digest", DIGEST_CRON, async () => { await sweep(); });

  return { hold, rideAlong, flush, sweep, onDispatch, pending: (toBotId?: string) => pending(toBotId), mainBotId };
}

export type MainDigest = ReturnType<typeof createMainDigest>;
