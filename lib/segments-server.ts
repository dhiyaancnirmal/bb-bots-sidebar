import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotStore } from "./bot-store";
import { handoffSourceFromText } from "./handoff-source";
import { conversationSegments, earlierSegments, segmentListing, type EarlierSegment } from "./segments";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export type ConversationSegments = {
  botId: string | null;
  earlier: EarlierSegment[];
  anchorMessageId: string | null;
  anchorMessageIds: string[];
  anchorFinal: boolean;
  newestThreadId: string | null;
};

const NONE: ConversationSegments = { botId: null, earlier: [], anchorMessageId: null, anchorMessageIds: [], anchorFinal: true, newestThreadId: null };
/** The most first-turn messages the history may sit above. */
const ANCHOR_LIMIT = 50;
const PAGE = 200;

/**
 * Reads a bot's conversation as segments for the thread view. Archived segments stay
 * in the history; deleted ones drop out. Results are cached per thread until the
 * plugin publishes a change (a binding, a switch, an assignment).
 *
 * `recordNativeHandoff` persists one inferred native handoff as a harness link, respecting
 * harness_switches' unique source constraint.
 */
export function createConversationSegments(
  bb: BbPluginApi,
  store: Pick<BotStore, "bindings" | "harnessLinks" | "segmentRule">,
  resolveOwner: (threadId: string) => Promise<string | null>,
  recordNativeHandoff: (botId: string, thread: ThreadRow, sourceThreadId: string) => Promise<unknown>,
) {
  const cache = new Map<string, Promise<ConversationSegments>>();
  const lastMessages = new Map<string, string>();

  /** The bot's bound threads, archived ones included, deleted ones not. */
  async function botThreads(botId: string): Promise<ThreadRow[]> {
    const ids = [...new Set(store.bindings().filter((entry) => entry.botId === botId).map((entry) => entry.threadId))];
    const rows = new Map<string, ThreadRow>();
    for (let start = 0; start < ids.length; start += PAGE) {
      const threadIds = ids.slice(start, start + PAGE);
      for (const archived of [false, true]) {
        const page = await bb.sdk.threads.list({ threadIds, archived, includeHidden: true, limit: PAGE });
        for (const row of page) if (row.deletedAt === null && !rows.has(row.id)) rows.set(row.id, row);
      }
    }
    return [...rows.values()];
  }

  /**
   * The bot's threads, after writing the harness links that post-cutover native handoffs were once
   * adopted without. The archived-inclusive row set can prove whether each handoff names a real
   * segment, so live-only callers and the thread view all derive the same chain and divider.
   */
  async function threadsAfterBackfill(botId: string) {
    const threads = await botThreads(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const segmentIds = new Set(conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, store.segmentRule()).map((thread) => thread.id));
    const ordered = threads.filter((thread) => segmentIds.has(thread.id)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const thread of ordered) {
      const sourceThreadId = handoffSourceFromText(thread.titleFallback);
      if (sourceThreadId !== null && segmentIds.has(sourceThreadId)) await recordNativeHandoff(botId, thread, sourceThreadId);
    }
    return threads;
  }

  async function read(threadId: string): Promise<ConversationSegments> {
    const botId = await resolveOwner(threadId);
    if (botId === null) return NONE;
    const threads = await threadsAfterBackfill(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, store.segmentRule());
    // Only a segment belongs to the conversation; the bot's other threads stand alone.
    const newestThreadId = segments.some((segment) => segment.id === threadId) ? segments.at(-1)?.id ?? null : null;
    const earlier = earlierSegments(segments, threadId, store.harnessLinks());
    let anchorMessageIds: string[] = [];
    let anchorFinal = true;
    if (earlier.length > 0) {
      // When BB folds the first turn into its work summary, the next user message can anchor the history.
      const { items } = await bb.sdk.threads.conversationOutline({ threadId });
      const next = items.findIndex((item, index) => index > 0 && item.role === "user");
      anchorMessageIds = (next < 0 ? items : items.slice(0, next + 1)).slice(0, ANCHOR_LIMIT).map((item) => item.id);
      anchorFinal = next >= 0 || anchorMessageIds.length === ANCHOR_LIMIT;
    }
    return { botId, earlier, anchorMessageId: anchorMessageIds[0] ?? null, anchorMessageIds, anchorFinal, newestThreadId };
  }

  return {
    forThread(threadId: string): Promise<ConversationSegments> {
      const cached = cache.get(threadId);
      if (cached) return cached;
      const pending = read(threadId).then((result) => {
        // A new segment's first turn may still add the message BB shows; ask again until it is done.
        if (!result.anchorFinal) cache.delete(threadId);
        return result;
      }, (error: unknown) => { cache.delete(threadId); throw error; });
      cache.set(threadId, pending);
      return pending;
    },
    /** The last assistant message of each thread, cut to one line for the bot row. */
    async lastMessages(threads: readonly { threadId: string; updatedAt: number }[]) {
      const out: { threadId: string; text: string }[] = [];
      for (const { threadId, updatedAt } of threads) {
        const key = `${threadId}:${updatedAt}`;
        let text = lastMessages.get(key);
        if (text === undefined) {
          const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "assistant" }).catch(() => null);
          text = (outline?.items.at(-1)?.preview ?? "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
          for (const old of lastMessages.keys()) if (old.startsWith(`${threadId}:`)) lastMessages.delete(old);
          lastMessages.set(key, text);
        }
        if (text !== "") out.push({ threadId, text });
      }
      return out;
    },
    /** The bot's segments for the migration listing. Read-only except the one-time native-handoff link backfill. */
    forBot: async (botId: string) => segmentListing(await threadsAfterBackfill(botId), botId, store.segmentRule()),
    invalidate() { cache.clear(); },
  };
}
