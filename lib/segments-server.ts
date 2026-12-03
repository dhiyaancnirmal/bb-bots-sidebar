import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HarnessLink } from "../contract";
import { handoffSourceFromText } from "./handoff-source";
import { conversationSegments, earlierSegments, segmentListing, type EarlierSegment, type SegmentRule } from "./segments";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export interface SegmentDeps {
  /** Explicit bindings; segments are the bot's bound threads. */
  bindings(): readonly { threadId: string; botId: string }[];
  harnessLinks(): readonly HarnessLink[];
  /** The inputs of conversationSegments (store.segmentRule). */
  segmentRule(): SegmentRule;
  resolveOwner(threadId: string): Promise<string | null>;
  /**
   * Persist one inferred native handoff as a harness link. Return true only when a row was written;
   * implementations must first respect harness_switches' unique source constraint.
   */
  recordNativeHandoff?(botId: string, thread: ThreadRow, sourceThreadId: string): Promise<boolean>;
}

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
 */
export function createConversationSegments(bb: BbPluginApi, deps: SegmentDeps) {
  const cache = new Map<string, Promise<ConversationSegments>>();
  const lastMessages = new Map<string, string>();

  async function botThreads(botId: string): Promise<ThreadRow[]> {
    const ids = [...new Set(deps.bindings().filter((entry) => entry.botId === botId).map((entry) => entry.threadId))];
    const rows: ThreadRow[] = [];
    for (let start = 0; start < ids.length; start += PAGE) {
      const threadIds = ids.slice(start, start + PAGE);
      for (const archived of [false, true]) {
        const page = await bb.sdk.threads.list({ threadIds, archived, includeHidden: true, limit: PAGE });
        rows.push(...page.filter((row) => row.deletedAt === null));
      }
    }
    const seen = new Set<string>();
    return rows.filter((row) => !seen.has(row.id) && Boolean(seen.add(row.id)));
  }

  /**
   * Post-cutover native handoffs were once adopted without a harness link. The archived-inclusive
   * row set can prove whether each handoff names a real segment; write those missing links once so
   * live-only callers and the thread view all derive the same chain and divider.
   */
  async function backfillNativeHandoffs(botId: string, threads: readonly ThreadRow[]) {
    if (!deps.recordNativeHandoff) return;
    const owned = new Set(threads.map((thread) => thread.id));
    const ownerOf = (id: string) => owned.has(id) ? botId : null;
    const rule = deps.segmentRule();
    const segments = conversationSegments(threads, ownerOf, botId, rule);
    const segmentIds = new Set(segments.map((thread) => thread.id));
    const ordered = [...threads].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const thread of ordered) {
      if (!segmentIds.has(thread.id)) continue;
      if (deps.segmentRule().links?.some((link) => link.threadId === thread.id)) continue;
      const sourceThreadId = handoffSourceFromText(thread.titleFallback);
      if (!sourceThreadId || !segmentIds.has(sourceThreadId)) continue;
      await deps.recordNativeHandoff(botId, thread, sourceThreadId);
    }
  }

  async function threadsAfterBackfill(botId: string) {
    const threads = await botThreads(botId);
    await backfillNativeHandoffs(botId, threads);
    return threads;
  }

  /** The bot's segments for the migration listing. Read-only except the one-time native-handoff link backfill. */
  async function forBot(botId: string) {
    return segmentListing(await threadsAfterBackfill(botId), botId, deps.segmentRule());
  }

  async function read(threadId: string): Promise<ConversationSegments> {
    const botId = await deps.resolveOwner(threadId);
    if (!botId) return NONE;
    const threads = await threadsAfterBackfill(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const rule = deps.segmentRule();
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, rule);
    // Only a segment belongs to the conversation; the bot's other threads stand alone.
    const newestThreadId = segments.some((segment) => segment.id === threadId) ? segments.at(-1)?.id ?? null : null;
    const earlier = earlierSegments(segments, threadId, deps.harnessLinks());
    let anchorMessageIds: string[] = [];
    let anchorFinal = true;
    if (earlier.length) {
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
      }, (error) => { cache.delete(threadId); throw error; });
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
        if (text) out.push({ threadId, text });
      }
      return out;
    },
    forBot,
    invalidate() { cache.clear(); },
  };
}
