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
import { buildBotView, sidebarTime, threadStatus, type BotViewRow, type ThreadStatus } from "../../lib/bot-view";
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

const EARLIER_LIMIT = 3;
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

function needsLook(thread: PluginSidebarThread) { return threadStatus(thread) !== "idle"; }

/** OpenBot shows what needs a look, then the three latest others, with the open one always visible. */
export function shownThreads(threads: readonly PluginSidebarThread[], openId: string | null, showAll: boolean) {
  const active = threads.filter(needsLook);
  const earlier = threads.filter((thread) => !needsLook(thread));
  let shownEarlier = showAll ? earlier : earlier.slice(0, EARLIER_LIMIT);
  const open = earlier.find((thread) => thread.id === openId);
  if (open && !shownEarlier.includes(open)) shownEarlier = [...shownEarlier.slice(0, Math.max(0, EARLIER_LIMIT - 1)), open];
  const shown = [...active, ...shownEarlier];
  return { shown, hidden: earlier.length - shownEarlier.length, canCollapse: earlier.length > EARLIER_LIMIT };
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

function ThreadRow({ thread, current, depth, expanded, hasChildren, onToggleChildren, onOpen }: {
  thread: PluginSidebarThread; current: boolean; depth: number; expanded: boolean; hasChildren: boolean;
  onToggleChildren: (thread: PluginSidebarThread, open: boolean) => void; onOpen: (thread: PluginSidebarThread) => void;
}) {
  return <div className="ob-thread-row-shell" style={{ "--ob-thread-depth": depth } as CSSProperties}>
    {hasChildren ? <button type="button" className="ob-thread-disclosure" aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} replies to ${thread.displayTitle}`} title={`${expanded ? "Hide" : "Show"} replies`} onClick={() => onToggleChildren(thread, expanded)}>
      <ChevronDown />
    </button> : <span className="ob-thread-disclosure-slot" aria-hidden="true" />}
    <ThreadMenu thread={thread}>
      <button type="button" className="ob-thread-row" aria-current={current ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-thread-icon"><OpenBotThreadStatus thread={thread} /></span>
        <span className="ob-thread-title">{thread.displayTitle}</span>
        <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </div>;
}

function ThreadTreeRow({ thread, row, activeThreadId, depth, index, childOpen, onToggleChildren, onOpen }: {
  thread: PluginSidebarThread; row: BotViewRow; activeThreadId: string | null; depth: number; index: number;
  childOpen: (row: BotViewRow, thread: PluginSidebarThread) => boolean;
  onToggleChildren: (thread: PluginSidebarThread, open: boolean) => void;
  onOpen: (thread: PluginSidebarThread) => void;
}) {
  const children = row.childrenByParent.get(thread.id) ?? [];
  const expanded = childOpen(row, thread);
  return <li className="ob-thread-item" style={{ "--sidebar-thread-index": index } as CSSProperties}>
    <ThreadRow thread={thread} current={activeThreadId === thread.id} depth={depth} expanded={expanded} hasChildren={children.length > 0} onToggleChildren={onToggleChildren} onOpen={onOpen} />
    {children.length > 0 && expanded ? <ul className="ob-thread-children">
      {children.map((child, childIndex) => <ThreadTreeRow key={child.id} thread={child} row={row} activeThreadId={activeThreadId} depth={depth + 1} index={childIndex} childOpen={childOpen} onToggleChildren={onToggleChildren} onOpen={onOpen} />)}
    </ul> : null}
  </li>;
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
function BotItem({ row, open, selected, activeThreadId, compact, childOpen, onToggleChildren, onToggle, onOpenBot, onOpenThread, onNew, onEdit }: {
  row: BotViewRow; open: boolean; selected: boolean; activeThreadId: string | null; compact: boolean;
  childOpen: (row: BotViewRow, thread: PluginSidebarThread) => boolean;
  onToggleChildren: (thread: PluginSidebarThread, open: boolean) => void;
  onToggle: () => void; onOpenBot: (bot: BotMetadata) => void; onOpenThread: (thread: PluginSidebarThread) => void; onNew: (bot: BotMetadata, kind?: NewKind) => void; onEdit: (bot: BotMetadata, tab?: "setup" | "context" | "projects") => void;
}) {
  const portalScope = usePortalScopeProps();
  const { bot } = row;
  const [all, setAll] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const { shown, hidden, canCollapse } = shownThreads(row.threads, activeThreadId, all);
  const latest = row.threads[0];
  const preview = latest ? latest.displayTitle : "No conversations yet";
  const stateText = statusLabel(row.status, row.unread);
  const clearCardTimers = useCallback(() => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);
  const closeCard = useCallback(() => { clearCardTimers(); setCardOpen(false); }, [clearCardTimers]);
  const armCard = useCallback(() => {
    clearCardTimers();
    if (open || !row.threads.length) return;
    openTimer.current = window.setTimeout(() => setCardOpen(true), CARD_OPEN_DELAY);
  }, [clearCardTimers, open, row.threads.length]);
  const leaveCard = useCallback(() => {
    clearCardTimers();
    closeTimer.current = window.setTimeout(() => setCardOpen(false), CARD_CLOSE_DELAY);
  }, [clearCardTimers]);
  const keepCard = useCallback(() => clearCardTimers(), [clearCardTimers]);
  useEffect(() => clearCardTimers, [clearCardTimers]);
  useEffect(() => { if (open) closeCard(); }, [open, closeCard]);

  return <Popover.Root open={cardOpen} onOpenChange={(next) => { if (!next) closeCard(); }}>
    <Popover.Anchor asChild>
    <li className="ob-item">
    <ContextMenu.Root>
    <ContextMenu.Trigger asChild>
    <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} aria-pressed={selected}
        aria-label={`${bot.name}${bot.role ? `, ${bot.role}` : ""}. ${preview}${stateText ? `. ${stateText}` : ""}`}
        onClick={() => onOpenBot(bot)} onPointerEnter={armCard} onPointerLeave={leaveCard} onPointerDown={closeCard}>
        <span className="agent-row-avatar">
          <SidebarBotIcon botId={bot.id} avatar={bot.avatar} threads={row.threads} idleVariant={0} selected={false} size={compact ? 48 : 46} />
          <StatusBadge status={row.status} unread={row.unread} />
        </span>
        <span className="agent-row-copy">
          <span className="agent-row-heading">
            <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{bot.name}</strong></span>{bot.role ? <span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span> : null}</span>
            {row.lastActivityAt ? <span className="agent-row-time">{sidebarTime(row.lastActivityAt)}</span> : null}
          </span>
          <span className="agent-row-preview" dir="auto">{preview}</span>
        </span>
    </button>
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={`${bot.name} actions`}>
      {([["New conversation…", () => onNew(bot)], ["New conversation in project…", () => onNew(bot, "project")], ["New conversation in worktree…", () => onNew(bot, "worktree")], ["Edit bot…", () => onEdit(bot)], ["Add / manage projects…", () => onEdit(bot, "projects")]] as const).map(([label, run]) =>
        <ContextMenu.Item key={label} className="ob-menu-item" onSelect={run}>{label}</ContextMenu.Item>)}
    </ContextMenu.Content></ContextMenu.Portal>
    </ContextMenu.Root>
      <button type="button" className="agent-row-new agent-row-new-thread" aria-label={`New conversation with ${bot.name}`} title={`New conversation with ${bot.name}`} onClick={() => onNew(bot)}><Plus /></button>
      <button type="button" className="agent-row-new agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} title={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={onToggle}>
        <ChevronDown className="agent-row-toggle-icon" />
      </button>
    <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
      <div className="ob-threads-clip">
        <ul className="ob-threads-list" aria-label={`${bot.name}’s conversations`}>
          {shown.map((thread, index) => <ThreadTreeRow key={thread.id} thread={thread} row={row} activeThreadId={activeThreadId} depth={0} index={index} childOpen={childOpen} onToggleChildren={onToggleChildren} onOpen={onOpenThread} />)}
          {canCollapse ? <li className="ob-thread-item" style={{ "--sidebar-thread-index": shown.length } as CSSProperties}>
            <button type="button" className="ob-thread-row ob-thread-more" aria-expanded={all} onClick={() => setAll(!all)}>
              <span className="ob-thread-icon"><ChevronDown className="ob-thread-more-icon" /></span>
              <span className="ob-thread-title">{all ? "Show less" : `${hidden} more`}</span>
            </button>
          </li> : null}
          <li className="ob-thread-item ob-thread-new" style={{ "--sidebar-thread-index": shown.length + (canCollapse ? 1 : 0) } as CSSProperties}>
            <button type="button" className="ob-thread-row ob-thread-more" onClick={() => onNew(bot)}>
              <span className="ob-thread-icon"><Plus /></span><span className="ob-thread-title">New conversation</span>
            </button>
          </li>
          {!shown.length ? <li className="ob-empty">No conversations yet.</li> : null}
        </ul>
      </div>
    </div>
    </li>
    </Popover.Anchor>
    {row.threads.length ? <Popover.Portal><Popover.Content {...portalScope} side="right" align="start" sideOffset={14} collisionPadding={8} className="ob-menu ob-threads-card" aria-label={`${bot.name}’s conversations`}
      onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()} onPointerEnter={keepCard} onPointerLeave={leaveCard}>
      <button type="button" className="ob-thread-card-row ob-thread-card-new" onClick={() => { closeCard(); onNew(bot); }}>
        <span className="ob-thread-card-icon"><MessageCirclePlus /></span><span className="ob-thread-card-title">New conversation</span>
      </button>
      <ul className="ob-thread-card-list">
        {row.threads.map((thread) => <CardThreadRow key={thread.id} thread={thread} current={activeThreadId === thread.id} onOpen={(openThread) => { closeCard(); onOpenThread(openThread); }} />)}
      </ul>
    </Popover.Content></Popover.Portal> : null}
  </Popover.Root>;
}

/**
 * The bot list: OpenBot's sidebar adapted to BB's Home thread list. Bots with
 * their conversations inline and every other thread share one list; every row
 * opens BB's normal thread view.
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
  const [assigning, setAssigning] = useState<PluginSidebarThread | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [openBots, setOpenBots] = useState<Set<string>>(() => new Set());
  const [childOverrides, setChildOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const reportError = useCallback((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)), []);

  const view = useMemo(() => buildBotView({ bots, threads: sidebar.threads, bindings: threadBindings, detached: detachedThreadIds, completions, harnessLinks, activeThreadId }),
    [bots, sidebar.threads, threadBindings, detachedThreadIds, completions, harnessLinks, activeThreadId]);
  const firstOf = useCallback((bot: BotMetadata) => view.rows.find((row) => row.bot.id === bot.id)?.threads[0], [view]);
  const start = useStartConversation(data, firstOf);
  const editor = useBotEditor(data, { onError: reportError, onCreated: (bot) => setOpenBots((current) => new Set([...current, bot.id])) });

  // A conversation in view, or a bot starting work, unfolds its bot once. After that the user decides.
  const activeOwner = activeThreadId ? view.owners.get(activeThreadId) ?? null : null;
  useEffect(() => { if (activeOwner) setOpenBots((current) => current.has(activeOwner) ? current : new Set([...current, activeOwner])); }, [activeOwner, activeThreadId]);
  const liveKey = view.rows.filter((row) => row.status === "working" || row.status === "waiting").map((row) => row.bot.id).join(" ");
  const seenWorking = useRef(new Set<string>());
  useEffect(() => {
    const now = new Set(liveKey ? liveKey.split(" ") : []);
    const started = [...now].filter((id) => !seenWorking.current.has(id));
    seenWorking.current = now;
    if (started.length) setOpenBots((current) => new Set([...current, ...started]));
  }, [liveKey]);

  const toggle = (id: string) => setOpenBots((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const openThread = (thread: PluginSidebarThread) => {
    navigate.toThread(thread.id);
    onNavigate();
  };
  const openBot = (bot: BotMetadata) => {
    const first = firstOf(bot);
    if (first) { navigate.toThread(first.id); onNavigate(); return; }
    toggle(bot.id);
  };
  const newConversation = (bot: BotMetadata, kind: NewKind = "default") => {
    setActionError(null);
    start.prepare(bot).then((target) => {
      // A bot with no work project has only its personal home: nothing to branch from.
      if (kind === "default" || target.kind === "bot") { if (kind !== "default") throw new Error("Link a work project to this bot first (Edit bot → Projects)."); setConversation(target); return; }
      setConversation(kind === "worktree"
        ? { ...target, kind, environment: worktreeLaunchEnvironment(target.bot.hostId) }
        : { ...target, kind, environment: projectLaunchEnvironment(target.bot.hostId) });
    }, reportError);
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
  const renderBotRow = (row: BotViewRow) => <BotItem key={row.bot.id} row={row} compact={compact}
    open={openBots.has(row.bot.id)} selected={activeOwner === row.bot.id}
    activeThreadId={activeThreadId} childOpen={childOpen} onToggleChildren={toggleChildren} onToggle={() => toggle(row.bot.id)} onOpenBot={openBot}
    onOpenThread={openThread} onNew={newConversation} onEdit={(bot, tab) => void editor.edit(bot, tab)} />;

  const loading = sidebar.status === "loading" || !loaded;
  const revealedChildPaths = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !activeThreadId || revealedChildPaths.current === activeThreadId) return;
    revealedChildPaths.current = activeThreadId;
    const activePath = new Set(view.rows.flatMap((row) => [...row.activePath]));
    if (!activePath.size) return;
    setChildOverrides((current) => {
      const next = new Map(current);
      for (const id of activePath) next.delete(id);
      return next;
    });
  }, [activeThreadId, loading, view]);
  const childOpen = useCallback((row: BotViewRow, thread: PluginSidebarThread) => childOverrides.get(thread.id) ?? row.activePath.has(thread.id), [childOverrides]);
  const toggleChildren = useCallback((thread: PluginSidebarThread, open: boolean) => {
    setChildOverrides((current) => new Map([...current, [thread.id, !open]]));
  }, []);
  const botsCollapsed = collapsed.has("bots");
  const chatsCollapsed = collapsed.has("chats");
  return <TooltipProvider><div className="ob ob-list" data-compact={compact ? "" : undefined}>
    <nav className="ob-scroll" aria-label="Bots and threads">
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
          <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="end" sideOffset={4} aria-label="Create" className="ob-menu">
            <DropdownMenu.Item className="ob-menu-item" onSelect={editor.create}>Bot</DropdownMenu.Item>
            <DropdownMenu.Item className="ob-menu-item" onSelect={() => setSectionDraft("")}>Section</DropdownMenu.Item>
            <DropdownMenu.Item className="ob-menu-item" onSelect={() => setCreatingProject(true)}>Project</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {sectionDraft !== null ? <div className="ob-section-create">
        <input className="ob-input" aria-label="New section name" placeholder="Section name" value={sectionDraft} maxLength={80} autoFocus disabled={sectionPending}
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
        {loaded && !bots.length ? <p className="ob-note">No bots yet. Create one with the + above.</p> : null}
      </div></div>
      <div className="ob-section-head">
        <button type="button" className="ob-section-toggle" aria-expanded={!chatsCollapsed} onClick={() => toggleSection("chats")}>
          <span className="ob-section-name">Chats</span><SectionCount count={view.chats.length} collapsed={chatsCollapsed} noun="chats" />
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={chatsCollapsed ? "" : undefined} /></span>
        </button>
      </div>
      <div className="ob-collapse" data-collapsed={chatsCollapsed ? "" : undefined}><div>
        <ul>
          {view.chats.map((thread) => <li key={thread.id}>
            <ThreadMenu thread={thread} items={[{ label: "Assign to bot…", run: () => setAssigning(thread) }]}>
              <button type="button" className="ob-chat-row" aria-current={activeThreadId === thread.id ? "page" : undefined} onClick={() => openThread(thread)}>
                <span className="ob-thread-icon"><OpenBotThreadStatus thread={thread} /></span>
                <span className="ob-thread-title">{thread.displayTitle}</span>
                <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
              </button>
            </ThreadMenu>
          </li>)}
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
    {editor.element}
  </div></TooltipProvider>;
}
