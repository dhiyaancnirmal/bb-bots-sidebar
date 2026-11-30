import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useSidebarThreads,
  useBbNavigate,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../../contract";
import { useBotData } from "../../hooks/use-bot-data";
import { useBotEditor } from "../../hooks/use-bot-editor";
import { useStartConversation } from "../../hooks/use-start-conversation";
import { useSidebarViewPreferences } from "../../hooks/use-sidebar-view-preferences";
import { sidebarTime, threadStatus, type ThreadStatus } from "../../lib/bot-view";
import {
  buildSidebarView,
  type SidebarBotItem,
  type SidebarChatItem,
  type SidebarConversationNode,
  type SidebarFilter,
  type SidebarGrouping,
  type SidebarGroupView,
  type SidebarItem,
  type SidebarSort,
} from "../../lib/sidebar-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { SidebarBotIcon } from "../sidebar-bot-icon";
import { ConversationDialog, type ConversationTarget } from "../conversation-dialog";
import { AssignConversationDialog } from "../assign-conversation-dialog";
import { worktreeLaunchEnvironment, projectLaunchEnvironment } from "../../lib/worktree-launch";
import { ProjectCreateDialog } from "../project-create-dialog";
import { ChevronDown, MessageCirclePlus, MessageCircleQuestionMark, Plus, Split, XMark } from "./icons";
import { ThreadMenu } from "./thread-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import "../../openbot.css";

const CARD_OPEN_DELAY = 700;
const CARD_CLOSE_DELAY = 220;

export const SIDEBAR_QUICK_LINKS = Object.freeze([
  { id: "inbox", title: "Inbox", path: "inbox" },
  { id: "swarm", title: "Swarm", path: "swarm" },
  { id: "tasks", title: "Tasks", path: "tasks" },
] as const);

function statusLabel(status: ThreadStatus, unread: number) {
  return status === "waiting" ? "Waiting for you" : status === "error" ? "Unread error" : status === "working" ? "Working" : status === "unread" ? `${unread} unread` : "";
}

function SectionCount({ count, collapsed, noun }: { count: number; collapsed: boolean; noun: string }) {
  if (!collapsed) return null;
  return <><span className="ob-section-count" aria-hidden="true">({count})</span><span className="ob-sr-only">{count} {noun}</span></>;
}

function StatusBadge({ status, unread }: { status: ThreadStatus; unread: number }) {
  if (status === "idle") return null;
  return <span className={`agent-row-agent-status agent-row-agent-status-${status}`} data-state={status} aria-hidden="true">
    {status === "working" ? <span className="agent-row-thinking-dots"><i /><i /><i /></span> : null}
    {status === "waiting" ? <MessageCircleQuestionMark /> : null}
    {status === "error" ? <XMark /> : null}
    {status === "unread" ? <span className="agent-row-unread-count">{unread > 9 ? "9+" : unread}</span> : null}
  </span>;
}

function OpenBotThreadStatus({ thread }: { thread: PluginSidebarThread }) {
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
    {status === "working" ? <span className="ob-thread-state-working"><span className="agent-row-thinking-dots"><i /><i /><i /></span></span> : null}
    {status === "waiting" ? <span className="ob-thread-state-icon"><MessageCircleQuestionMark /></span> : null}
    {status === "error" ? <span className="ob-thread-state-icon"><XMark /></span> : null}
    {status === "unread" ? <span className="ob-thread-unread" /> : null}
  </span>;
}

function InboxIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.5 5.5 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.5A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.5Z" /></svg>;
}
function SwarmIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>;
}
function TasksIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 1.8 1.8L9 4.5" /><path d="M12 6h8" /><path d="m4 13 1.8 1.8L9 11.5" /><path d="M12 13h8" /><path d="m4 20 1.8 1.8L9 18.5" /><path d="M12 20h8" /></svg>;
}
function FilterIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16l-6.2 7.2v5.3L10.2 20v-7.8Z" /></svg>;
}
function SortIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 4v16" /><path d="m4 16 3 3 3-3" /><path d="M17 20V4" /><path d="m14 8 3-4 3 4" /></svg>;
}
function GroupIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16" /><path d="M7 12h13" /><path d="M10 19h10" /></svg>;
}

function quickIcon(id: string) {
  if (id === "inbox") return <InboxIcon />;
  if (id === "swarm") return <SwarmIcon />;
  return <TasksIcon />;
}

function ViewControl<T extends string>({ label, value, options, icon, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; count?: number }[];
  icon: ReactNode;
  onChange: (value: T) => void;
}) {
  const portalScope = usePortalScopeProps();
  const current = options.find((option) => option.value === value) ?? options[0];
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild>
      <button type="button" className="ob-view-control" aria-label={`${label}: ${current?.label ?? value}`} title={`${label}: ${current?.label ?? value}`}>
        {icon}<span className="ob-view-control-label">{current?.label ?? value}</span><ChevronDown />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="start" sideOffset={4} aria-label={label} className="ob-menu ob-view-menu">
      <DropdownMenu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
        {options.map((option) => <DropdownMenu.RadioItem key={option.value} className="ob-menu-item ob-view-menu-item" value={option.value}>
          <span>{option.label}</span>{option.count !== undefined ? <span className="ob-view-menu-count">{option.count}</span> : null}
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

function CrewPulse({ count }: { count: number }) {
  if (!count) return null;
  return <span className="ob-crew-pulse" role="img" aria-label={`${count} crew ${count === 1 ? "thread" : "threads"} running`} title={`${count} crew ${count === 1 ? "thread" : "threads"} running`}>
    <i /><i /><i /><span>{count > 9 ? "9+" : count}</span>
  </span>;
}

function NeedsYou({ count, error }: { count: number; error: boolean }) {
  if (!count) return null;
  return <span className="ob-needs-you" data-error={error ? "" : undefined} title={error ? "Something needs attention" : "Waiting for you"}>
    <i />Needs you{count > 1 ? <span>{count}</span> : null}
  </span>;
}

export function flattenSidebarConversations(nodes: readonly SidebarConversationNode[]): SidebarConversationNode[] {
  return nodes.flatMap((node) => [node, ...flattenSidebarConversations(node.children)]);
}

export function sidebarConversationHint(node: SidebarConversationNode, model: string | null): string {
  return [node.providerId, model, node.hostName].filter(Boolean).join(" · ");
}

function RailStatusDot({ node }: { node: SidebarConversationNode }) {
  const label = node.indicatorLabel ?? (statusLabel(node.status, node.isUnread ? 1 : 0) || "Idle");
  return <span className="ob-rail-status" data-status={node.status} role="img" aria-label={label} title={label}><i /></span>;
}

function CardThreadRow({ thread, current, onOpen }: { thread: PluginSidebarThread; current: boolean; onOpen: (thread: PluginSidebarThread) => void }) {
  return <li>
    <ThreadMenu thread={thread}>
      <button type="button" className="ob-thread-card-row" aria-current={current ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-thread-card-icon"><OpenBotThreadStatus thread={thread} /></span>
        <span className="ob-thread-card-title">{thread.displayTitle}</span>
        <span className="ob-thread-card-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </li>;
}

type NewKind = "default" | "project" | "worktree";
type ThreadLookup = ReadonlyMap<string, PluginSidebarThread>;

function ConversationTreeRow({ node, depth, threadsById, modelByThreadId, activeThreadId, childOpen, onToggleChildren, onOpen, onAssign }: {
  node: SidebarConversationNode;
  depth: number;
  threadsById: ThreadLookup;
  modelByThreadId: ReadonlyMap<string, string>;
  activeThreadId: string | null;
  childOpen: (node: SidebarConversationNode) => boolean;
  onToggleChildren: (node: SidebarConversationNode, open: boolean) => void;
  onOpen: (thread: PluginSidebarThread) => void;
  onAssign?: (thread: PluginSidebarThread) => void;
}) {
  const thread = threadsById.get(node.id);
  const children = node.children;
  const expanded = childOpen(node);
  if (!thread) return null;
  const childCount = children.length;
  const noun = childCount === 1 ? "child conversation" : "child conversations";
  const hint = sidebarConversationHint(node, modelByThreadId.get(node.id) ?? null);
  const label = `${node.title}${node.projectName ? `, ${node.projectName}` : ""}${hint ? `. ${hint}` : ""}`;
  const row = <div className="ob-thread-row-shell ob-rail-shell" data-depth={depth} style={{ "--ob-thread-depth": depth } as CSSProperties}>
    {childCount ? <button type="button" className="ob-thread-disclosure ob-chat-disclosure" aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} ${childCount} ${noun} for ${node.title}`} title={`${expanded ? "Hide" : "Show"} ${childCount} ${noun}`} onClick={() => onToggleChildren(node, expanded)}>
      <ChevronDown />
    </button> : <span className="ob-thread-disclosure-slot" aria-hidden="true" />}
    <ThreadMenu thread={thread} items={onAssign ? [{ label: "Assign to bot…", run: () => onAssign(thread) }] : []}>
      <button type="button" className="ob-chat-row ob-rail-row" aria-current={activeThreadId === node.id || node.active ? "page" : undefined} aria-label={label} title={`${node.title}\n${hint || "No host"}`} onClick={() => onOpen(thread)}>
        <span className="ob-rail-icon"><RailStatusDot node={node} /></span>
        <span className="ob-thread-title">{node.title}</span>
        <span className="ob-thread-time">{sidebarTime(node.activityAt)}</span>
      </button>
    </ThreadMenu>
  </div>;
  return <li>
    {row}
    {childCount && expanded ? <ul className="ob-thread-children ob-rail-children">
      {children.map((child) => <ConversationTreeRow key={child.id} node={child} depth={depth + 1} threadsById={threadsById} modelByThreadId={modelByThreadId} activeThreadId={activeThreadId} childOpen={childOpen} onToggleChildren={onToggleChildren} onOpen={onOpen} onAssign={onAssign} />)}
    </ul> : null}
  </li>;
}

function BotItem({ item, bot, threadsById, modelByThreadId, open, selected, activeThreadId, compact, nodeOpen, onToggleNode, onToggle, onOpenBot, onOpenThread, onNew, onEdit }: {
  item: SidebarBotItem;
  bot: BotMetadata;
  threadsById: ThreadLookup;
  modelByThreadId: ReadonlyMap<string, string>;
  open: boolean;
  selected: boolean;
  activeThreadId: string | null;
  compact: boolean;
  nodeOpen: (node: SidebarConversationNode) => boolean;
  onToggleNode: (node: SidebarConversationNode, open: boolean) => void;
  onToggle: () => void;
  onOpenBot: (bot: BotMetadata) => void;
  onOpenThread: (thread: PluginSidebarThread) => void;
  onNew: (bot: BotMetadata, kind?: NewKind) => void;
  onEdit: (bot: BotMetadata, tab?: "setup" | "context" | "projects") => void;
}) {
  const portalScope = usePortalScopeProps();
  const [cardOpen, setCardOpen] = useState(false);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const hasConversations = item.conversations.length > 0;
  const flat = useMemo(() => flattenSidebarConversations(item.conversations), [item.conversations]);
  const statusText = statusLabel(item.status, item.unreadCount);
  const projectLabel = item.projectBadge.label ?? "Personal";
  const running = item.crewCounts.running;
  const needsYou = item.crewCounts.waiting + item.crewCounts.error + (item.status === "waiting" || item.status === "error" ? 1 : 0);
  const subtitle = `${projectLabel}${item.crewSummary ? ` · ${item.crewSummary}` : ""}`;
  const clearCardTimers = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);
  const closeCard = useCallback(() => { clearCardTimers(); setCardOpen(false); }, [clearCardTimers]);
  const armCard = useCallback(() => {
    clearCardTimers();
    if (open || !hasConversations) return;
    openTimer.current = window.setTimeout(() => setCardOpen(true), CARD_OPEN_DELAY);
  }, [clearCardTimers, open, hasConversations]);
  const leaveCard = useCallback(() => {
    clearCardTimers();
    closeTimer.current = window.setTimeout(() => setCardOpen(false), CARD_CLOSE_DELAY);
  }, [clearCardTimers]);
  const keepCard = useCallback(() => clearCardTimers(), [clearCardTimers]);
  useEffect(() => clearCardTimers, [clearCardTimers]);
  useEffect(() => { if (open || !hasConversations) closeCard(); }, [open, hasConversations, closeCard]);
  return <Popover.Root open={cardOpen} onOpenChange={(next) => { if (!next) closeCard(); }}>
    <Popover.Anchor asChild>
    <li className="ob-item">
      <div className="agent-row-top">
        <ContextMenu.Root>
        <ContextMenu.Trigger asChild>
        <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} aria-pressed={selected}
          aria-label={`${item.name}${item.role ? `, ${item.role}` : ""}. ${subtitle}${statusText ? `. ${statusText}` : ""}`}
          onClick={() => onOpenBot(bot)} onPointerEnter={armCard} onPointerLeave={leaveCard} onPointerDown={closeCard}>
          <span className="agent-row-avatar">
            <SidebarBotIcon botId={item.botId} avatar={item.avatar} threads={flat.map((node) => threadsById.get(node.id)).filter((thread): thread is PluginSidebarThread => Boolean(thread))} idleVariant={0} selected={false} size={compact ? 48 : 46} />
            <StatusBadge status={item.status} unread={item.unreadCount} />
          </span>
          <span className="agent-row-copy">
            <span className="agent-row-heading">
              <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{item.name}</strong></span>{item.role ? <span className="agent-role-badge" title={item.role}><span dir="auto">{item.role}</span></span> : null}</span>
              <span className="agent-row-accessories"><CrewPulse count={running} />{item.lastActivityAt ? <span className="agent-row-time">{sidebarTime(item.lastActivityAt)}</span> : null}</span>
            </span>
            <span className="agent-row-preview" dir="auto" title={item.projectBadge.tooltip}>
              <span className="ob-project-badge"><i aria-hidden="true" />{projectLabel}</span>
              <NeedsYou count={needsYou} error={item.crewCounts.error > 0 || item.status === "error"} />
            </span>
          </span>
        </button>
        </ContextMenu.Trigger>
        <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={`${item.name} actions`}>
          {([["New conversation…", () => onNew(bot)], ["New conversation in project…", () => onNew(bot, "project")], ["New conversation in worktree…", () => onNew(bot, "worktree")], ["Edit bot…", () => onEdit(bot)], ["Add / manage projects…", () => onEdit(bot, "projects")]] as const).map(([label, run]) =>
            <ContextMenu.Item key={label} className="ob-menu-item" onSelect={run}>{label}</ContextMenu.Item>)}
        </ContextMenu.Content></ContextMenu.Portal>
        </ContextMenu.Root>
        {hasConversations ? <button type="button" className="agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${item.name}’s conversations`} title={`${open ? "Hide" : "Show"} ${item.name}’s conversations`} onClick={onToggle}>
          <ChevronDown className="agent-row-toggle-icon" />
        </button> : null}
      </div>
      {hasConversations ? <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
        <div className="ob-threads-clip">
          {open ? <ul className="ob-threads-list ob-rail-list" aria-label={`${item.name}’s conversations`}>
            {item.conversations.map((node) => <ConversationTreeRow key={node.id} node={node} depth={0} threadsById={threadsById} modelByThreadId={modelByThreadId} activeThreadId={activeThreadId} childOpen={nodeOpen} onToggleChildren={onToggleNode} onOpen={onOpenThread} />)}
          </ul> : null}
        </div>
      </div> : null}
    </li>
    </Popover.Anchor>
    {hasConversations ? <Popover.Portal><Popover.Content {...portalScope} side="right" align="start" sideOffset={14} collisionPadding={8} className="ob-menu ob-threads-card" aria-label={`${item.name}’s conversations`}
      onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()} onPointerEnter={keepCard} onPointerLeave={leaveCard}>
      <button type="button" className="ob-thread-card-row ob-thread-card-new" onClick={() => { closeCard(); onNew(bot); }}>
        <span className="ob-thread-card-icon"><MessageCirclePlus /></span><span className="ob-thread-card-title">New conversation</span>
      </button>
      <ul className="ob-thread-card-list">
        {flat.map((node) => {
          const thread = threadsById.get(node.id);
          return thread ? <CardThreadRow key={node.id} thread={thread} current={activeThreadId === thread.id} onOpen={(openThread) => { closeCard(); onOpenThread(openThread); }} /> : null;
        })}
      </ul>
    </Popover.Content></Popover.Portal> : null}
  </Popover.Root>;
}

function renderChatItem(item: SidebarChatItem, keyPrefix: string, threadsById: ThreadLookup, modelByThreadId: ReadonlyMap<string, string>, activeThreadId: string | null, nodeOpen: (node: SidebarConversationNode) => boolean, onToggleNode: (node: SidebarConversationNode, open: boolean) => void, onOpen: (thread: PluginSidebarThread) => void, onAssign: (thread: PluginSidebarThread) => void) {
  return <ConversationTreeRow key={`${keyPrefix}:${item.conversation.id}`} node={item.conversation} depth={0} threadsById={threadsById} modelByThreadId={modelByThreadId} activeThreadId={activeThreadId} childOpen={nodeOpen} onToggleChildren={onToggleNode} onOpen={onOpen} onAssign={onAssign} />;
}

/** BB's Home sidebar: Yoji-dense navigation over OpenBot's persistent bot identity rows. */
export function BotsList({ activeThreadId, compact, onNavigate }: {
  activeThreadId: string | null; compact: boolean; onNavigate: () => void;
}) {
  const sidebar = experimental_useSidebarThreads();
  const navigate = useBbNavigate();
  const portalScope = usePortalScopeProps();
  const data = useBotData();
  const { bots, threadBindings, detachedThreadIds, completions, harnessLinks, loaded, error, warnings } = data;
  const { preferences, update: updatePreferences } = useSidebarViewPreferences();
  const [actionError, setActionError] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ConversationTarget | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [sectionDraft, setSectionDraft] = useState<string | null>(null);
  const [sectionPending, setSectionPending] = useState(false);
  const [assigning, setAssigning] = useState<PluginSidebarThread | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [openBots, setOpenBots] = useState<Set<string>>(() => new Set());
  const [nodeOverrides, setNodeOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const reportError = useCallback((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)), []);

  const projectInputs = useMemo(() => {
    const merged = new Map<string, { id: string; name: string; isPersonal?: boolean }>(sidebar.projects.map((project) => [project.id, project]));
    for (const project of data.projects) if (!merged.has(project.id)) merged.set(project.id, { ...project, isPersonal: project.id === data.personalProjectId });
    return [...merged.values()];
  }, [sidebar.projects, data.projects, data.personalProjectId]);
  const view = useMemo(() => buildSidebarView({
    bots,
    threads: sidebar.threads,
    bindings: threadBindings,
    detached: detachedThreadIds,
    completions,
    harnessLinks,
    activeThreadId,
    projects: projectInputs,
    hosts: data.hosts,
    projectOwners: data.projectOwners,
    personalProjectId: data.personalProjectId,
    filter: preferences.filter,
    group: preferences.group,
    sort: preferences.sort,
  }), [bots, sidebar.threads, projectInputs, threadBindings, detachedThreadIds, completions, harnessLinks, activeThreadId, data.hosts, data.projectOwners, data.personalProjectId, preferences]);
  const threadsById = useMemo(() => new Map(sidebar.threads.map((thread) => [thread.id, thread])), [sidebar.threads]);
  const modelByThreadId = useMemo(() => new Map(harnessLinks.map((link) => [link.threadId, link.model])), [harnessLinks]);
  const botItems = useMemo(() => view.groups.flatMap((group) => group.items).filter((item): item is SidebarBotItem => item.type === "bot"), [view]);
  const primaryOf = useCallback((bot: BotMetadata) => {
    const item = botItems.find((entry) => entry.botId === bot.id);
    return item?.primaryConversationId ? threadsById.get(item.primaryConversationId) : undefined;
  }, [botItems, threadsById]);
  const start = useStartConversation(data, primaryOf);
  const newConversation = (bot: BotMetadata, kind: NewKind = "default") => {
    setActionError(null);
    return start.prepare(bot).then((target) => {
      if (kind === "default" || target.kind === "bot") { if (kind !== "default") throw new Error("Link a work project to this bot first (Edit bot → Projects)."); setConversation(target); return; }
      setConversation(kind === "worktree"
        ? { ...target, kind, environment: worktreeLaunchEnvironment(target.bot.hostId) }
        : { ...target, kind, environment: projectLaunchEnvironment(target.bot.hostId) });
    }, reportError);
  };
  const editor = useBotEditor(data, { onError: reportError, onCreated: (created) => { void newConversation(created); } });

  const loading = sidebar.status === "loading" || !loaded;
  const activePathKey = view.activePath.join("\u001f");
  const revealedPaths = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !activeThreadId || !view.activePath.length) return;
    const revealKey = `${activeThreadId}:${activePathKey}`;
    if (revealedPaths.current === revealKey) return;
    revealedPaths.current = revealKey;
    setNodeOverrides((current) => {
      const next = new Map(current);
      for (const id of view.activePath) next.delete(id);
      return next;
    });
  }, [activeThreadId, loading, activePathKey, view]);
  const nodeOpen = useCallback((node: SidebarConversationNode) => nodeOverrides.get(node.id) ?? view.activePath.includes(node.id), [nodeOverrides, view]);
  const toggleNode = useCallback((node: SidebarConversationNode, open: boolean) => {
    setNodeOverrides((current) => new Map([...current, [node.id, !open]]));
  }, []);

  const toggle = (id: string) => setOpenBots((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const openThread = (thread: PluginSidebarThread) => {
    navigate.toThread(thread.id);
    onNavigate();
  };
  const openBot = (bot: BotMetadata) => {
    const primary = primaryOf(bot);
    if (primary) { navigate.toThread(primary.id); onNavigate(); return; }
    void newConversation(bot);
  };
  const openPanel = (path: string) => {
    navigate.toPluginPanel(path);
    onNavigate();
  };
  const toggleSection = (key: string) => setCollapsed((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const createSection = async () => {
    const name = sectionDraft?.trim();
    if (!name || sectionPending) return;
    setSectionPending(true);
    setActionError(null);
    try {
      await data.rpc.call("section_create", { name });
      setSectionDraft(null);
      await data.refresh();
    } catch (cause) {
      reportError(cause);
    } finally {
      setSectionPending(false);
    }
  };

  const renderBot = (item: SidebarBotItem) => {
    const bot = bots.find((entry) => entry.id === item.botId);
    return bot ? <BotItem key={item.botId} item={item} bot={bot} threadsById={threadsById} modelByThreadId={modelByThreadId}
    open={openBots.has(item.botId)} selected={view.activeBotId === item.botId}
    activeThreadId={activeThreadId} compact={compact} nodeOpen={nodeOpen} onToggleNode={toggleNode}
    onToggle={() => toggle(item.botId)} onOpenBot={openBot} onOpenThread={openThread} onNew={(bot, kind) => void newConversation(bot, kind)} onEdit={(bot, tab) => void editor.edit(bot, tab)} /> : null;
  };
  const renderChat = (item: SidebarChatItem, keyPrefix = "chat") => renderChatItem(item, keyPrefix, threadsById, modelByThreadId, activeThreadId, nodeOpen, toggleNode, openThread, setAssigning);
  const renderItem = (item: SidebarItem) => item.type === "bot" ? renderBot(item) : renderChat(item);

  const botsCollapsed = collapsed.has("bots");
  const chatsCollapsed = collapsed.has("chats");
  const defaultItems = view.group === "bots-chats" ? view.groups[0]?.items ?? [] : [];
  const defaultBots = defaultItems.filter((item): item is SidebarBotItem => item.type === "bot");
  const defaultChats = defaultItems.filter((item): item is SidebarChatItem => item.type === "chat");
  const recentChats = defaultChats.filter((item) => item.recencyBucket === "recent");
  const otherChats = defaultChats.filter((item) => item.recencyBucket === "other");
  const unsectionedBots = defaultBots.filter((item) => item.sectionId === null);
  const sectionGroups = data.sections.map((section) => ({ section, rows: defaultBots.filter((item) => item.sectionId === section.id) }));
  const grouped = view.group !== "bots-chats";

  const header = <header className="ob-sidebar-header" aria-label="Bots sidebar controls">
    <div className="ob-quicknav" aria-label="Quick navigation">
      {SIDEBAR_QUICK_LINKS.map((link) => <button key={link.id} type="button" className="ob-quicklink" onClick={() => openPanel(link.path)} title={`Open ${link.title}`}>
        {quickIcon(link.id)}<span>{link.title}</span>
      </button>)}
    </div>
    <div className="ob-view-controls" aria-label="Sidebar view controls">
      <ViewControl<SidebarFilter> label="Filter" value={preferences.filter} icon={<FilterIcon />} onChange={(filter) => updatePreferences({ filter })} options={[
        { value: "all", label: "All", count: view.counts.all },
        { value: "needs-you", label: "Needs you", count: view.counts.needsYou },
        { value: "running", label: "Running", count: view.counts.running },
      ]} />
      <ViewControl<SidebarSort> label="Sort" value={preferences.sort} icon={<SortIcon />} onChange={(sort) => updatePreferences({ sort })} options={[
        { value: "manual", label: "Manual" },
        { value: "recent", label: "Recent" },
        { value: "active-first", label: "Active first" },
      ]} />
      <ViewControl<SidebarGrouping> label="Group" value={preferences.group} icon={<GroupIcon />} onChange={(group) => updatePreferences({ group })} options={[
        { value: "bots-chats", label: "Bots" },
        { value: "project", label: "Project" },
        { value: "machine", label: "Machine" },
      ]} />
    </div>
  </header>;

  const createMenu = <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild><button type="button" className="ob-icon-button" aria-label="Create…" title="Create…"><Plus /></button></DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="end" sideOffset={4} aria-label="Create" className="ob-menu">
      <DropdownMenu.Item className="ob-menu-item" onSelect={editor.create}>Bot</DropdownMenu.Item>
      <DropdownMenu.Item className="ob-menu-item" onSelect={() => setSectionDraft("")}>Section</DropdownMenu.Item>
      <DropdownMenu.Item className="ob-menu-item" onSelect={() => setCreatingProject(true)}>Project</DropdownMenu.Item>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;

  const renderDefault = () => <>
    <div className="ob-section-head">
      <button type="button" className="ob-section-toggle" aria-expanded={!botsCollapsed} onClick={() => toggleSection("bots")}>
        <span className="ob-section-name">Bots</span><SectionCount count={defaultBots.length} collapsed={botsCollapsed} noun="bots" />
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={botsCollapsed ? "" : undefined} /></span>
      </button>
      {createMenu}
    </div>
    {sectionDraft !== null ? <div className="ob-section-create">
      <input className="ob-input" aria-label="New section name" placeholder="Section name" value={sectionDraft} maxLength={80} autoFocus disabled={sectionPending}
        onChange={(event) => setSectionDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") setSectionDraft(null); if (event.key === "Enter") void createSection(); }} />
      <button type="button" className="ob-small-button" disabled={sectionPending || !sectionDraft.trim()} onClick={() => void createSection()}>Add</button>
      <button type="button" className="ob-small-button ob-small-button-quiet" disabled={sectionPending} onClick={() => setSectionDraft(null)}>Cancel</button>
    </div> : null}
    <div className="ob-collapse" data-collapsed={botsCollapsed ? "" : undefined}><div>
      {unsectionedBots.length ? <ul>{unsectionedBots.map(renderBot)}</ul> : null}
      {sectionGroups.map(({ section, rows }) => {
        const key = `section:${section.id}`;
        const sectionCollapsed = collapsed.has(key);
        return <section key={section.id} className="ob-bot-section" aria-label={section.name}>
          <div className="ob-section-head">
            <button type="button" className="ob-section-toggle" aria-expanded={!sectionCollapsed} onClick={() => toggleSection(key)}>
              <span className="ob-section-name">{section.name}</span><SectionCount count={rows.length} collapsed={sectionCollapsed} noun="bots" />
              <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={sectionCollapsed ? "" : undefined} /></span>
            </button>
          </div>
          <div className="ob-collapse" data-collapsed={sectionCollapsed ? "" : undefined}><div>
            {rows.length ? <ul>{rows.map(renderBot)}</ul> : <p className="ob-note">No bots in this section yet.</p>}
          </div></div>
        </section>;
      })}
      {loaded && !bots.length ? <p className="ob-note">No bots yet. Use New bot above.</p> : null}
      {loaded && bots.length > 0 && !defaultBots.length ? <p className="ob-note">No bots match this filter.</p> : null}
    </div></div>
    <div className="ob-section-head">
      <button type="button" className="ob-section-toggle" aria-expanded={!chatsCollapsed} onClick={() => toggleSection("chats")}>
        <span className="ob-section-name">Chats</span><SectionCount count={defaultChats.length} collapsed={chatsCollapsed} noun="chats" />
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={chatsCollapsed ? "" : undefined} /></span>
      </button>
    </div>
    <div className="ob-collapse" data-collapsed={chatsCollapsed ? "" : undefined}><div>
      <ul>{recentChats.map((item) => renderChat(item))}</ul>
      {otherChats.length ? <section className="ob-bot-section" aria-label={`${otherChats.length} Other chats`}>
        <div className="ob-section-head"><span className="ob-section-name ob-other-label">{otherChats.length} Other</span></div>
        <ul>{otherChats.map((item) => renderChat(item, "other"))}</ul>
      </section> : null}
      {loaded && !defaultChats.length ? <p className="ob-note">No chats match this filter.</p> : null}
    </div></div>
  </>;

  const renderGroup = (group: SidebarGroupView) => {
    const key = `group:${group.key}`;
    const groupCollapsed = collapsed.has(key);
    return <section key={group.key} className="ob-bot-section" aria-label={group.label}>
      <div className="ob-section-head">
        <button type="button" className="ob-section-toggle" aria-expanded={!groupCollapsed} onClick={() => toggleSection(key)}>
          <span className="ob-section-name">{group.label}</span><SectionCount count={group.itemCount} collapsed={groupCollapsed} noun="items" />
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={groupCollapsed ? "" : undefined} /></span>
        </button>
      </div>
      <div className="ob-collapse" data-collapsed={groupCollapsed ? "" : undefined}><div>
        <ul>{group.items.map(renderItem)}</ul>
      </div></div>
    </section>;
  };

  return <TooltipProvider><div className="ob ob-list" data-compact={compact ? "" : undefined}>
    {header}
    <nav className="ob-scroll" aria-label="Bots and threads">
      <button type="button" className="ob-new-bot" onClick={editor.create}><Plus /><span>New bot</span></button>
      {loading ? <p className="ob-note">Loading…</p> : null}
      {sidebar.status === "error" || error || actionError ? <p role="alert" className="ob-note">{actionError ?? error ?? "Could not load the sidebar."}</p> : null}
      {warnings.map((warning) => <p key={warning} role="status" className="ob-note">{warning}</p>)}
      {grouped ? view.groups.map(renderGroup) : renderDefault()}
    </nav>
    {conversation ? <ConversationDialog target={conversation} onClose={() => setConversation(null)} onCreate={async (request) => {
      const threadId = await start.create(conversation, request);
      setConversation(null); navigate.toThread(threadId); onNavigate();
    }} /> : null}
    {creatingProject ? <ProjectCreateDialog hosts={data.hosts} onCreateProject={async (input) => { const project = await data.rpc.call("project_create", input); void data.refresh(); return project; }} onBrowseProjects={(input) => data.rpc.call("project_browse", input)} onClose={() => setCreatingProject(false)} onCreated={(project) => { setCreatingProject(false); navigate.toProject(project.id); onNavigate(); }} /> : null}
    {assigning ? <AssignConversationDialog bots={bots} title={assigning.displayTitle} onClose={() => setAssigning(null)} onAssign={async (botId) => {
      await data.rpc.call("conversation_assign", { botId, threadId: assigning.id });
      await data.refresh();
    }} /> : null}
    {editor.element}
  </div></TooltipProvider>;
}
