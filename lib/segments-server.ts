import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HarnessLink } from "../contract";
import { conversationSegments, earlierSegments, segmentListing, type EarlierSegment, type SegmentRule } from "./segments";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export interface SegmentDeps {
  /** Explicit bindings; segments are the bot's bound threads. */
  bindings(): readonly { threadId: string; botId: string }[];
  harnessLinks(): readonly HarnessLink[];
  /** The inputs of conversationSegments (store.segmentRule). */
  segmentRule(): SegmentRule;
  resolveOwner(threadId: string): Promise<string | null>;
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
        const page = await bb.sdk.threads.list({ threadIds, archived, limit: PAGE });
        rows.push(...page.filter((row) => row.deletedAt === null));
      }
    }
    const seen = new Set<string>();
    return rows.filter((row) => !seen.has(row.id) && Boolean(seen.add(row.id)));
  }

  /** The bot's segments for the migration listing. Read-only. */
  async function forBot(botId: string) {
    return segmentListing(await botThreads(botId), botId, deps.segmentRule());
  }

  async function read(threadId: string): Promise<ConversationSegments> {
    const botId = await deps.resolveOwner(threadId);
    if (!botId) return NONE;
    const threads = await botThreads(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const rule = deps.segmentRule();
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, rule);
    // Only a segment belongs to the conversation; the bot's other threads stand alone.
    const newestThreadId = segments.some((segment) => segment.id === threadId) ? segments.at(-1)?.id ?? null : null;
    const earlier = earlierSegments(segments, threadId, deps.harnessLinks());
    let anchorMessageIds: string[] = [];
    let anchorFinal = true;
    if (earlier.length) {
      // The first turn runs until the next user message. Its messages, in order, are where the history
      // can sit: BB shows the user message, or only the reply when the segment opens with an agent-only handoff.
      const { items } = await bb.sdk.threads.conversationOutline({ threadId });
      const next = items.findIndex((item, index) => index > 0 && item.role === "user");
      anchorMessageIds = (next < 0 ? items : items.slice(0, next)).slice(0, ANCHOR_LIMIT).map((item) => item.id);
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
