import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HarnessLink } from "../contract";
import { conversationSegments, earlierSegments, type EarlierSegment } from "./segments";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export interface SegmentDeps {
  /** Explicit bindings; segments are the bot's bound threads. */
  bindings(): readonly { threadId: string; botId: string }[];
  harnessLinks(): readonly HarnessLink[];
  resolveOwner(threadId: string): Promise<string | null>;
}

export type ConversationSegments = {
  botId: string | null;
  earlier: EarlierSegment[];
  anchorMessageId: string | null;
  newestThreadId: string | null;
};

const NONE: ConversationSegments = { botId: null, earlier: [], anchorMessageId: null, newestThreadId: null };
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

  /** The bot's segments, oldest first, each with the divider before the next one. Read-only. */
  async function forBot(botId: string) {
    const threads = await botThreads(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId);
    const newest = segments.at(-1);
    const dividers = newest ? earlierSegments(segments, newest.id, deps.harnessLinks()) : [];
    return segments.map((segment, index) => ({
      threadId: segment.id, title: segment.title ?? "", createdAt: segment.createdAt, providerId: segment.providerId ?? null,
      archived: Boolean(segment.archivedAt), dividerAfter: dividers[index]?.divider.label ?? null,
    }));
  }

  async function read(threadId: string): Promise<ConversationSegments> {
    const botId = await deps.resolveOwner(threadId);
    if (!botId) return NONE;
    const threads = await botThreads(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId);
    const newestThreadId = segments.at(-1)?.id ?? null;
    const earlier = earlierSegments(segments, threadId, deps.harnessLinks());
    let anchorMessageId: string | null = null;
    if (earlier.length) {
      const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "user" });
      anchorMessageId = outline.items[0]?.id ?? null;
    }
    return { botId, earlier, anchorMessageId, newestThreadId };
  }

  return {
    forThread(threadId: string): Promise<ConversationSegments> {
      const cached = cache.get(threadId);
      if (cached) return cached;
      const pending = read(threadId).then((result) => {
        // A new segment has no first message yet; ask again once it has one.
        if (result.earlier.length && !result.anchorMessageId) cache.delete(threadId);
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
