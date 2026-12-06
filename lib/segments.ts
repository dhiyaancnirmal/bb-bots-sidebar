import type { HarnessLink, LinkReason } from "../contract";
import { harnessName } from "./switchable/harnesses";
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
/** Oldest first; ties by id. */
export function oldestFirst(a: { createdAt: number; id: string }, b: { createdAt: number; id: string }): number {
  const age = a.createdAt - b.createdAt;
  return age === 0 || Number.isNaN(age) ? a.id.localeCompare(b.id) : age;
}

export function isBotRoot(thread: Pick<SegmentThread, "parentThreadId">, ownerOf: (threadId: string) => string | null | undefined, botId: string): boolean {
  return thread.parentThreadId === null || thread.parentThreadId === "" || ownerOf(thread.parentThreadId) !== botId;
}

/**
 * Which of a bot's top-level threads are its conversation.
 * - `since`: threads that were the bot's before it are history from before one-conversation-per-bot,
 *   so they all become earlier segments. Omitted means every thread is that history (the offline dry run).
 * - `lateJoins`: threads that joined the bot at or after `since` (thread_bound_at). However old, they
 *   are not history: assigning an old chat to a bot with the picker does not put it in the timeline.
 * - `links`: after `since`, only a harness switch out of a segment adds the next segment. A switch
 *   whose source is not in `threads` (archived, for callers that list live threads only) still counts.
 * - `projectDefaults`: threads bound only because the bot owns their project (thread_project_default).
 *   They are never a segment, not even the bot's first thread (BOT-52).
 * The bot's first thread is otherwise always a segment, so a new bot has a conversation. Any other later
 * thread (the owned-project default, a BB handoff, the bot picker) stays the bot's own thread.
 */
export type SegmentRule = { links?: readonly HarnessLink[]; since?: number; lateJoins?: Iterable<string>; projectDefaults?: Iterable<string> };

/** The bot's segments, oldest first. `threads` are the bot's own threads. */
export function conversationSegments<T extends SegmentThread>(threads: readonly T[], ownerOf: (threadId: string) => string | null | undefined, botId: string, rule: SegmentRule = {}): T[] {
  const roots = threads.filter((thread) => isBotRoot(thread, ownerOf, botId) && !isRoutineRunThread(thread))
    .sort(oldestFirst);
  if (rule.since === undefined) return roots;
  const since = rule.since;
  const late = new Set(rule.lateJoins);
  const projectDefaults = new Set(rule.projectDefaults);
  const listed = new Set(roots.map((thread) => thread.id));
  const links = rule.links ?? [];
  const sourceOf = new Map(links.map((link) => [link.threadId, link.sourceThreadId]));
  const claimedSources = new Set(links.map((link) => link.sourceThreadId));
  const out: T[] = [];
  const ids = new Set<string>();
  for (const thread of roots) {
    let source = sourceOf.get(thread.id);
    // Native BB handoffs have no structural source link. Fold one only when its named source is
    // already this bot's conversation; a side thread, another bot's thread, or an unknown thread
    // never pulls the handoff into the chain.
    const handoffSource = source === undefined ? handoffSourceFromText(thread.titleFallback) : null;
    if (handoffSource !== null && handoffSource !== thread.id && !claimedSources.has(handoffSource) && ids.has(handoffSource)) {
      source = handoffSource;
      claimedSources.add(handoffSource);
    }
    const history = thread.createdAt < since && !late.has(thread.id);
    const switched = source !== undefined && (ids.has(source) || !listed.has(source));
    if (projectDefaults.has(thread.id)) continue;
    if (out.length === 0 || history || switched) {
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
  reason: LinkReason | null;
  /** Unix ms of the switch, when known. */
  at: number | null;
};

const REASON: Record<LinkReason, string> = { manual: "handoff", "usage-limit": "usage limit", "provider-error": "provider error", "model-removed": "model unavailable" };

/** What the divider between two consecutive segments says: "Claude Code → Codex · handoff". */
export function segmentDivider(earlier: SegmentThread, later: SegmentThread, links: readonly HarnessLink[] = []): SegmentDivider {
  const link = links.find((entry) => entry.sourceThreadId === earlier.id && entry.threadId === later.id);
  if (link) {
    const reason = link.reason ?? "manual";
    return { kind: "switch", label: `${harnessName(link.fromProviderId)} → ${harnessName(link.providerId)} · ${REASON[reason]}`, reason, at: link.switchedAt === 0 ? null : link.switchedAt };
  }
  const name = (providerId: string | null | undefined) => providerId === null || providerId === undefined || providerId === "" ? null : harnessName(providerId);
  const from = name(earlier.providerId);
  const to = name(later.providerId);
  const label = from !== null && to !== null && from !== to ? `${from} → ${to} · new session` : `${to ?? from ?? "Earlier"} · new session`;
  return { kind: "continued", label, reason: null, at: later.createdAt === 0 ? null : later.createdAt };
}

export type EarlierSegment = { threadId: string; title: string; divider: SegmentDivider };

/** Every segment before `threadId`, oldest first, each with the divider that follows it. */
export function earlierSegments(segments: readonly (SegmentThread & { title?: string | null })[], threadId: string, links: readonly HarnessLink[] = []): EarlierSegment[] {
  const out: EarlierSegment[] = [];
  let previous: (SegmentThread & { title?: string | null }) | null = null;
  for (const segment of segments.slice(0, Math.max(0, segments.findIndex((entry) => entry.id === threadId)) + 1)) {
    if (previous) out.push({ threadId: previous.id, title: previous.title ?? "", divider: segmentDivider(previous, segment, links) });
    previous = segment;
  }
  return out;
}

export type SegmentListingRow = { threadId: string; title: string; createdAt: number; providerId: string | null; archived: boolean; dividerAfter: string | null };
export type SegmentListingBot = { id: string; name: string; conversationThreadId: string | null; segments: SegmentListingRow[] };

/** One bot's segments for the migration listing, oldest first. `threads` are the bot's bound threads, archived ones included. */
export function segmentListing(threads: readonly (SegmentThread & { title?: string | null; archivedAt?: number | null })[], botId: string, rule: SegmentRule): SegmentListingRow[] {
  const owned = new Set(threads.map((thread) => thread.id));
  const segments = conversationSegments(threads, (id) => owned.has(id) ? botId : null, botId, rule);
  const newest = segments.at(-1);
  const dividers = newest ? earlierSegments(segments, newest.id, rule.links) : [];
  return segments.map((segment, index) => ({
    threadId: segment.id, title: segment.title ?? "", createdAt: segment.createdAt, providerId: segment.providerId ?? null,
    archived: (segment.archivedAt ?? 0) !== 0, dividerAfter: dividers[index]?.divider.label ?? null,
  }));
}

/** Control characters (C0, DEL, C1) print as spaces. */
const listingText = (value: string) => Array.from(value, (char) => { const code = char.charCodeAt(0); return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char; }).join("");
const listingExcerpt = (value: string, length = 80) => {
  const clean = listingText(value);
  return clean.length > length ? `${clean.slice(0, length - 1)}…` : clean;
};

/** The text of `bb bots segments` (and of the offline dry run): per bot, its segments with a divider between each. */
export function formatSegmentListing(bots: readonly SegmentListingBot[]): string {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
  return [
    ...bots.flatMap((bot) => [
      `${listingText(bot.name)} (${bot.id}): ${bot.segments.length > 0 ? `${bot.segments.length} segment${bot.segments.length === 1 ? "" : "s"}, conversation ${String(bot.conversationThreadId)}` : "no conversation"}`,
      ...bot.segments.flatMap((segment, index) => [
        `  ${index + 1}. ${segment.threadId}\t${when(segment.createdAt)}\t${segment.providerId ?? "—"}${segment.archived ? "\tarchived" : ""}\t${listingExcerpt(segment.title === "" ? "Untitled" : segment.title)}${index === bot.segments.length - 1 ? "\t← conversation" : ""}`,
        ...(segment.dividerAfter === null || segment.dividerAfter === "" ? [] : [`     ── ${listingText(segment.dividerAfter)} ──`]),
      ]),
    ]),
    "Read-only: nothing was moved, archived, rebound or written. The newest segment is each bot's conversation; older ones show above it.",
  ].join("\n");
}
