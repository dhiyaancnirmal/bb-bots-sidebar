import { useEffect, useMemo, useState } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../../contract";
import type { BoardDecision } from "../../lib/swarm-board-schema";
import { BotIcon } from "../bot-icon";
import "../../yoji-inbox.css";

type BoardRef = BoardDecision["attachments"][number];

export type DecisionAction = "approve" | "reject" | "snooze" | "convert";

export type DecisionActionInput = {
  action: DecisionAction;
  decision: BoardDecision;
  option: BoardDecision["options"][number] | null;
  reply: string;
  resolutionNote?: string;
};

export type DecisionCardProps = {
  decision: BoardDecision;
  bot?: BotMetadata | null;
  projectName?: string | null;
  thread?: PluginSidebarThread | null;
  compact?: boolean;
  busyAction?: DecisionAction | "reply" | null;
  onAction?: (input: DecisionActionInput) => void | Promise<void>;
  onReply?: (decision: BoardDecision, reply: string) => void | Promise<void>;
  onOpenThread?: (threadId: string) => void;
};

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif"];

function safeHttpUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function isImageAttachment(ref: BoardRef): boolean {
  if (ref.url?.startsWith("data:image/")) return /^data:image\/(png|jpe?g|gif|webp|avif);/i.test(ref.url);
  const url = safeHttpUrl(ref.url);
  if (!url) return false;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return IMAGE_EXTENSIONS.some((extension) => pathname.endsWith(extension));
  } catch {
    return false;
  }
}

export function decisionResolutionNote(option: BoardDecision["options"][number] | null, reply: string): string | undefined {
  const pieces: string[] = [];
  if (option) pieces.push(`Selected option: ${option.label}`);
  const trimmed = reply.trim();
  if (trimmed) pieces.push(trimmed);
  return pieces.length ? pieces.join("\n\n").slice(0, 2000) : undefined;
}

function attachmentLabel(ref: BoardRef, index: number): string {
  return ref.label ?? ref.id ?? ref.path ?? ref.url ?? `${ref.type} ${index + 1}`;
}

function formatTime(timestamp: number | null): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function statusCopy(status: BoardDecision["status"]): string {
  if (status === "pending") return "Decision needed";
  if (status === "approved") return "Approved";
  if (status === "rejected") return "Rejected";
  if (status === "snoozed") return "Snoozed";
  return "Turned into a task";
}

function Avatar({ bot }: { bot: BotMetadata | null | undefined }) {
  if (bot) return <BotIcon avatar={bot.avatar} size={34} label={bot.name} mood="waiting" />;
  return <span className="yoji-inbox-decision-avatar-fallback" aria-hidden="true">?</span>;
}

function AttachmentPreview({ attachment, index, onOpenThread }: {
  attachment: BoardRef;
  index: number;
  onOpenThread?: (threadId: string) => void;
}) {
  const label = attachmentLabel(attachment, index);
  const image = isImageAttachment(attachment) ? attachment.url : null;
  const url = safeHttpUrl(attachment.url);
  const threadId = attachment.type === "thread" ? attachment.id ?? null : null;
  const body = image ? (
    <img className="yoji-inbox-attachment-image" src={image} alt={label} loading="lazy" referrerPolicy="no-referrer" />
  ) : (
    <span className="yoji-inbox-attachment-artifact">
      <span className="yoji-inbox-attachment-kind">{attachment.type}</span>
      <span className="yoji-inbox-attachment-label">{label}</span>
      {attachment.path ? <span className="yoji-inbox-attachment-path">{attachment.path}</span> : null}
    </span>
  );
  if (threadId && onOpenThread) {
    return <button type="button" className="yoji-inbox-attachment yoji-inbox-attachment-button" onClick={() => onOpenThread(threadId)}>{body}</button>;
  }
  if (url) {
    return <a className="yoji-inbox-attachment" href={url} target="_blank" rel="noreferrer">{body}</a>;
  }
  return <span className="yoji-inbox-attachment">{body}</span>;
}

export function DecisionCard({
  decision,
  bot,
  projectName,
  thread,
  compact = false,
  busyAction = null,
  onAction,
  onReply,
  onOpenThread,
}: DecisionCardProps) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [localBusy, setLocalBusy] = useState<DecisionAction | "reply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setSelectedKey(null);
    setReply("");
    setError(null);
  }, [decision.id]);

  const options = useMemo(() => decision.options.map((option) => ({ key: option.id ?? option.label, option })), [decision.options]);
  const selected = options.find(({ key }) => key === selectedKey)?.option ?? null;
  const pending = decision.status === "pending";
  const actionable = pending || decision.status === "snoozed";
  const busy = busyAction ?? localBusy;
  const resolutionNote = decisionResolutionNote(selected, reply);

  async function run(action: DecisionAction) {
    if (!onAction || busy) return;
    setLocalBusy(action);
    setError(null);
    try {
      await onAction({ action, decision, option: selected, reply, resolutionNote });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLocalBusy(null);
    }
  }

  async function replyToDecision() {
    const trimmed = reply.trim();
    if (!trimmed) {
      if (decision.threadId) onOpenThread?.(decision.threadId);
      return;
    }
    if (!onReply || busy) return;
    setLocalBusy("reply");
    setError(null);
    try {
      await onReply(decision, trimmed);
      setReply("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLocalBusy(null);
    }
  }

  return <article className={`yoji-inbox-decision-card${compact ? " yoji-inbox-decision-card-compact" : ""}`} data-status={decision.status} aria-labelledby={`decision-${decision.id}-title`}>
    <header className="yoji-inbox-decision-head">
      <div className="yoji-inbox-decision-kicker-row">
        <span className="yoji-inbox-decision-kicker">{statusCopy(decision.status)}</span>
        {projectName ? <span className="yoji-inbox-project-pill">{projectName}</span> : null}
        <time className="yoji-inbox-decision-time" dateTime={new Date(decision.createdAt).toISOString()}>{formatTime(decision.createdAt)}</time>
      </div>
      <div className="yoji-inbox-decision-requester">
        <Avatar bot={bot} />
        <div className="yoji-inbox-decision-requester-copy">
          <span className="yoji-inbox-decision-bot">{bot?.name ?? "Unknown bot"}</span>
          <span className="yoji-inbox-decision-bot-meta">{bot?.role ?? "Bot"}{thread ? ` · ${thread.displayTitle || thread.title}` : ""}</span>
        </div>
      </div>
      <h2 className="yoji-inbox-decision-title" id={`decision-${decision.id}-title`}>{decision.title}</h2>
    </header>

    {decision.summary ? <p className="yoji-inbox-decision-summary">{decision.summary}</p> : null}

    {decision.attachments.length ? <div className="yoji-inbox-attachments" aria-label="Attachments">
      {decision.attachments.map((attachment, index) => <AttachmentPreview key={`${attachment.type}:${attachment.id ?? attachment.url ?? attachment.path ?? index}`} attachment={attachment} index={index} onOpenThread={onOpenThread} />)}
    </div> : null}

    {!actionable ? <div className="yoji-inbox-decision-settled" data-status={decision.status}>
      <span>{statusCopy(decision.status)}</span>
      {decision.resolvedAt ? <time dateTime={new Date(decision.resolvedAt).toISOString()}>{formatTime(decision.resolvedAt)}</time> : null}
      {decision.resolutionNote ? <p>{decision.resolutionNote}</p> : null}
    </div> : null}

    {actionable && options.length ? <div className="yoji-inbox-option-list" aria-label="Decision options">
      {options.map(({ key, option }) => <button
        type="button"
        key={key}
        className="yoji-inbox-option"
        aria-pressed={selectedKey === key}
        onClick={() => setSelectedKey((current) => current === key ? null : key)}
      >
        <span className="yoji-inbox-option-label">{option.label}</span>
        {option.description ? <span className="yoji-inbox-option-description">{option.description}</span> : null}
      </button>)}
    </div> : null}

    {actionable ? <label className="yoji-inbox-custom-reply">
      <span>Other…</span>
      <textarea
        aria-label="Custom reply"
        value={reply}
        rows={compact ? 2 : 3}
        placeholder="Add a note or reply with your own answer"
        onChange={(event) => setReply(event.currentTarget.value)}
      />
    </label> : null}

    {error ? <p className="yoji-inbox-decision-error" role="alert">{error}</p> : null}

    {actionable ? <footer className="yoji-inbox-decision-actions">
      <button type="button" className="yoji-inbox-action yoji-inbox-action-primary" disabled={Boolean(busy)} onClick={() => void run("approve")}>{busy === "approve" ? "Approving…" : "Approve"}</button>
      <button type="button" className="yoji-inbox-action yoji-inbox-action-danger" disabled={Boolean(busy)} onClick={() => void run("reject")}>{busy === "reject" ? "Rejecting…" : "Reject"}</button>
      <button type="button" className="yoji-inbox-action" disabled={Boolean(busy) || (!reply.trim() && !decision.threadId)} onClick={() => void replyToDecision()}>{busy === "reply" ? "Replying…" : "Reply"}</button>
      <span className="yoji-inbox-action-spacer" />
      {pending ? <button type="button" className="yoji-inbox-action yoji-inbox-action-quiet" disabled={Boolean(busy)} onClick={() => void run("snooze")}>{busy === "snooze" ? "Snoozing…" : "Snooze"}</button> : null}
      <button type="button" className="yoji-inbox-action yoji-inbox-action-quiet" disabled={Boolean(busy)} onClick={() => void run("convert")}>{busy === "convert" ? "Creating…" : "Turn into Task"}</button>
    </footer> : null}
  </article>;
}
