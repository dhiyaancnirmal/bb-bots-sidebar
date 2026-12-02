import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { threadStatus, type ThreadStatus } from "../../lib/bot-view";
import { MessageCircleQuestionMark, Split, XMark } from "./icons";

export function statusLabel(status: ThreadStatus, unread: number) {
  return status === "waiting" ? "Waiting for you" : status === "error" ? "Unread error" : status === "working" ? "Working" : status === "unread" ? `${unread} unread` : "";
}

export function StatusBadge({ status, unread }: { status: ThreadStatus; unread: number }) {
  if (status === "idle") return null;
  return <span className={`agent-row-agent-status agent-row-agent-status-${status}`} data-state={status} aria-hidden="true">
    {status === "working" ? <span className="agent-row-thinking-dots"><i /><i /><i /></span> : null}
    {status === "waiting" ? <MessageCircleQuestionMark /> : null}
    {status === "error" ? <XMark /> : null}
    {status === "unread" ? <span className="agent-row-unread-count">{unread > 9 ? "9+" : unread}</span> : null}
  </span>;
}

/** The indicator BB and this plugin show for a conversation; null for an idle one when `idle` is "none". */
function useThreadStatusNode(thread: PluginSidebarThread, idle: "split" | "none") {
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const indicator = thread.hasPendingInteraction ? "waiting-for-input"
    : thread.indicator === "unread-error" ? thread.indicator
    : hasUnsubmittedDraft ? "draft" : thread.indicator;
  if (rowStatus || hasUnsubmittedDraft || indicator === "queued-waiting" || indicator === "queued-failed") {
    return <ThreadStatusGlyph indicator={indicator} rowStatus={rowStatus} size="compact" />;
  }
  const status = threadStatus(thread);
  if (status === "idle") return idle === "none" ? null : <Split />;
  const label = statusLabel(status, thread.isUnread ? 1 : 0);
  return <span className="ob-thread-state" data-kind={status} role="img" aria-label={label}>
    {status === "working" ? <span className="ob-thread-state-working"><span className="agent-row-thinking-dots"><i /><i /><i /></span></span> : null}
    {status === "waiting" ? <span className="ob-thread-state-icon"><MessageCircleQuestionMark /></span> : null}
    {status === "error" ? <span className="ob-thread-state-icon"><XMark /></span> : null}
    {status === "unread" ? <span className="ob-thread-unread" /> : null}
  </span>;
}

export function OpenBotThreadStatus({ thread }: { thread: PluginSidebarThread }) {
  return useThreadStatusNode(thread, "split");
}

/** The status at the end of a row: nothing, and no reserved width, while the conversation is idle. */
export function TrailingThreadStatus({ thread }: { thread: PluginSidebarThread }) {
  const node = useThreadStatusNode(thread, "none");
  return node ? <span className="ob-thread-icon ob-flat-state">{node}</span> : null;
}
