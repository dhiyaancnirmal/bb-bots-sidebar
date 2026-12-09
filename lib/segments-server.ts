import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HarnessLink } from "../contract";
import { mapConcurrent } from "./concurrency";
import { handoffSourceFromText } from "./handoff-source";
import { conversationSegments, earlierSegments, segmentListing, type EarlierSegment, type SegmentListingRow, type SegmentRule } from "./segments";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export interface SegmentDeps {
  /** Explicit bindings; segments are the bot's bound threads. */
  bindings(): readonly { threadId: string; botId: string }[];
  /** Optional direct lookup for a single bot's bound thread ids (avoids scanning every bot's bindings). */
  bindingsForBot?(botId: string): readonly string[];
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
const LAST_MESSAGE_CACHE_LIMIT = 2_000;
const OUTLINE_CONCURRENCY = 8;
const THREAD_PAGE_CONCURRENCY = 6;

function ruleFingerprint(rule: SegmentRule): string {
  const links = rule.links?.length ? rule.links.map((l) => `${l.sourceThreadId}>${l.threadId}`).join(",") : "";
  const late = rule.lateJoins ? [...rule.lateJoins].join(",") : "";
  const defs = rule.projectDefaults ? [...rule.projectDefaults].join(",") : "";
  return `${rule.since ?? ""}|${late}|${defs}|${links}`;
}

/**
 * Reads a bot's conversation as segments for the thread view. Archived segments stay
 * in the history; deleted ones drop out. Results are cached per thread and per bot
 * until the plugin publishes a change or a bot's bindings/rule fingerprint changes.
 */
export function createConversationSegments(bb: BbPluginApi, deps: SegmentDeps) {
  const cache = new Map<string, Promise<ConversationSegments>>();
  const botCache = new Map<string, { fingerprint: string; pending: Promise<{ threads: ThreadRow[]; listing: SegmentListingRow[] }> }>();
  const lastMessages = new Map<string, { updatedAt: number; text: string }>();

  function boundIdsForBot(botId: string): string[] {
    if (deps.bindingsForBot) return [...new Set(deps.bindingsForBot(botId))];
    return [...new Set(deps.bindings().filter((entry) => entry.botId === botId).map((entry) => entry.threadId))];
  }

  async function botThreads(ids: readonly string[]): Promise<ThreadRow[]> {
    if (!ids.length) return [];
    const requests: { threadIds: string[]; archived: boolean }[] = [];
    for (let start = 0; start < ids.length; start += PAGE) {
      const threadIds = ids.slice(start, start + PAGE);
      requests.push({ threadIds, archived: false }, { threadIds, archived: true });
    }
    const pages = await mapConcurrent(requests, THREAD_PAGE_CONCURRENCY, ({ threadIds, archived }) =>
      bb.sdk.threads.list({ threadIds, archived, includeHidden: true, limit: PAGE }),
    );
    const seen = new Set<string>();
    const rows: ThreadRow[] = [];
    for (const page of pages) {
      for (const row of page) {
        if (row.deletedAt !== null || seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    }
    return rows;
  }

  /**
   * Post-cutover native handoffs were once adopted without a harness link. The archived-inclusive
   * row set can prove whether each handoff names a real segment; write those missing links once so
   * live-only callers and the thread view all derive the same chain and divider.
   */
  async function backfillNativeHandoffs(botId: string, threads: readonly ThreadRow[], rule: SegmentRule) {
    if (!deps.recordNativeHandoff) return false;
    const owned = new Set(threads.map((thread) => thread.id));
    const ownerOf = (id: string) => owned.has(id) ? botId : null;
    const segments = conversationSegments(threads, ownerOf, botId, rule);
    const segmentIds = new Set(segments.map((thread) => thread.id));
    const linkedIds = new Set((rule.links ?? []).map((link) => link.threadId));
    const ordered = [...threads].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    let recorded = false;
    for (const thread of ordered) {
      if (!segmentIds.has(thread.id) || linkedIds.has(thread.id)) continue;
      const sourceThreadId = handoffSourceFromText(thread.titleFallback);
      if (!sourceThreadId || !segmentIds.has(sourceThreadId)) continue;
      if (await deps.recordNativeHandoff(botId, thread, sourceThreadId)) {
        linkedIds.add(thread.id);
        recorded = true;
      }
    }
    return recorded;
  }

  function loadBot(botId: string): Promise<{ threads: ThreadRow[]; listing: SegmentListingRow[] }> {
    const ids = boundIdsForBot(botId);
    const rule = deps.segmentRule();
    const fingerprint = `${ids.join(",")}\0${ruleFingerprint(rule)}`;
    const existing = botCache.get(botId);
    if (existing && existing.fingerprint === fingerprint) return existing.pending;
    const entry: { fingerprint: string; pending: Promise<{ threads: ThreadRow[]; listing: SegmentListingRow[] }> } = {
      fingerprint,
      pending: Promise.resolve({ threads: [], listing: [] }),
    };
    entry.pending = (async () => {
      const threads = await botThreads(ids);
      const recorded = await backfillNativeHandoffs(botId, threads, rule);
      const finalRule = recorded ? deps.segmentRule() : rule;
      if (recorded && botCache.get(botId) === entry) {
        entry.fingerprint = `${ids.join(",")}\0${ruleFingerprint(finalRule)}`;
      }
      return { threads, listing: segmentListing(threads, botId, finalRule) };
    })().catch((error) => {
      if (botCache.get(botId) === entry) botCache.delete(botId);
      throw error;
    });
    botCache.set(botId, entry);
    return entry.pending;
  }

  /**
   * The bot's segments for the migration listing. Read-only except the one-time native-handoff link backfill.
   * `without`: the chain as it reads with that thread left out (where a thread being made main must follow).
   */
  async function forBot(botId: string, without?: string) {
    const { threads, listing } = await loadBot(botId);
    return without ? segmentListing(threads.filter((thread) => thread.id !== without), botId, deps.segmentRule()) : listing;
  }

  async function read(threadId: string): Promise<ConversationSegments> {
    const botId = await deps.resolveOwner(threadId);
    if (!botId) return NONE;
    const { threads } = await loadBot(botId);
    const owned = new Set(threads.map((thread) => thread.id));
    const rule = deps.segmentRule();
    const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, rule);
    // Only a segment belongs to the conversation; the bot's other threads stand alone.
    const newestThreadId = segments.some((segment) => segment.id === threadId) ? segments.at(-1)?.id ?? null : null;
    const earlier = earlierSegments(segments, threadId, rule.links ?? deps.harnessLinks());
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
      const resolved = await mapConcurrent(threads, OUTLINE_CONCURRENCY, async ({ threadId, updatedAt }) => {
        const cached = lastMessages.get(threadId);
        if (cached && cached.updatedAt === updatedAt) return cached.text ? { threadId, text: cached.text } : null;
        const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "assistant" }).catch(() => null);
        const text = (outline?.items.at(-1)?.preview ?? "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
        lastMessages.delete(threadId);
        if (lastMessages.size >= LAST_MESSAGE_CACHE_LIMIT) lastMessages.delete(lastMessages.keys().next().value!);
        lastMessages.set(threadId, { updatedAt, text });
        return text ? { threadId, text } : null;
      });
      return resolved.filter((entry): entry is { threadId: string; text: string } => entry !== null);
    },
    forBot,
    invalidate() { cache.clear(); botCache.clear(); },
  };
}
