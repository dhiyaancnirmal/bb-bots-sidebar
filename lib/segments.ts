import type { HarnessLink } from "../contract";
import { harnessName } from "./harness-copy";

/**
 * A bot has one conversation. Underneath it is a chain of BB threads, its segments:
 * the bot's own top-level threads, oldest first. The newest segment is the
 * conversation people open and talk to; older ones render above it as history.
 *
 * Nothing is stored for this. A harness switch adds a newer thread; a migrated bot
 * with several old conversations reads them as earlier segments in creation order.
 * No thread is moved, archived or rebound.
 */
export type SegmentThread = { id: string; parentThreadId: string | null; createdAt: number; providerId?: string | null };

/** A thread is a segment when it is the bot's and not below another of the bot's threads. */
export function isSegment(thread: Pick<SegmentThread, "parentThreadId">, ownerOf: (threadId: string) => string | null | undefined, botId: string): boolean {
  return !thread.parentThreadId || ownerOf(thread.parentThreadId) !== botId;
}

const bySegmentOrder = (a: SegmentThread, b: SegmentThread) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** The bot's segments, oldest first. `threads` are the bot's own threads. */
export function conversationSegments<T extends SegmentThread>(threads: readonly T[], ownerOf: (threadId: string) => string | null | undefined, botId: string): T[] {
  return threads.filter((thread) => isSegment(thread, ownerOf, botId)).sort(bySegmentOrder);
}

/** The conversation's live segment: the newest one. */
export function newestSegment<T extends SegmentThread>(threads: readonly T[], ownerOf: (threadId: string) => string | null | undefined, botId: string): T | null {
  return conversationSegments(threads, ownerOf, botId).at(-1) ?? null;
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
