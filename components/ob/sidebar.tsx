import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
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
import { botSubtitle, buildBotView, isBusy, ownedProjectNames, sidebarTime, threadStatus, type BotViewRow, type ThreadStatus } from "../../lib/bot-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { SidebarBotIcon } from "../sidebar-bot-icon";
import { ConversationDialog, type ConversationTarget } from "../conversation-dialog";
import { AssignConversationDialog } from "../assign-conversation-dialog";
import { DeleteBotDialog } from "../delete-bot-dialog";
import { worktreeLaunchEnvironment, projectLaunchEnvironment } from "../../lib/worktree-launch";
import { ProjectCreateDialog } from "../project-create-dialog";
import { ChevronDown, MessageCirclePlus, MessageCircleQuestionMark, Plus, Split, XMark } from "./icons";
import { ThreadMenu } from "./thread-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import "../../openbot.css";

const CARD_OPEN_DELAY = 700;
const CARD_CLOSE_DELAY = 220;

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

/** Why "in project" and "in worktree" have nothing to start from. */
export function noOwnedProjectCopy(bot: Pick<BotMetadata, "name" | "linkedProjectIds">) {
  return bot.linkedProjectIds.length
    ? `${bot.name} is only a member of its projects. Make it the owner of a project (Edit bot → Projects), or start a personal conversation.`
    : `${bot.name} has no project yet. Link a work project and make it the owner (Edit bot → Projects), or start a personal conversation.`;
}

type NewKind = "default" | "project" | "worktree";
function BotItem({ row, subtitle, open, selected, activeThreadId, compact, onToggle, onOpenBot, onOpenThread, onNew, onEdit, onDelete, onComplete }: {
  row: BotViewRow; subtitle: string; open: boolean; selected: boolean; activeThreadId: string | null; compact: boolean;
  onToggle: () => void; onOpenBot: (bot: BotMetadata) => void; onOpenThread: (thread: PluginSidebarThread) => void; onNew: (bot: BotMetadata, kind?: NewKind) => void; onEdit: (bot: BotMetadata, tab?: "setup" | "context" | "projects") => void; onDelete: (bot: BotMetadata) => void;
  onComplete: (thread: PluginSidebarThread, completed: boolean) => void;
}) {
  const portalScope = usePortalScopeProps();
  const { bot } = row;
  const [showCompleted, setShowCompleted] = useState(false);
  const [childOverrides, setChildOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [cardOpen, setCardOpen] = useState(false);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const activePathKey = [...row.activePath].sort().join("\u001f");
  const revealedPath = useRef<string | null>(null);
  useEffect(() => {
    const revealKey = `${activeThreadId}:${activePathKey}`;
    if (revealedPath.current === revealKey) return;
    revealedPath.current = revealKey;
    if (!row.activePath.size) return;
    setChildOverrides((current) => { const next = new Map(current); for (const id of row.activePath) next.delete(id); return next; });
  }, [activeThreadId, activePathKey, row.activePath]);
  const childOpen = useCallback((thread: PluginSidebarThread) => childOverrides.get(thread.id) ?? row.activePath.has(thread.id), [childOverrides, row.activePath]);
  const toggleChildren = useCallback((thread: PluginSidebarThread, isOpen: boolean) => setChildOverrides((current) => new Map([...current, [thread.id, !isOpen]])), []);
  const completeItems = useCallback((thread: PluginSidebarThread) => {
    if (row.completed.has(thread.id)) return [{ label: "Reopen", run: () => onComplete(thread, false) }];
    return isBusy(thread) ? [] : [{ label: "Complete", run: () => onComplete(thread, true) }];
  }, [onComplete, row.completed]);
  const statusText = statusLabel(row.status, row.unread);
  const stateText = row.status === "waiting" && subtitle === "Waiting for input" ? "" : statusText;
  const hasSecondary = row.rowCount > 0;
  const clearCardTimers = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);
  const closeCard = useCallback(() => { clearCardTimers(); setCardOpen(false); }, [clearCardTimers]);
  const armCard = useCallback(() => {
    clearCardTimers();
    if (open || !hasSecondary) return;
    openTimer.current = window.setTimeout(() => setCardOpen(true), CARD_OPEN_DELAY);
  }, [clearCardTimers, open, hasSecondary]);
  const leaveCard = useCallback(() => {
    clearCardTimers();
    closeTimer.current = window.setTimeout(() => setCardOpen(false), CARD_CLOSE_DELAY);
  }, [clearCardTimers]);
  const keepCard = useCallback(() => clearCardTimers(), [clearCardTimers]);
  useEffect(() => clearCardTimers, [clearCardTimers]);
  useEffect(() => { if (open || !hasSecondary) closeCard(); }, [open, hasSecondary, closeCard]);

  return <Popover.Root open={cardOpen} onOpenChange={(next) => { if (!next) closeCard(); }}>
    <Popover.Anchor asChild>
    <li className="ob-item">
      <div className="agent-row-top">
        <ContextMenu.Root>
        <ContextMenu.Trigger asChild>
        <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} aria-pressed={selected}
          aria-label={`${bot.name}${bot.role ? `, ${bot.role}` : ""}${subtitle ? `. ${subtitle}` : ""}${stateText ? `. ${stateText}` : ""}`}
          onClick={() => onOpenBot(bot)} onPointerEnter={armCard} onPointerLeave={leaveCard} onPointerDown={closeCard}>
          <span className="agent-row-avatar">
            <SidebarBotIcon botId={bot.id} avatar={bot.avatar} threads={row.all} idleVariant={0} selected={false} size={compact ? 48 : 46} />
            <StatusBadge status={row.status} unread={row.unread} />
          </span>
          <span className="agent-row-copy">
            <span className="agent-row-heading">
              <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{bot.name}</strong></span>{bot.role ? <span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span> : null}</span>
              {row.lastActivityAt ? <span className="agent-row-time">{sidebarTime(row.lastActivityAt)}</span> : null}
            </span>
            <span className="agent-row-preview" dir="auto" title={subtitle || undefined}>{subtitle}</span>
          </span>
        </button>
        </ContextMenu.Trigger>
        <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={`${bot.name} actions`}>
          {([["New conversation…", () => onNew(bot)], ["New conversation in project…", () => onNew(bot, "project")], ["New conversation in worktree…", () => onNew(bot, "worktree")], ["Edit bot…", () => onEdit(bot)], ["Add / manage projects…", () => onEdit(bot, "projects")]] as const).map(([label, run]) =>
            <ContextMenu.Item key={label} className="ob-menu-item" onSelect={run}>{label}</ContextMenu.Item>)}
          <ContextMenu.Item className="ob-menu-item ob-menu-item-danger" onSelect={() => onDelete(bot)}>Delete bot…</ContextMenu.Item>
        </ContextMenu.Content></ContextMenu.Portal>
        </ContextMenu.Root>
        {hasSecondary ? <button type="button" className="agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} title={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={onToggle}>
          <ChevronDown className="agent-row-toggle-icon" />
        </button> : null}
      </div>
      {hasSecondary ? <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
        <div className="ob-threads-clip">
          {open ? <ul className="ob-threads-list" aria-label={`${bot.name}’s conversations`}>
            {row.roots.map((thread, index) => <ThreadTreeRow key={thread.id} thread={thread} childrenByParent={row.children} activeThreadId={activeThreadId} depth={0} childOpen={childOpen} onToggleChildren={toggleChildren} onOpen={onOpenThread} itemsFor={completeItems} itemClass="ob-thread-item" itemIndex={index} />)}
            {row.completedRoots.length ? <li className="ob-thread-item" style={{ "--sidebar-thread-index": row.roots.length } as CSSProperties}>
              <button type="button" className="ob-thread-row ob-thread-more" aria-expanded={showCompleted} onClick={() => setShowCompleted(!showCompleted)}>
                <span className="ob-thread-icon"><ChevronDown className="ob-thread-more-icon" /></span>
                <span className="ob-thread-title">{row.completedRoots.length} completed</span>
              </button>
            </li> : null}
            {showCompleted ? row.completedRoots.map((thread) => <ThreadTreeRow key={thread.id} thread={thread} childrenByParent={row.completedChildren} activeThreadId={activeThreadId} depth={0} childOpen={childOpen} onToggleChildren={toggleChildren} onOpen={onOpenThread} itemsFor={completeItems} itemClass="ob-thread-item ob-thread-completed" />) : null}
          </ul> : null}
        </div>
      </div> : null}
    </li>
    </Popover.Anchor>
    {hasSecondary ? <Popover.Portal><Popover.Content {...portalScope} side="right" align="start" sideOffset={14} collisionPadding={8} className="ob-menu ob-threads-card" aria-label={`${bot.name}’s conversations`}
      onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()} onPointerEnter={keepCard} onPointerLeave={leaveCard}>
      <button type="button" className="ob-thread-card-row ob-thread-card-new" onClick={() => { closeCard(); onNew(bot); }}>
        <span className="ob-thread-card-icon"><MessageCirclePlus /></span><span className="ob-thread-card-title">New conversation</span>
      </button>
      <ul className="ob-thread-card-list">
        {row.roots.map((thread) => <CardThreadRow key={thread.id} thread={thread} current={activeThreadId === thread.id} onOpen={(openThread) => { closeCard(); onOpenThread(openThread); }} />)}
      </ul>
    </Popover.Content></Popover.Portal> : null}
  </Popover.Root>;
}

type RowItem = { label: string; run: () => void };

function ThreadTreeRowContent({ thread, current, depth, expanded, childCount, onToggleChildren, onOpen, items }: {
  thread: PluginSidebarThread; current: boolean; depth: number; expanded: boolean; childCount: number;
  onToggleChildren: (thread: PluginSidebarThread, open: boolean) => void;
  onOpen: (thread: PluginSidebarThread) => void;
  items: RowItem[];
}) {
  const noun = childCount === 1 ? "child conversation" : "child conversations";
  return <div className="ob-thread-row-shell" style={{ "--ob-thread-depth": depth } as CSSProperties}>
    {childCount ? <button type="button" className="ob-thread-disclosure ob-chat-disclosure" aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} ${childCount} ${noun} for ${thread.displayTitle}`} title={`${expanded ? "Hide" : "Show"} ${childCount} ${noun}`} onClick={() => onToggleChildren(thread, expanded)}>
      <ChevronDown />
    </button> : <span className="ob-thread-disclosure-slot" aria-hidden="true" />}
    <ThreadMenu thread={thread} items={items}>
      <button type="button" className="ob-chat-row" aria-current={current ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-thread-icon"><OpenBotThreadStatus thread={thread} /></span>
        <span className="ob-thread-title">{thread.displayTitle}</span>
        <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </div>;
}

/** One conversation with its children as a tree: leading disclosure, BB's native thread menu, plus the caller's items. */
function ThreadTreeRow({ thread, childrenByParent, activeThreadId, depth, childOpen, onToggleChildren, onOpen, itemsFor, itemClass, itemIndex }: {
  thread: PluginSidebarThread;
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  activeThreadId: string | null;
  depth: number;
  childOpen: (thread: PluginSidebarThread) => boolean;
  onToggleChildren: (thread: PluginSidebarThread, open: boolean) => void;
  onOpen: (thread: PluginSidebarThread) => void;
  itemsFor: (thread: PluginSidebarThread) => RowItem[];
  itemClass?: string;
  itemIndex?: number;
}) {
  const children = childrenByParent.get(thread.id) ?? [];
  const expanded = childOpen(thread);
  return <li className={itemClass} style={itemIndex === undefined ? undefined : { "--sidebar-thread-index": itemIndex } as CSSProperties}>
    <ThreadTreeRowContent thread={thread} current={activeThreadId === thread.id} depth={depth} expanded={expanded} childCount={children.length} onToggleChildren={onToggleChildren} onOpen={onOpen} items={itemsFor(thread)} />
    {children.length && expanded ? <ul className="ob-thread-children">
      {children.map((child) => <ThreadTreeRow key={child.id} thread={child} childrenByParent={childrenByParent} activeThreadId={activeThreadId} depth={depth + 1} childOpen={childOpen} onToggleChildren={onToggleChildren} onOpen={onOpen} itemsFor={itemsFor} />)}
    </ul> : null}
  </li>;
}

/**
 * The bot list: OpenBot's sidebar adapted to BB's Home thread list. Bots keep
 * one primary row; every unassigned thread shares the same list as a chat.
 */
export function BotsList({ activeThreadId, compact, onNavigate }: {
  activeThreadId: string | null; compact: boolean; onNavigate: () => void;
}) {
  const sidebar = experimental_useSidebarThreads();
  const navigate = useBbNavigate();
  const portalScope = usePortalScopeProps();
  const data = useBotData();
  const { bots, threadBindings, detachedThreadIds, completions, harnessLinks, loaded, error, warnings } = data;
  const [actionError, setActionError] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ConversationTarget | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [sectionDraft, setSectionDraft] = useState<string | null>(null);
  const [sectionPending, setSectionPending] = useState(false);
  const sectionInput = useRef<HTMLInputElement | null>(null);
  const focusSectionInput = useRef(false);
  const [assigning, setAssigning] = useState<PluginSidebarThread | null>(null);
  const [deleting, setDeleting] = useState<BotMetadata | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [openBots, setOpenBots] = useState<Set<string>>(() => new Set());
  const [chatChildOverrides, setChatChildOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const reportError = useCallback((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)), []);

  const view = useMemo(() => buildBotView({ bots, threads: sidebar.threads, bindings: threadBindings, detached: detachedThreadIds, completions, harnessLinks, activeThreadId }),
    [bots, sidebar.threads, threadBindings, detachedThreadIds, completions, harnessLinks, activeThreadId]);
  const primaryOf = useCallback((bot: BotMetadata) => view.rows.find((row) => row.bot.id === bot.id)?.primary ?? undefined, [view]);
  const start = useStartConversation(data, primaryOf);
  const newConversation = async (bot: BotMetadata, kind: NewKind = "default") => {
    setActionError(null);
    try {
      const target = await start.prepare(bot);
      if (kind === "default") { setConversation(target); return; }
      // A bot with no owned project has only its personal home: nothing to branch from.
      if (target.kind === "bot") throw new Error(noOwnedProjectCopy(target.bot));
      setConversation(kind === "worktree"
        ? { ...target, kind, environment: worktreeLaunchEnvironment(target.bot.hostId) }
        : { ...target, kind, environment: projectLaunchEnvironment(target.bot.hostId) });
    } catch (cause) { reportError(cause); }
  };
  const editor = useBotEditor(data, { onError: reportError, onCreated: (created) => { void newConversation(created); } });

  const activeOwner = activeThreadId ? view.owners.get(activeThreadId) ?? null : null;
  const loading = sidebar.status === "loading" || !loaded;
  const chatActivePathKey = [...view.chatActivePath].sort().join("\u001f");
  const revealedChatPaths = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !activeThreadId) return;
    const revealKey = `${activeThreadId}:${chatActivePathKey}`;
    if (revealedChatPaths.current === revealKey) return;
    revealedChatPaths.current = revealKey;
    if (!view.chatActivePath.size) return;
    setChatChildOverrides((current) => {
      const next = new Map(current);
      for (const id of view.chatActivePath) next.delete(id);
      return next;
    });
  }, [activeThreadId, loading, chatActivePathKey, view]);
  const chatChildOpen = useCallback((thread: PluginSidebarThread) => chatChildOverrides.get(thread.id) ?? view.chatActivePath.has(thread.id), [chatChildOverrides, view]);
  const toggleChatChildren = useCallback((thread: PluginSidebarThread, open: boolean) => {
    setChatChildOverrides((current) => new Map([...current, [thread.id, !open]]));
  }, []);

  const chatItems = useCallback((thread: PluginSidebarThread) => [{ label: "Assign to bot…", run: () => setAssigning(thread) }], []);
  const completeConversation = (thread: PluginSidebarThread, completed: boolean) => {
    setActionError(null);
    data.rpc.call("conversation_complete", { threadId: thread.id, completed }).then(() => data.refresh(), reportError);
  };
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
  const unsectionedRows = view.rows.filter((row) => row.bot.sectionId === null);
  const sectionGroups = data.sections.map((section) => ({ section, rows: view.rows.filter((row) => row.bot.sectionId === section.id) }));
  const renderBotRow = (row: BotViewRow) => {
    const subtitle = botSubtitle(row, ownedProjectNames(row.bot, data.projects, data.projectOwners));
    return <BotItem key={row.bot.id} row={row} subtitle={subtitle} compact={compact}
      open={openBots.has(row.bot.id)} selected={activeOwner === row.bot.id}
      activeThreadId={activeThreadId} onToggle={() => toggle(row.bot.id)} onOpenBot={openBot}
      onOpenThread={openThread} onNew={(bot, kind) => void newConversation(bot, kind)} onEdit={(bot, tab) => void editor.edit(bot, tab)} onDelete={setDeleting} onComplete={completeConversation} />;
  };

  const botsCollapsed = collapsed.has("bots");
  const chatsCollapsed = collapsed.has("chats");
  return <TooltipProvider><div className="ob ob-list" data-compact={compact ? "" : undefined}>
    <nav className="ob-scroll" aria-label="Bots and threads">
      <button type="button" className="ob-new-bot" onClick={editor.create}><Plus /><span>New bot</span></button>
      {loading ? <p className="ob-note">Loading…</p> : null}
      {sidebar.status === "error" || error || actionError ? <p role="alert" className="ob-note">{actionError ?? error ?? "Could not load the sidebar."}</p> : null}
      {warnings.map((warning) => <p key={warning} role="status" className="ob-note">{warning}</p>)}
      <div className="ob-section-head">
        <button type="button" className="ob-section-toggle" aria-expanded={!botsCollapsed} onClick={() => toggleSection("bots")}>
          <span className="ob-section-name">Bots</span><SectionCount count={bots.length} collapsed={botsCollapsed} noun="bots" />
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={botsCollapsed ? "" : undefined} /></span>
        </button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild><button type="button" className="ob-icon-button" aria-label="Create…" title="Create…"><Plus /></button></DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="end" sideOffset={4} aria-label="Create" className="ob-menu"
            onCloseAutoFocus={(event) => { if (!focusSectionInput.current) return; focusSectionInput.current = false; event.preventDefault(); sectionInput.current?.focus(); }}>
            <DropdownMenu.Item className="ob-menu-item" onSelect={editor.create}>Bot</DropdownMenu.Item>
            <DropdownMenu.Item className="ob-menu-item" onSelect={() => { focusSectionInput.current = true; setSectionDraft(""); }}>Section</DropdownMenu.Item>
            <DropdownMenu.Item className="ob-menu-item" onSelect={() => setCreatingProject(true)}>Project</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {sectionDraft !== null ? <div className="ob-section-create">
        <input ref={sectionInput} className="ob-input" aria-label="New section name" placeholder="Section name" value={sectionDraft} maxLength={80} autoFocus disabled={sectionPending}
          onChange={(event) => setSectionDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") setSectionDraft(null); if (event.key === "Enter") void createSection(); }} />
        <button type="button" className="ob-small-button" disabled={sectionPending || !sectionDraft.trim()} onClick={() => void createSection()}>Add</button>
        <button type="button" className="ob-small-button ob-small-button-quiet" disabled={sectionPending} onClick={() => setSectionDraft(null)}>Cancel</button>
      </div> : null}
      <div className="ob-collapse" data-collapsed={botsCollapsed ? "" : undefined}><div>
        {unsectionedRows.length ? <ul>{unsectionedRows.map(renderBotRow)}</ul> : null}
        {sectionGroups.map(({ section, rows: sectionRows }) => {
          const key = `section:${section.id}`;
          const sectionCollapsed = collapsed.has(key);
          return <section key={section.id} className="ob-bot-section" aria-label={section.name}>
            <div className="ob-section-head">
              <button type="button" className="ob-section-toggle" aria-expanded={!sectionCollapsed} onClick={() => toggleSection(key)}>
                <span className="ob-section-name">{section.name}</span><SectionCount count={sectionRows.length} collapsed={sectionCollapsed} noun="bots" />
                <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={sectionCollapsed ? "" : undefined} /></span>
              </button>
            </div>
            <div className="ob-collapse" data-collapsed={sectionCollapsed ? "" : undefined}><div>
              {sectionRows.length ? <ul>{sectionRows.map(renderBotRow)}</ul> : <p className="ob-note">No bots in this section yet.</p>}
            </div></div>
          </section>;
        })}
        {loaded && !bots.length ? <p className="ob-note">No bots yet. Use New bot above.</p> : null}
      </div></div>
      <div className="ob-section-head">
        <button type="button" className="ob-section-toggle" aria-expanded={!chatsCollapsed} onClick={() => toggleSection("chats")}>
          <span className="ob-section-name">Chats</span><SectionCount count={view.chats.length} collapsed={chatsCollapsed} noun="chats" />
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={chatsCollapsed ? "" : undefined} /></span>
        </button>
      </div>
      <div className="ob-collapse" data-collapsed={chatsCollapsed ? "" : undefined}><div>
        <ul>
          {view.chats.map((thread) => <ThreadTreeRow key={thread.id} thread={thread} childrenByParent={view.chatChildrenByParent} activeThreadId={activeThreadId} depth={0} childOpen={chatChildOpen} onToggleChildren={toggleChatChildren} onOpen={openThread} itemsFor={chatItems} />)}
        </ul>
      </div></div>
    </nav>
    {conversation ? <ConversationDialog target={conversation} onClose={() => setConversation(null)} onCreate={async (request) => {
      const threadId = await start.create(conversation, request);
      setConversation(null); navigate.toThread(threadId); onNavigate();
    }} /> : null}
    {creatingProject ? <ProjectCreateDialog hosts={data.hosts} onCreateProject={async (input) => { const project = await data.rpc.call("project_create", input); void data.refresh(); return project; }} onBrowseProjects={(input) => data.rpc.call("project_browse", input)} onClose={() => setCreatingProject(false)} onCreated={(project) => { setCreatingProject(false); navigate.toProject(project.id); onNavigate(); }} /> : null}
    {assigning ? <AssignConversationDialog bots={bots} title={assigning.displayTitle} onClose={() => setAssigning(null)} onAssign={async (botId) => {
      if (view.owners.has(assigning.id)) throw new Error("This conversation has already been assigned. Refresh and try again.");
      await data.rpc.call("conversation_assign", { botId, threadId: assigning.id });
      await data.refresh();
    }} /> : null}
    {deleting ? <DeleteBotDialog bot={deleting} onClose={() => setDeleting(null)} onDelete={async (botId) => {
      await data.rpc.call("bot_delete", { botId });
      await data.refresh();
    }} /> : null}
    {editor.element}
  </div></TooltipProvider>;
}
