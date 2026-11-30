import { useEffect, useMemo, useState } from "react";
import { experimental_useSidebarThreads, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useBotData } from "../../hooks/use-bot-data";
import { sidebarTime } from "../../lib/bot-view";
import { buildInboxItems, inboxCounts, inboxStatusLabel, visibleInboxItems, type InboxItem, type InboxTab } from "../../lib/inbox-view";
import type { BoardDecision } from "../../lib/swarm-board-schema";
import { BotIcon } from "../bot-icon";
import { DecisionCard, type DecisionActionInput } from "./decision-card";
import { useBoardDecisions } from "./use-board-decisions";
import "../../yoji-inbox.css";

export type InboxViewProps = {
  items: readonly InboxItem[];
  loading?: boolean;
  error?: string | null;
  initialTab?: InboxTab;
  unreadOnlyInitial?: boolean;
  onDecisionAction?: (input: DecisionActionInput) => void | Promise<void>;
  onReplyDecision?: (decision: BoardDecision, reply: string) => void | Promise<void>;
  onOpenThread?: (threadId: string) => void;
};

const TABS: Array<{ id: InboxTab; label: string }> = [
  { id: "primary", label: "Primary" },
  { id: "later", label: "Later" },
  { id: "archived", label: "Archived" },
];

function timeFor(item: InboxItem): string {
  return sidebarTime(item.sortAt);
}

function ItemGlyph({ item }: { item: InboxItem }) {
  if (item.bot) return <BotIcon avatar={item.bot.avatar} size={30} label={item.bot.name} mood={item.status === "error" ? "failed" : item.status === "working" ? "working" : "waiting"} />;
  return <span className="yoji-inbox-row-glyph" data-kind={item.kind} aria-hidden="true">{item.kind === "decision" ? "?" : "!"}</span>;
}

function InboxRow({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
  return <button type="button" className="yoji-inbox-row" data-kind={item.kind} data-status={item.status} aria-current={selected ? "true" : undefined} onClick={onSelect}>
    <span className="yoji-inbox-row-avatar"><ItemGlyph item={item} /></span>
    <span className="yoji-inbox-row-copy">
      <span className="yoji-inbox-row-topline">
        <span className="yoji-inbox-row-kind">{item.kind === "decision" ? "Decision" : "Thread"}</span>
        <span className="yoji-inbox-row-title">{item.title}</span>
        {item.unread ? <span className="yoji-inbox-unread-dot" role="img" aria-label="Unread" /> : null}
        <time className="yoji-inbox-row-time" dateTime={new Date(item.sortAt).toISOString()}>{timeFor(item)}</time>
      </span>
      <span className="yoji-inbox-row-summary">{item.summary || inboxStatusLabel(item)}</span>
      <span className="yoji-inbox-row-meta">
        {item.bot ? <span>{item.bot.name}</span> : null}
        {item.projectName ? <span className="yoji-inbox-row-project">{item.projectName}</span> : null}
        <span>{inboxStatusLabel(item)}</span>
      </span>
    </span>
  </button>;
}

function ThreadAttentionCard({ item, onOpenThread }: { item: InboxItem; onOpenThread?: (threadId: string) => void }) {
  const thread = item.thread;
  if (!thread) return null;
  const activity = [
    thread.activity.backgroundAgents ? `${thread.activity.backgroundAgents} background agent${thread.activity.backgroundAgents === 1 ? "" : "s"}` : null,
    thread.activity.backgroundCommands ? `${thread.activity.backgroundCommands} background command${thread.activity.backgroundCommands === 1 ? "" : "s"}` : null,
    thread.activity.workflows ? `${thread.activity.workflows} workflow${thread.activity.workflows === 1 ? "" : "s"}` : null,
    thread.queuedWork !== "none" ? `Queued work: ${thread.queuedWork}` : null,
  ].filter(Boolean).join(" · ");
  return <article className="yoji-inbox-thread-card" aria-labelledby={`thread-${thread.id}-title`}>
    <header className="yoji-inbox-thread-head">
      <span className={`yoji-inbox-thread-status yoji-inbox-thread-status-${item.status}`}>{inboxStatusLabel(item)}</span>
      {item.projectName ? <span className="yoji-inbox-project-pill">{item.projectName}</span> : null}
    </header>
    <div className="yoji-inbox-thread-identity">
      <ItemGlyph item={item} />
      <div>
        <h2 id={`thread-${thread.id}-title`}>{item.title}</h2>
        <p>{item.bot ? `${item.bot.name} · ${item.bot.role}` : "Bot conversation"}</p>
      </div>
    </div>
    <dl className="yoji-inbox-thread-facts">
      <div><dt>Status</dt><dd>{item.summary}</dd></div>
      <div><dt>Updated</dt><dd><time dateTime={new Date(thread.updatedAt).toISOString()}>{sidebarTime(thread.updatedAt)}</time></dd></div>
      {thread.host?.name ? <div><dt>Machine</dt><dd>{thread.host.name}</dd></div> : null}
      {thread.environment?.branchName ? <div><dt>Branch</dt><dd className="yoji-inbox-mono">{thread.environment.branchName}</dd></div> : null}
      {activity ? <div><dt>Activity</dt><dd>{activity}</dd></div> : null}
    </dl>
    <footer className="yoji-inbox-thread-actions">
      <button type="button" className="yoji-inbox-action yoji-inbox-action-primary" disabled={!onOpenThread} onClick={() => onOpenThread?.(thread.id)}>Open thread</button>
    </footer>
  </article>;
}

function EmptyState({ tab, unreadOnly }: { tab: InboxTab; unreadOnly: boolean }) {
  const copy = tab === "primary"
    ? unreadOnly ? "No unread items need you." : "Nothing needs you right now."
    : tab === "later" ? "No snoozed decisions." : "No archived items yet.";
  return <div className="yoji-inbox-empty"><strong>{copy}</strong><span>Waiting threads and board decisions will appear here.</span></div>;
}

export function InboxView({
  items,
  loading = false,
  error = null,
  initialTab = "primary",
  unreadOnlyInitial = false,
  onDecisionAction,
  onReplyDecision,
  onOpenThread,
}: InboxViewProps) {
  const [tab, setTab] = useState<InboxTab>(initialTab);
  const [unreadOnly, setUnreadOnly] = useState(unreadOnlyInitial);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const counts = useMemo(() => inboxCounts(items), [items]);
  const visible = useMemo(() => visibleInboxItems(items, tab, unreadOnly), [items, tab, unreadOnly]);
  const selected = visible.find((item) => item.id === selectedId) ?? visible[0] ?? null;

  useEffect(() => {
    if (selected?.id !== selectedId) setSelectedId(selected?.id ?? null);
  }, [selected?.id, selectedId]);

  return <section className="yoji-inbox" aria-labelledby="yoji-inbox-title">
    <header className="yoji-inbox-header">
      <div className="yoji-inbox-heading">
        <div>
          <p className="yoji-inbox-eyebrow">Needs you</p>
          <h1 id="yoji-inbox-title">Inbox</h1>
        </div>
        <span className="yoji-inbox-live-count" aria-live="polite" aria-label={`${counts.primary} primary items`}>{counts.primary}</span>
      </div>
      <div className="yoji-inbox-controls">
        <div className="yoji-inbox-tabs" role="tablist" aria-label="Inbox folders">
          {TABS.map((entry) => <button
            type="button"
            role="tab"
            key={entry.id}
            aria-selected={tab === entry.id}
            className="yoji-inbox-tab"
            onClick={() => setTab(entry.id)}
          >{entry.label}<span>{counts[entry.id]}</span></button>)}
        </div>
        <button type="button" className="yoji-inbox-unread-toggle" aria-pressed={unreadOnly} onClick={() => setUnreadOnly((value) => !value)}>
          <span aria-hidden="true" /> Unread only
        </button>
      </div>
    </header>

    {error ? <p className="yoji-inbox-error" role="alert">{error}</p> : null}

    <div className="yoji-inbox-split-pane">
      <div className="yoji-inbox-list-pane" role="list" aria-label="Inbox items">
        {loading && !items.length ? <div className="yoji-inbox-empty"><strong>Loading inbox…</strong><span>Reading live threads and board decisions.</span></div> : null}
        {!loading && !visible.length ? <EmptyState tab={tab} unreadOnly={unreadOnly} /> : null}
        {visible.map((item) => <div role="listitem" key={item.id}>
          <InboxRow item={item} selected={selected?.id === item.id} onSelect={() => setSelectedId(item.id)} />
        </div>)}
      </div>
      <div className="yoji-inbox-detail-pane">
        {selected ? selected.kind === "decision" && selected.decision ? (
          <DecisionCard
            decision={selected.decision}
            bot={selected.bot}
            projectName={selected.projectName}
            thread={selected.thread}
            onAction={onDecisionAction}
            onReply={onReplyDecision}
            onOpenThread={onOpenThread}
          />
        ) : (
          <ThreadAttentionCard item={selected} onOpenThread={onOpenThread} />
        ) : <div className="yoji-inbox-detail-empty">Choose an item to review it.</div>}
      </div>
    </div>
  </section>;
}

export type InboxPageProps = {
  onOpenThread?: (threadId: string) => void;
};

function decisionProject(decision: BoardDecision, channels: readonly { id: string; projectId: string | null }[], threads: readonly PluginSidebarThread[]): string | null {
  const channelProject = channels.find((channel) => channel.id === decision.channelId)?.projectId;
  if (channelProject) return channelProject;
  return threads.find((thread) => thread.id === decision.threadId)?.projectId ?? null;
}

export function InboxPage({ onOpenThread }: InboxPageProps = {}) {
  const sidebar = experimental_useSidebarThreads();
  const botData = useBotData();
  const board = useBoardDecisions();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [actionError, setActionError] = useState<string | null>(null);

  const items = useMemo(() => buildInboxItems({
    threads: sidebar.threads,
    decisions: board.decisions,
    bots: botData.bots,
    projects: botData.projects,
    channels: board.channels,
    threadBindings: botData.threadBindings,
    detachedThreadIds: botData.detachedThreadIds,
  }), [sidebar.threads, board.decisions, botData.bots, botData.projects, board.channels, botData.threadBindings, botData.detachedThreadIds]);

  const openThread = (threadId: string) => {
    if (onOpenThread) onOpenThread(threadId);
    else navigate.toThread(threadId);
  };

  async function handleDecisionAction(input: DecisionActionInput) {
    setActionError(null);
    const note = input.resolutionNote;
    try {
      if (input.action === "approve") await board.resolve({ decisionId: input.decision.id, status: "approved", ...(note ? { resolutionNote: note } : {}) });
      if (input.action === "reject") await board.resolve({ decisionId: input.decision.id, status: "rejected", ...(note ? { resolutionNote: note } : {}) });
      if (input.action === "snooze") await board.resolve({ decisionId: input.decision.id, status: "snoozed", ...(note ? { resolutionNote: note } : {}) });
      if (input.action === "convert") {
        const notes = [input.decision.summary, note].filter(Boolean).join("\n\n").slice(0, 4000);
        await board.resolve({
          decisionId: input.decision.id,
          status: "converted",
          ...(note ? { resolutionNote: note } : {}),
          task: {
            title: input.decision.title,
            ...(notes ? { notes } : {}),
            projectId: decisionProject(input.decision, board.channels, sidebar.threads),
            botId: input.decision.botId,
            linkedThreadId: input.decision.threadId,
          },
        });
      }
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }

  async function handleReply(decision: BoardDecision, reply: string) {
    if (!decision.threadId) throw new Error("This decision is not linked to a thread.");
    setActionError(null);
    try {
      await sdk.threads.send({
        threadId: decision.threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: reply, mentions: [] }],
      });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }

  const errors = [botData.error, board.error, actionError].filter(Boolean).join(" · ") || null;
  return <InboxView
    items={items}
    loading={!botData.loaded || !board.loaded}
    error={errors}
    onDecisionAction={handleDecisionAction}
    onReplyDecision={handleReply}
    onOpenThread={openThread}
  />;
}
