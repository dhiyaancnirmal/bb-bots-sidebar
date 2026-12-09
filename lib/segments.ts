import type { HarnessLink } from "../contract";
import { harnessName } from "./harness-copy";
import { handoffSourceFromText } from "./handoff-source";

/**
 * A bot has one conversation. Underneath it is a chain of BB threads, its segments:
 * the bot's first top-level thread and each harness switch after it, oldest first. The newest segment is the
 * conversation people open and talk to; older ones render above it as history.
 *
 * Nothing is stored for this but one timestamp (SegmentRule.since). A harness switch adds a newer thread; a migrated bot
 * with several old conversations reads them as earlier segments in creation order.
 * No thread is moved, archived or rebound.
 */
export type SegmentThread = { id: string; parentThreadId: string | null; createdAt: number; providerId?: string | null; titleFallback?: string | null; originPluginId?: string | null };
/** BB's automations plugin spawns a fresh routine's run thread: the bot's work, never its conversation (Wave 3). */
export const isRoutineRunThread = (thread: Pick<SegmentThread, "originPluginId">) => thread.originPluginId === "automations";

/** A thread is one of the bot's top-level threads when it is not below another of the bot's threads. */
export function isBotRoot(thread: Pick<SegmentThread, "parentThreadId">, ownerOf: (threadId: string) => string | null | undefined, botId: string): boolean {
  return !thread.parentThreadId || ownerOf(thread.parentThreadId) !== botId;
}

/**
 * Segments run in the order they joined the conversation: a thread's creation, or the link that made it the next
 * segment when that came later (an older thread attached as the bot's main with `bb bots thread attach`).
 */
const segmentOrder = (links: readonly HarnessLink[] = []) => {
  const linkedAt = new Map(links.map((link) => [link.threadId, link.switchedAt]));
  const at = (thread: SegmentThread) => Math.max(thread.createdAt, linkedAt.get(thread.id) ?? 0);
  return (a: SegmentThread, b: SegmentThread) => at(a) - at(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
};

/**
 * Which of a bot's top-level threads are its conversation.
 * - `since`: threads that were the bot's before it are history from before one-conversation-per-bot,
 *   so they all become earlier segments. Omitted means every thread is that history (the offline dry run).
 * - `lateJoins`: threads that joined the bot at or after `since` (thread_bound_at). However old, they
 *   are not history: assigning an old chat to a bot with the picker does not put it in the timeline.
 * - `links`: after `since`, only a link out of a segment adds the next segment: a harness switch, a native
 *   handoff, or a main move (`bb bots thread new|attach`, main_set). A link whose source is not in `threads`
 *   (archived, for callers that list live threads only) still counts.
 * - `projectDefaults`: threads bound only because the bot owns their project (thread_project_default).
 *   They are never a segment, not even the bot's first thread (BOT-52).
 * The bot's first thread is otherwise always a segment, so a new bot has a conversation. Any other later
 * thread (the owned-project default, a BB handoff, the bot picker) stays the bot's own thread.
 */
export type SegmentRule = { links?: readonly HarnessLink[]; since?: number; lateJoins?: ReadonlySet<string> | readonly string[]; projectDefaults?: ReadonlySet<string> | readonly string[]; archivedSegmentIds?: ReadonlySet<string> | readonly string[] };

/** The bot's segments, oldest first. `threads` are the bot's own threads. */
export function conversationSegments<T extends SegmentThread>(threads: readonly T[], ownerOf: (threadId: string) => string | null | undefined, botId: string, rule: SegmentRule = {}): T[] {
  const roots = threads.filter((thread) => isBotRoot(thread, ownerOf, botId) && !isRoutineRunThread(thread)).sort(segmentOrder(rule.links));
  if (rule.since === undefined) return roots;
  const since = rule.since;
  const late = new Set(rule.lateJoins ?? []);
  const projectDefaults = new Set(rule.projectDefaults ?? []);
  const listed = new Set(roots.map((thread) => thread.id));
  const sourceOf = new Map((rule.links ?? []).map((link) => [link.threadId, link.sourceThreadId]));
  const archivedSegments = new Set(rule.archivedSegmentIds ?? []);
  const claimedSources = new Set((rule.links ?? []).map((link) => link.sourceThreadId));
  const out: T[] = [];
  const ids = new Set<string>();
  for (const thread of roots) {
    let source = sourceOf.get(thread.id);
    if (source === undefined) {
      // Native BB handoffs have no structural source link. Fold one only when its named
      // source is already this bot's conversation; a side thread, another bot's thread,
      // or an unknown unlisted thread never pulls the handoff into the chain.
      const handoffSource = handoffSourceFromText(thread.titleFallback);
      if (handoffSource && handoffSource !== thread.id && !claimedSources.has(handoffSource) && (ids.has(handoffSource) || (!listed.has(handoffSource) && archivedSegments.has(handoffSource)))) {
        source = handoffSource;
        claimedSources.add(handoffSource);
      }
    }
    const history = thread.createdAt < since && !late.has(thread.id);
    const switched = source !== undefined && (ids.has(source) || !listed.has(source));
    if (projectDefaults.has(thread.id)) continue;
    if (!out.length || history || switched) {
      out.push(thread);
      ids.add(thread.id);
    }
  }
  return out;
}

export type SegmentDivider = {
  /** "switch": the plugin's harness switch; "continued": any other boundary (a BB handoff, or an older conversation). */
  kind: "switch" | "continued";
  label: string;
  reason: NonNullable<HarnessLink["reason"]> | null;
  /** Unix ms of the switch, when known. */
  at: number | null;
};

const REASON: Record<string, string> = { "usage-limit": "usage limit", "provider-error": "provider error", "model-removed": "model unavailable" };

/** What the divider between two consecutive segments says: "Claude Code → Codex · handoff". */
export function segmentDivider(earlier: SegmentThread, later: SegmentThread, links: readonly HarnessLink[] = []): SegmentDivider {
  const link = links.find((entry) => entry.sourceThreadId === earlier.id && entry.threadId === later.id);
  if (link) {
    const route = `${harnessName(link.fromProviderId)} → ${harnessName(link.providerId)}`;
    const reason = link.reason ?? "manual";
    return { kind: "switch", label: `${route} · ${REASON[reason] ?? "handoff"}`, reason, at: link.switchedAt || null };
  }
  const from = earlier.providerId ? harnessName(earlier.providerId) : null;
  const to = later.providerId ? harnessName(later.providerId) : null;
  const label = from && to && from !== to ? `${from} → ${to} · new session` : `${to ?? from ?? "Earlier"} · new session`;
  return { kind: "continued", label, reason: null, at: later.createdAt || null };
}

export type EarlierSegment = { threadId: string; title: string; divider: SegmentDivider };

/** Every segment before `threadId`, oldest first, each with the divider that follows it. */
export function earlierSegments<T extends SegmentThread & { title?: string | null }>(segments: readonly T[], threadId: string, links: readonly HarnessLink[] = []): EarlierSegment[] {
  const index = segments.findIndex((segment) => segment.id === threadId);
  if (index <= 0) return [];
  return segments.slice(0, index).map((segment, position) => ({
    threadId: segment.id,
    title: segment.title ?? "",
    divider: segmentDivider(segment, segments[position + 1]!, links),
  }));
}

export type SegmentListingRow = { threadId: string; title: string; createdAt: number; providerId: string | null; archived: boolean; dividerAfter: string | null };
export type SegmentListingBot = { id: string; name: string; conversationThreadId: string | null; segments: SegmentListingRow[] };

/** One bot's segments for the migration listing, oldest first. `threads` are the bot's bound threads, archived ones included. */
export function segmentListing<T extends SegmentThread & { title?: string | null; archivedAt?: number | null }>(
  threads: readonly T[], botId: string, rule: SegmentRule,
): SegmentListingRow[] {
  const owned = new Set(threads.map((thread) => thread.id));
  const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, rule);
  const newest = segments.at(-1);
  const dividers = newest ? earlierSegments(segments, newest.id, rule.links) : [];
  return segments.map((segment, index) => ({
    threadId: segment.id, title: segment.title ?? "", createdAt: segment.createdAt, providerId: segment.providerId ?? null,
    archived: Boolean(segment.archivedAt), dividerAfter: dividers[index]?.divider.label ?? null,
  }));
}

const listingText = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const listingExcerpt = (value: string, length = 80) => {
  const clean = listingText(value);
  return clean.length > length ? `${clean.slice(0, length - 1)}…` : clean;
};

/** The text of `bb bots segments` (and of the offline dry run): per bot, its segments with a divider between each. */
export function formatSegmentListing(bots: readonly SegmentListingBot[]): string {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
  return [
    ...bots.flatMap((bot) => [
      `${listingText(bot.name)} (${bot.id}): ${bot.segments.length ? `${bot.segments.length} segment${bot.segments.length === 1 ? "" : "s"}, conversation ${bot.conversationThreadId}` : "no conversation"}`,
      ...bot.segments.flatMap((segment, index) => [
        `  ${index + 1}. ${segment.threadId}\t${when(segment.createdAt)}\t${segment.providerId ?? "—"}${segment.archived ? "\tarchived" : ""}\t${listingExcerpt(segment.title || "Untitled")}${index === bot.segments.length - 1 ? "\t← conversation" : ""}`,
        ...(segment.dividerAfter ? [`     ── ${listingText(segment.dividerAfter)} ──`] : []),
      ]),
    ]),
    "Read-only: nothing was moved, archived, rebound or written. The newest segment is each bot's conversation; older ones show above it.",
  ].join("\n");
}
