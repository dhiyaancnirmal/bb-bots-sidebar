import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ThreadChat, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import { sidebarTime } from "../lib/bot-view";
import "../openbot.css";

export type ConversationSegmentsResult = z.infer<typeof rpcContract.conversation_segments.output>;
type Earlier = ConversationSegmentsResult["earlier"][number];

const BOTS_CHANGED = "project-bots-changed";
/** Earlier segments closest to the live one mount at once; older ones mount as they near the viewport. */
const EAGER_SEGMENTS = 3;

// One read per thread, shared by every message row of that thread, until the plugin publishes a change.
const cache = new Map<string, Promise<ConversationSegmentsResult>>();

/** The conversation `threadId` belongs to, as segments. */
export function useConversationSegments(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [generation, setGeneration] = useState(0);
  const [value, setValue] = useState<ConversationSegmentsResult | null>(null);
  useRealtime(BOTS_CHANGED, () => { cache.clear(); setGeneration((current) => current + 1); });
  useEffect(() => {
    let live = true;
    let pending = cache.get(threadId);
    if (!pending) {
      pending = rpc.call("conversation_segments", { threadId });
      cache.set(threadId, pending);
      pending.then((result) => { if (!result.anchorFinal) cache.delete(threadId); }, () => cache.delete(threadId));
    }
    pending.then((result) => { if (live) setValue(result); }, () => {});
    return () => { live = false; };
  }, [rpc, threadId, generation]);
  return value;
}

/** True inside the history, so the embedded segments do not render history of their own. */
const InHistory = createContext(false);

export function SegmentDivider({ divider }: { divider: Earlier["divider"] }) {
  return <div className="ob-switch-marker-row ob-segment-divider" role="separator" aria-label={divider.label}>
    <div className="ob-switch-marker" data-reason={divider.reason ?? "manual"} data-kind={divider.kind}>
      <span className="ob-switch-marker-side" />
      <span className="ob-switch-marker-center">
        <span className="ob-switch-marker-label">{divider.label}</span>
        {divider.at ? <time className="ob-switch-marker-time" dateTime={new Date(divider.at).toISOString()}>{sidebarTime(divider.at)}</time> : null}
      </span>
      <span className="ob-switch-marker-side" />
    </div>
  </div>;
}

/** An older segment that mounts its transcript once it comes within reach of the viewport. */
function LazySegment({ segment }: { segment: Earlier }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || near) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: "2000px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);
  return <div ref={ref} data-segment={segment.threadId} className="ob-segment">
    {near ? <ThreadChat threadId={segment.threadId} variant="timeline" layout="document" />
      : <div className="ob-segment-placeholder" aria-hidden="true">{segment.title}</div>}
  </div>;
}

/** Every earlier segment, oldest first, each followed by its divider. */
export function ConversationHistory({ earlier }: { earlier: readonly Earlier[] }) {
  return <InHistory.Provider value={true}>
    <div className="ob-history" aria-label="Earlier in this conversation">
      {earlier.map((segment, index) => <div key={segment.threadId}>
        {index >= earlier.length - EAGER_SEGMENTS
          ? <div data-segment={segment.threadId} className="ob-segment"><ThreadChat threadId={segment.threadId} variant="timeline" layout="document" /></div>
          : <LazySegment segment={segment} />}
        <SegmentDivider divider={segment.divider} />
      </div>)}
    </div>
  </InHistory.Provider>;
}

// BB mounts the slot only beside messages it shows, and folds a turn's early replies into its
// work summary. Of the first turn's messages that mounted, the earliest carries the history.
const mounted = new Map<string, Set<number>>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

function useFirstMounted(threadId: string, index: number): boolean {
  const [, rerender] = useState(0);
  useEffect(() => {
    if (index < 0) return;
    const listener = () => rerender((current) => current + 1);
    listeners.add(listener);
    const set = mounted.get(threadId) ?? new Set<number>();
    mounted.set(threadId, set.add(index));
    changed();
    return () => {
      listeners.delete(listener);
      set.delete(index);
      if (!set.size) mounted.delete(threadId);
      changed();
    };
  }, [threadId, index]);
  const set = mounted.get(threadId);
  return index >= 0 && Boolean(set) && Math.min(...set!) === index;
}

function HistoryAboveFirstMessage({ threadId, messageId }: { threadId: string; messageId: string }) {
  const segments = useConversationSegments(threadId);
  const index = segments?.earlier.length ? segments.anchorMessageIds.indexOf(messageId) : -1;
  const first = useFirstMounted(threadId, index);
  if (!segments || !first) return null;
  return <ConversationHistory earlier={segments.earlier} />;
}

/**
 * `experimental_messageMetadata` above each message: on a segment's first message
 * it renders the bot's earlier segments, so scrolling up in the newest thread shows the
 * whole conversation in BB's own renderer.
 */
export function EarlierSegmentsAboveMessage({ message }: ExperimentalMessageMetadataProps) {
  const nested = useContext(InHistory);
  if (nested) return null;
  return <HistoryAboveFirstMessage threadId={message.threadId} messageId={message.id} />;
}
