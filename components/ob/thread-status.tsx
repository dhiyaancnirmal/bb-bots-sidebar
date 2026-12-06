import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { threadStatus, type ThreadStatus } from "../../lib/bot-view";
import { orbState, WorkingOrb } from "./working-orb";
import { MessageCircleQuestionMark, Split, XMark } from "./icons";

export function statusLabel(status: ThreadStatus, unread: number) {
  return status === "waiting" ? "Waiting for you" : status === "error" ? "Unread error" : status === "working" ? "Working" : status === "unread" ? `${unread} unread` : "";
}

export function StatusBadge({ status, unread, thread }: { status: ThreadStatus; unread: number; thread?: PluginSidebarThread }) {
  if (status === "idle") return null;
  return <span className={`agent-row-agent-status agent-row-agent-status-${status}`} data-state={status} aria-hidden="true">
    {status === "working" ? <WorkingOrb state={orbState(thread)} size={14} /> : null}
    {status === "waiting" ? <MessageCircleQuestionMark /> : null}
    {status === "error" ? <XMark /> : null}
    {status === "unread" ? <span className="agent-row-unread-count">{unread > 9 ? "9+" : unread}</span> : null}
  </span>;
}

export function OpenBotThreadStatus({ thread }: { thread: PluginSidebarThread }) {
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const indicator = thread.hasPendingInteraction ? "waiting-for-input"
    : thread.indicator === "unread-error" ? thread.indicator
    : hasUnsubmittedDraft ? "draft" : thread.indicator;
  if (rowStatus || hasUnsubmittedDraft || indicator === "queued-waiting" || indicator === "queued-failed") {
    return <ThreadStatusGlyph indicator={indicator} rowStatus={rowStatus} size="compact" />;
  }
  const status = threadStatus(thread);
  if (status === "idle") return <Split />;
  const label = statusLabel(status, thread.isUnread ? 1 : 0);
  return <span className="ob-thread-state" data-kind={status} role="img" aria-label={label}>
    {status === "working" ? <span className="ob-thread-state-working"><WorkingOrb state={orbState(thread)} size={16} /></span> : null}
    {status === "waiting" ? <span className="ob-thread-state-icon"><MessageCircleQuestionMark /></span> : null}
    {status === "error" ? <span className="ob-thread-state-icon"><XMark /></span> : null}
    {status === "unread" ? <span className="ob-thread-unread" /> : null}
  </span>;
}
