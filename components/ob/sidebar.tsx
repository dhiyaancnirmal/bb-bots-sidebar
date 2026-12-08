import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as Popover from "@radix-ui/react-popover";
import {
  experimental_copyToClipboard,
  experimental_showErrorToast,
  experimental_useSidebarThreads,
  useBbNavigate,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, PauseState } from "../../contract";
import { useBotData } from "../../hooks/use-bot-data";
import { useBotEditor } from "../../hooks/use-bot-editor";
import { useStartConversation } from "../../hooks/use-start-conversation";
import { useLastMessages } from "../../hooks/use-last-messages";
import { botSubtitle, countsLabel, hasCounts, isBusy, ownedProjectNames, scopedBotSubtitle, sidebarTime, type BotViewRow, type ThreadStatus } from "../../lib/bot-view";
import { isWorking } from "../../lib/conversations";
import { buildGroupedView, orderGroupedView, type GroupItem, type OrderSnapshot, type ViewGroup } from "../../lib/bot-view-groups";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { SidebarBotIcon } from "../sidebar-bot-icon";
import { allPaused, botPauseActions, everyBotAction, pauseReason, sectionPauseAction, sectionPaused, type PauseAction } from "../../lib/pause-view";
import { ConversationDialog, type ConversationTarget } from "../conversation-dialog";
import { AssignConversationDialog } from "../assign-conversation-dialog";
import { DeleteBotDialog } from "../delete-bot-dialog";
import { ProjectCreateDialog } from "../project-create-dialog";
import { ChevronDown, Plus } from "./icons";
import { ThreadMenu } from "./thread-menu";
import { OpenBotThreadStatus, StatusBadge, statusLabel } from "./thread-status";
import { FlatThreadRow, type RowItem } from "./flat-row";
import { CountMarkers, NeedsBotRow, stripTarget } from "./count-markers";
import { BotContextMenu, BotOverflowMenu, botMenuItems, type BotMenuContext, type BotMenuItem } from "./bot-menu";
import { BotMemoryDialog } from "../bot-memory-panel";
import { ViewRow, ViewRowButton } from "./view-menu";
import { ArchivedSection } from "./archived-section";
import { ChatDialog, type ChatTarget } from "../chat-dialog";
import { useViewPrefs } from "../../hooks/use-view-prefs";
import { useWindowFocused } from "../../hooks/use-window-focused";
import { useHiddenGroups } from "../../hooks/use-hidden-groups";
import { useFlip } from "../../hooks/use-flip";
import { TooltipProvider } from "@/components/ui/tooltip";
import "../../openbot.css";

const CARD_OPEN_DELAY = 700;
const CARD_CLOSE_DELAY = 220;

const EMPTY_CHILDREN: ReadonlyMap<string, readonly PluginSidebarThread[]> = new Map();

/** "2 background threads". Which ones run shows on their rows and on the bot's subtitle. */
function backgroundLabel(threads: readonly PluginSidebarThread[]) {
  return `${threads.length} ${threads.length === 1 ? "background thread" : "background threads"}`;
}

function SectionCount({ count, collapsed, noun }: { count: number; collapsed: boolean; noun: string }) {
  if (!collapsed) return null;
  return <><span className="ob-section-count" aria-hidden="true">({count})</span><span className="ob-sr-only">{count} {noun}</span></>;
}

function CardThreadRow({ thread, current, onOpen, items }: { thread: PluginSidebarThread; current: boolean; onOpen: (thread: PluginSidebarThread) => void; items?: RowItem[] }) {
  return <li>
    <ThreadMenu thread={thread} items={items}>
      <button type="button" className="ob-thread-card-row" aria-current={current ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-thread-card-icon"><OpenBotThreadStatus thread={thread} /></span>
        <span className="ob-thread-card-title" dir="auto" title={thread.displayTitle}>{thread.displayTitle}</span>
        <span className="ob-thread-card-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </li>;
}

/** Pause items for a context menu: one group per call, disabled entries explain a hold set elsewhere. */
function PauseMenuItems({ actions, onPause }: { actions: readonly PauseAction[]; onPause: (action: PauseAction) => void }) {
  return <>{actions.map((action) => <ContextMenu.Item key={action.key} className="ob-menu-item" disabled={action.disabled} onSelect={() => onPause(action)}>{action.label}</ContextMenu.Item>)}</>;
}

/** Focuses a bot's row once it shows in the Pinned strip (or, unpinned, back in its section). */
function focusMovedRow(botId: string, pinned: boolean, frames = 20) {
  const id = botId.replace(/["\\]/g, "");
  const row = Array.from(document.querySelectorAll<HTMLElement>(`.agent-row[data-bot-id="${id}"]`)).find((element) => Boolean(element.closest(".ob-pinned-bots")) === pinned);
  if (row) { row.focus(); return; }
  if (frames > 0) window.requestAnimationFrame(() => focusMovedRow(botId, pinned, frames - 1));
}

function BotItem({ row, subtitle, showCompleted, open, selected, activeThreadId, compact, flipKey, visibleSubagents, pause, menu, onToggle, onOpenBot, onOpenThread, onComplete, onSubagentVisibility, onMenuOpenChange }: {
  row: BotViewRow; subtitle: string; showCompleted: boolean; open: boolean; selected: boolean; activeThreadId: string | null; compact: boolean; flipKey: string;
  visibleSubagents: ReadonlySet<string>;
  pause: PauseState;
  /** The row's menu (bot-menu.tsx), shared by right-click and the "…" button. */
  menu: BotMenuItem[][];
  onToggle: () => void; onOpenBot: (bot: BotMetadata) => void; onOpenThread: (thread: PluginSidebarThread) => void;
  onComplete: (thread: PluginSidebarThread, completed: boolean) => void;
  onSubagentVisibility: (thread: PluginSidebarThread, visible: boolean) => void;
  onMenuOpenChange: (open: boolean) => void;
}) {
  const portalScope = usePortalScopeProps();
  const { bot } = row;
  const counted = hasCounts(row.counts);
  const hiddenBackground = row.background.filter((thread) => !visibleSubagents.has(thread.id));
  const viewingBackground = hiddenBackground.some((thread) => thread.id === activeThreadId);
  const [backgroundOverride, setBackgroundOverride] = useState<boolean | null>(null);
  const showBackground = backgroundOverride ?? viewingBackground;
  const subagentItems = useCallback((thread: PluginSidebarThread): RowItem[] => visibleSubagents.has(thread.id)
    ? [{ label: "Hide from sidebar", run: () => onSubagentVisibility(thread, false) }]
    : [{ label: "Show in sidebar", run: () => onSubagentVisibility(thread, true) }], [visibleSubagents, onSubagentVisibility]);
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
  const completeItems = useCallback((thread: PluginSidebarThread): RowItem[] => {
    // A shown subagent is a plain thread, not the bot's conversation: it cannot be completed, only hidden again.
    if (row.subagentIds.has(thread.id)) return subagentItems(thread);
    if (row.completed.has(thread.id)) return [{ label: "Reopen", run: () => onComplete(thread, false) }];
    return isBusy(thread) ? [] : [{ label: "Complete", run: () => onComplete(thread, true) }];
  }, [onComplete, row.completed, row.subagentIds, subagentItems]);
  const statusText = statusLabel(row.status, row.unread);
  const stateText = row.status === "waiting" && subtitle === "Waiting for input" ? "" : statusText;
  const paused = pauseReason(pause, bot.id, bot.sectionId) !== null;
  // The bot row is its one conversation; the list below holds what runs under it, then the bot's
  // other threads (an owned-project default or a BB handoff, which are never segments).
  // View → Show → Completed also lists the completed ones.
  const childrenByParent = showCompleted ? row.completedChildren : row.children;
  // completedRoots also holds the top-most completed children; those stay under their parent.
  const nested = new Set([...childrenByParent.values()].flatMap((list) => list.map((thread) => thread.id)));
  const otherRoots = [...row.roots, ...(showCompleted ? row.completedRoots : [])].filter((thread) => thread.id !== row.primary?.id && !nested.has(thread.id));
  const ownChildren = [...(row.primary ? childrenByParent.get(row.primary.id) ?? [] : []), ...otherRoots];
  const hasSecondary = ownChildren.length + hiddenBackground.length > 0;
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
      <div className="agent-row-top" data-flip-key={flipKey}>
        <BotContextMenu groups={menu} label={`${bot.name} actions`}>
        <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} data-bot-id={bot.id} aria-pressed={selected}
          aria-label={`${bot.name}${bot.role ? `, ${bot.role}` : ""}${subtitle ? `. ${subtitle}` : ""}${stateText ? `${/[.!?…]$/.test(subtitle) ? "" : "."} ${stateText}` : ""}${counted ? `. ${countsLabel(row.counts)}` : ""}${paused ? ". Paused" : ""}`}
          onClick={() => onOpenBot(bot)} onPointerEnter={armCard} onPointerLeave={leaveCard} onPointerDown={closeCard}>
          <span className="agent-row-avatar">
            <SidebarBotIcon botId={bot.id} avatar={bot.avatar} threads={row.background.length ? [...row.all, ...row.background] : row.all} idleVariant={0} selected={false} size={compact ? 48 : 46} paused={paused} />
            <StatusBadge status={row.status} unread={row.unread} thread={row.status === "working" ? (row.all.find(isWorking) ?? row.background.find(isWorking) ?? row.primary ?? undefined) : undefined} />
          </span>
          <span className="agent-row-copy">
            <span className="agent-row-heading">
              <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto" title={bot.name}>{bot.name}</strong></span>{bot.role ? <span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span> : null}</span>
              {paused ? <span className="agent-row-paused" aria-hidden="true">Paused</span> : counted ? <CountMarkers counts={row.counts} /> : row.lastActivityAt ? <span className="agent-row-time">{sidebarTime(row.lastActivityAt)}</span> : null}
            </span>
            <span className="agent-row-preview" dir="auto" title={subtitle || undefined}>{subtitle}</span>
          </span>
        </button>
        </BotContextMenu>
        <BotOverflowMenu groups={menu} label={`More actions for ${bot.name}`} onOpenChange={onMenuOpenChange} />
        {hasSecondary ? <button type="button" className="agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${bot.name}’s threads`} title={`${open ? "Hide" : "Show"} what runs under ${bot.name}`} onClick={onToggle}>
          <ChevronDown className="agent-row-toggle-icon" />
        </button> : null}
      </div>
      {hasSecondary ? <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
        <div className="ob-threads-clip">
          {open ? <ul className="ob-threads-list" aria-label={`Threads under ${bot.name}`}>
            {ownChildren.map((thread, index) => <ThreadTreeRow key={thread.id} thread={thread} childrenByParent={childrenByParent} activeThreadId={activeThreadId} depth={0} childOpen={childOpen} onToggleChildren={toggleChildren} onOpen={onOpenThread} itemsFor={completeItems} itemClass="ob-thread-item" itemIndex={index} />)}
            {hiddenBackground.length ? <li className="ob-thread-item" style={{ "--sidebar-thread-index": ownChildren.length } as CSSProperties}>
              <button type="button" className="ob-thread-row ob-thread-more" aria-expanded={showBackground} onClick={() => setBackgroundOverride(!showBackground)}>
                <span className="ob-thread-icon"><ChevronDown className="ob-thread-more-icon" /></span>
                <span className="ob-thread-title">{backgroundLabel(hiddenBackground)}</span>
              </button>
            </li> : null}
            {showBackground ? hiddenBackground.map((thread) => <ThreadTreeRow key={thread.id} thread={thread} childrenByParent={EMPTY_CHILDREN} activeThreadId={activeThreadId} depth={0} childOpen={childOpen} onToggleChildren={toggleChildren} onOpen={onOpenThread} itemsFor={subagentItems} itemClass="ob-thread-item ob-thread-background" />) : null}
          </ul> : null}
        </div>
      </div> : null}
    </li>
    </Popover.Anchor>
    {hasSecondary ? <Popover.Portal><Popover.Content {...portalScope} side="right" align="start" sideOffset={14} collisionPadding={8} className="ob-menu ob-threads-card" aria-label={`What runs under ${bot.name}`}
      onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()} onPointerEnter={keepCard} onPointerLeave={leaveCard}>
      {row.primary ? <ul className="ob-thread-card-list">
        {[row.primary, ...ownChildren].map((thread) => <CardThreadRow key={thread.id} thread={thread} current={activeThreadId === thread.id} onOpen={(openThread) => { closeCard(); onOpenThread(openThread); }} />)}
      </ul> : null}
      {row.background.length ? <>
        <p className="ob-thread-card-label" id={`${flipKey}-background`}>Background</p>
        <ul className="ob-thread-card-list" aria-labelledby={`${flipKey}-background`}>
          {row.background.map((thread) => <CardThreadRow key={thread.id} thread={thread} current={activeThreadId === thread.id} items={subagentItems(thread)} onOpen={(openThread) => { closeCard(); onOpenThread(openThread); }} />)}
        </ul>
      </> : null}
    </Popover.Content></Popover.Portal> : null}
  </Popover.Root>;
}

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
        <span className="ob-thread-title" dir="auto" title={thread.displayTitle}>{thread.displayTitle}</span>
        <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </div>;
}

/** One conversation with its children as a tree: leading disclosure, BB's native thread menu, plus the caller's items. */
function ThreadTreeRow({ thread, childrenByParent, activeThreadId, depth, childOpen, onToggleChildren, onOpen, itemsFor, itemClass, itemIndex, flipKey }: {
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
  flipKey?: string;
}) {
  const children = childrenByParent.get(thread.id) ?? [];
  const expanded = childOpen(thread);
  return <li className={itemClass} data-flip-key={flipKey} style={itemIndex === undefined ? undefined : { "--sidebar-thread-index": itemIndex } as CSSProperties}>
    <ThreadTreeRowContent thread={thread} current={activeThreadId === thread.id} depth={depth} expanded={expanded} childCount={children.length} onToggleChildren={onToggleChildren} onOpen={onOpen} items={itemsFor(thread)} />
    {children.length && expanded ? <ul className="ob-thread-children">
      {children.map((child) => <ThreadTreeRow key={child.id} thread={child} childrenByParent={childrenByParent} activeThreadId={activeThreadId} depth={depth + 1} childOpen={childOpen} onToggleChildren={onToggleChildren} onOpen={onOpen} itemsFor={itemsFor} />)}
    </ul> : null}
  </li>;
}

type SidebarOverlay =
  | { kind: "conversation"; target: ConversationTarget }
  | { kind: "chat"; target: ChatTarget }
  | { kind: "project" }
  | { kind: "assign"; thread: PluginSidebarThread }
  | { kind: "delete"; bot: BotMetadata }
  | { kind: "memory"; bot: BotMetadata };

/**
 * The bot list: OpenBot's sidebar adapted to BB's Home thread list. The View menu
 * chooses the grouping (Agent keeps bots, then chats; Project, Machine, Status and
 * None list the same conversations another way) and the order (Recent activity or Manual).
 */
export function BotsList({ activeThreadId, activeProjectId, compact, onNavigate }: {
  activeThreadId: string | null; activeProjectId: string | null; compact: boolean; onNavigate: () => void;
}) {
  const sidebar = experimental_useSidebarThreads();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const portalScope = usePortalScopeProps();
  const data = useBotData();
  const { values: pluginSettings } = useSettings();
  const { bots, threadBindings, detachedThreadIds, visibleSubagentIds, completions, harnessLinks, segmentsSince, lateBoundThreadIds, raiseCounts, agentLeads, loaded, error, warnings } = data;
  const [prefs, updatePrefs] = useViewPrefs();
  const { hiddenGroups, refresh: refreshHidden } = useHiddenGroups();
  const [actionError, setActionError] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<SidebarOverlay | null>(null);
  const launchSeq = useRef(0);
  const openOverlay = useCallback((next: SidebarOverlay) => { launchSeq.current += 1; setOverlay(next); }, []);
  const closeOverlay = useCallback(() => setOverlay(null), []);
  const [sectionDraft, setSectionDraft] = useState<string | null>(null);
  const [sectionPending, setSectionPending] = useState(false);
  const sectionInput = useRef<HTMLInputElement | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [openBots, setOpenBots] = useState<Set<string>>(() => new Set());
  const [showFlatCompleted, setShowFlatCompleted] = useState(false);
  const [chatChildOverrides, setChatChildOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const reportError = useCallback((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)), []);

  const grouped = useMemo(() => buildGroupedView({
    bots, threads: sidebar.threads, bindings: threadBindings, detached: detachedThreadIds, completions, harnessLinks, segmentsSince, lateJoins: lateBoundThreadIds, activeThreadId,
    projects: sidebar.projects, hosts: data.hosts, projectOwners: data.projectOwners, personalProjectId: data.personalProjectId, hiddenGroups, prefs, visibleSubagents: visibleSubagentIds, raiseCounts, agentLeads,
  }), [bots, sidebar.threads, sidebar.projects, threadBindings, detachedThreadIds, visibleSubagentIds, completions, harnessLinks, segmentsSince, lateBoundThreadIds, raiseCounts, agentLeads, activeThreadId, data.hosts, data.projectOwners, data.personalProjectId, hiddenGroups, prefs]);

  // Recent activity reorders rows as conversations finish, fail or ask. The order is held while the
  // pointer is over the list or a menu is open, so a row never moves under the cursor; status stays live.
  const [pointerInside, setPointerInside] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const frozen = pointerInside || menuOpen;
  const held = useRef<OrderSnapshot | null>(null);
  const { view: ordered, snapshot } = useMemo(() => orderGroupedView(grouped, prefs.sort, frozen ? held.current : null), [grouped, prefs.sort, frozen]);
  useLayoutEffect(() => { if (!frozen) held.current = snapshot; }, [snapshot, frozen]);
  const listRef = useRef<HTMLElement | null>(null);
  useFlip(listRef, [...snapshot].map(([scope, keys]) => `${scope}=${keys.join(",")}`).join("|"));

  const view = ordered.agent;
  const primaryOf = useCallback((bot: BotMetadata) => grouped.agent.rows.find((row) => row.bot.id === bot.id)?.primary ?? undefined, [grouped]);
  // Idle rows show their last message; working rows say what they are doing, so they need no read.
  const idlePrimaries = useMemo(() => grouped.agent.rows.flatMap((row) => row.primary && row.status !== "working" ? [row.primary] : []), [grouped]);
  const lastMessages = useLastMessages(idlePrimaries);
  const start = useStartConversation(data, primaryOf);
  // Only a bot with no conversation yet starts one; after that the bot has its one conversation.
  const newConversation = async (bot: BotMetadata, preferredProjectId?: string | null) => {
    const seq = ++launchSeq.current;
    setActionError(null);
    try {
      const target = await start.prepare(bot, { preferredProjectId });
      // Preparing only reads, so a dialog or newer launch opened meanwhile (and its unsaved input) wins over the late composer.
      if (launchSeq.current !== seq) return;
      setOverlay((current) => current ?? { kind: "conversation", target });
    } catch (cause) { reportError(cause); }
  };
  const editor = useBotEditor(data, { onError: reportError, onCreated: (created) => { void newConversation(created); } });
  const createBot = () => { launchSeq.current += 1; editor.create(); };

  // Viewing a bot's background thread selects that bot.
  const activeOwner = activeThreadId ? grouped.agent.owners.get(activeThreadId) ?? grouped.agent.anchors.get(activeThreadId)?.botId ?? null : null;
  const windowFocused = useWindowFocused();
  useEffect(() => {
    if (!windowFocused || !activeThreadId || ![...raiseCounts.values()].some((counts) => counts.done > 0)) return;
    let cancelled = false;
    data.rpc.call("raises_conversation_opened", { threadId: activeThreadId, openedAt: Date.now() }).then((result) => {
      if (!cancelled && result.cleared) void data.refresh();
    }, reportError);
    return () => { cancelled = true; };
  }, [windowFocused, activeThreadId, activeOwner, raiseCounts, data.rpc, data.refresh, reportError]);
  const loading = sidebar.status === "loading" || !loaded;
  const chatActivePathKey = [...grouped.agent.chatActivePath].sort().join("\u001f");
  const revealedChatPaths = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !activeThreadId) return;
    const revealKey = `${activeThreadId}:${chatActivePathKey}`;
    if (revealedChatPaths.current === revealKey) return;
    revealedChatPaths.current = revealKey;
    if (!grouped.agent.chatActivePath.size) return;
    setChatChildOverrides((current) => {
      const next = new Map(current);
      for (const id of grouped.agent.chatActivePath) next.delete(id);
      return next;
    });
  }, [activeThreadId, loading, chatActivePathKey, grouped]);
  const chatChildOpen = useCallback((thread: PluginSidebarThread) => chatChildOverrides.get(thread.id) ?? grouped.agent.chatActivePath.has(thread.id), [chatChildOverrides, grouped]);
  const toggleChatChildren = useCallback((thread: PluginSidebarThread, open: boolean) => {
    setChatChildOverrides((current) => new Map([...current, [thread.id, !open]]));
  }, []);

  const chatItems = useCallback((thread: PluginSidebarThread) => [{ label: "Assign to bot…", run: () => openOverlay({ kind: "assign", thread }) }], [openOverlay]);
  const completeConversation = (thread: PluginSidebarThread, completed: boolean) => {
    setActionError(null);
    data.rpc.call("conversation_complete", { threadId: thread.id, completed }).then(() => data.refresh(), reportError);
  };
  const setSubagentVisibility = useCallback((thread: PluginSidebarThread, visible: boolean) => {
    setActionError(null);
    data.rpc.call("subagent_visibility_set", { threadId: thread.id, visible }).then(() => data.refresh(), reportError);
  }, [data, reportError]);
  const flatItems = useCallback((thread: PluginSidebarThread): RowItem[] => {
    if (grouped.agent.anchors.has(thread.id)) return visibleSubagentIds.has(thread.id)
      ? [{ label: "Hide from sidebar", run: () => setSubagentVisibility(thread, false) }]
      : [{ label: "Show in sidebar", run: () => setSubagentVisibility(thread, true) }];
    const owner = grouped.agent.owners.get(thread.id);
    if (!owner) return chatItems(thread);
    return [];
  }, [grouped, chatItems, visibleSubagentIds, setSubagentVisibility]);
  // A bot's counts ride on its conversation's row in the flat lists, which have no bot rows.
  const primaryCounts = useMemo(() => new Map(grouped.agent.rows.flatMap((row) => row.primary ? [[row.primary.id, row.counts] as const] : [])), [grouped]);
  const countsFor = (item: { thread: PluginSidebarThread; bot: BotMetadata | null }) => item.bot ? primaryCounts.get(item.thread.id) : undefined;
  const markSeen = useCallback((bot: BotMetadata) => {
    setActionError(null);
    data.rpc.call("raises_mark_seen", { botId: bot.id }).then(() => data.refresh(), reportError);
  }, [data, reportError]);
  const setPause = useCallback((action: PauseAction) => {
    if (action.disabled) return;
    setActionError(null);
    data.rpc.call("pause_set", { scope: action.scope, targetId: action.targetId, paused: action.paused }).then((state) => {
      // The hold is on, but a running thread did not stop: say so rather than look paused while it works.
      if (state.stopFailed?.length) setActionError(`Paused, but ${state.stopFailed.length === 1 ? "one running thread" : `${state.stopFailed.length} running threads`} could not be stopped. Stop ${state.stopFailed.length === 1 ? "it" : "them"} from the thread.`);
      return data.refresh();
    }, reportError);
  }, [data, reportError]);
  const toggle = (id: string) => setOpenBots((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const openThread = (thread: PluginSidebarThread) => {
    navigate.toThread(thread.id);
    onNavigate();
  };
  // In a project group, a bot's first chat starts in that project.
  const openRow = (row: BotViewRow, preferredProjectId?: string | null) => {
    if (row.primary) { openThread(row.primary); return; }
    void newConversation(row.bot, preferredProjectId);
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
  const newChatIn = (group: ViewGroup | null) => {
    const preference = typeof pluginSettings?.newChatMachine === "string" ? pluginSettings.newChatMachine.trim() : "";
    const preferred = preference
      ? data.hosts.find((candidate) => candidate.connected && (candidate.id === preference || candidate.name === preference))
      : undefined;
    const preferredEnvironment = (projectId: string | undefined): ChatTarget["environment"] => {
      if (!preferred || !projectId) return undefined;
      if (projectId === data.personalProjectId) return { type: "host", hostId: preferred.id, workspace: { type: "personal" } };
      return { type: "provider", environmentProviderId: "project-checkout", inputs: {}, machine: { type: "existing", hostId: preferred.id } };
    };
    if (!group) {
      const projectId = activeProjectId ?? data.personalProjectId ?? undefined;
      const environment = preferredEnvironment(projectId);
      openOverlay({ kind: "chat", target: { where: "", projectId, ...(environment ? { environment } : {}) } });
      return;
    }
    if (group.kind === "project") {
      const projectId = group.id ?? data.personalProjectId ?? undefined;
      const environment = preferredEnvironment(projectId);
      openOverlay({ kind: "chat", target: { where: group.label, projectId, ...(environment ? { environment } : {}) } });
      return;
    }
    // A machine: the personal project runs anywhere, so seed its host.
    openOverlay({ kind: "chat", target: { where: group.label, projectId: data.personalProjectId ?? undefined, environment: group.id ? { type: "host", hostId: group.id, workspace: { type: "personal" } } : undefined } });
  };

  // The bot menu's actions (bot-menu.tsx). Each reports its own failure; none blocks the list.
  const pinnedIds = data.pinnedBotIds;
  const botActions: BotMenuContext["actions"] = {
    edit: (bot, tab) => { launchSeq.current += 1; void editor.edit(bot, tab); },
    memory: (bot) => openOverlay({ kind: "memory", bot }),
    delete: (bot) => openOverlay({ kind: "delete", bot }),
    markSeen,
    pause: setPause,
    // Pinning moves the row to another list, which unmounts the menu's trigger: keyboard focus follows the row to
    // its new place (waiting a few frames for the list to re-render).
    pin: (bot, pinned) => {
      setActionError(null);
      const hadFocus = document.activeElement === document.body || Boolean(document.activeElement?.closest(".ob-menu, .ob-item"));
      data.rpc.call("bot_pin_set", { botId: bot.id, pinned }).then(() => data.refresh()).then(() => {
        if (hadFocus) focusMovedRow(bot.id, pinned);
      }, reportError);
    },
    moveToSection: (bot, sectionId) => { setActionError(null); data.rpc.call("bot_section_set", { botId: bot.id, sectionId }).then(() => data.refresh(), reportError); },
    markRead: (row) => {
      setActionError(null);
      const unread = [...row.all, ...row.background].filter((thread) => thread.isUnread);
      Promise.all([...unread.map((thread) => sdk.threads.markRead({ threadId: thread.id })), ...(row.markable ? [data.rpc.call("raises_mark_seen", { botId: row.bot.id })] : [])])
        .then(() => data.refresh(), reportError);
    },
    markUnread: (thread) => { setActionError(null); sdk.threads.markUnread({ threadId: thread.id }).catch(reportError); },
    branch: (bot, thread) => {
      setActionError(null);
      data.rpc.call("conversation_branch", { botId: bot.id, threadId: thread.id }).then(({ threadId }) => { navigate.toThread(threadId); onNavigate(); }, reportError);
    },
    duplicate: (bot) => { setActionError(null); data.rpc.call("bot_duplicate", { botId: bot.id }).then(() => data.refresh(), reportError); },
    copy: (text) => {
      experimental_copyToClipboard({ text }).then((copied) => { if (!copied) experimental_showErrorToast({ error: null, fallbackMessage: "Could not copy to the clipboard." }); }, reportError);
    },
  };
  const renderBotRow = (row: BotViewRow, scope: string | null, projectId: string | null = null) => {
    const lastMessage = row.primary ? lastMessages.get(row.primary.id) : null;
    const subtitle = scope === null ? botSubtitle(row, ownedProjectNames(row.bot, data.projects, data.projectOwners), lastMessage) : scopedBotSubtitle(row, lastMessage);
    const id = scope === null ? row.bot.id : `${scope}:${row.bot.id}`;
    const menu = botMenuItems({ row, sections: data.sections, pinned: pinnedIds.includes(row.bot.id), pause: data.pause, actions: botActions });
    return <BotItem key={id} flipKey={`bot:${id}`} row={row} subtitle={subtitle} showCompleted={prefs.showCompleted} compact={compact}
      open={openBots.has(id)} selected={scope === null ? activeOwner === row.bot.id : [...row.all, ...row.background].some((thread) => thread.id === activeThreadId)}
      activeThreadId={activeThreadId} visibleSubagents={visibleSubagentIds} pause={data.pause} menu={menu} onToggle={() => toggle(id)} onOpenBot={() => openRow(row, projectId)}
      onOpenThread={openThread} onComplete={completeConversation} onSubagentVisibility={setSubagentVisibility} onMenuOpenChange={setMenuOpen} />;
  };
  const renderItem = (item: GroupItem, group: ViewGroup) => {
    if (item.type === "bot") return renderBotRow(item.row, group.key, group.kind === "project" ? group.id : null);
    if (item.type === "chat") return <ThreadTreeRow key={item.key} flipKey={item.key} thread={item.thread} childrenByParent={group.view!.chatChildrenByParent} activeThreadId={activeThreadId} depth={0} childOpen={chatChildOpen} onToggleChildren={toggleChatChildren} onOpen={openThread} itemsFor={chatItems} />;
    return <FlatThreadRow key={item.key} item={item} activeThreadId={activeThreadId} onOpen={openThread} itemsFor={flatItems} counts={countsFor(item)} />;
  };
  const sectionHead = (key: string, label: string, count: number, noun: string, options: { alwaysCount?: boolean; add?: { label: string; run: () => void }; dot?: ThreadStatus; flipKey?: string } = {}) => {
    const isCollapsed = collapsed.has(key);
    return <div className="ob-section-head ob-group-head" data-flip-key={options.flipKey}>
      <button type="button" className="ob-section-toggle" aria-expanded={!isCollapsed} onClick={() => toggleSection(key)}>
        <span className="ob-section-name" title={label}>{label}</span>
        {options.dot === "waiting" || options.dot === "error" ? <span className="ob-group-dot" data-kind={options.dot} role="img" aria-label={options.dot === "waiting" ? "Something here is waiting for you" : "Something here failed"} /> : null}
        {options.alwaysCount ? <span className="ob-section-count ob-section-count-live" aria-label={`${count} ${noun}`}>{count}</span> : <SectionCount count={count} collapsed={isCollapsed} noun={noun} />}
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={isCollapsed ? "" : undefined} /></span>
      </button>
      {options.add ? <button type="button" className="ob-icon-button ob-group-add" aria-label={options.add.label} title={options.add.label} onClick={options.add.run}><Plus /></button> : null}
    </div>;
  };
  const collapsible = (key: string, children: ReactNode) => <div className="ob-collapse" data-collapsed={collapsed.has(key) ? "" : undefined} inert={collapsed.has(key)}><div>{children}</div></div>;
  const renderGroup = (group: ViewGroup) => {
    const key = `group:${group.key}`;
    const add = group.kind === "project" || group.kind === "machine" ? { label: `New chat in ${group.label}`, run: () => newChatIn(group) } : undefined;
    return <section key={group.key} className="ob-group" aria-label={group.label} data-hidden={group.hidden ? "" : undefined}>
      {sectionHead(key, group.label, group.count, group.kind === "status" ? "conversations" : "items", { alwaysCount: group.kind === "status", add, dot: group.kind === "status" ? undefined : group.status, flipKey: `head:${group.key}` })}
      {collapsible(key, <ul>{group.items.map((item) => renderItem(item, group))}</ul>)}
    </section>;
  };
  const flatList = (items: readonly Extract<GroupItem, { type: "thread" }>[], prefix: string) => <ul>{items.map((item) => <FlatThreadRow key={`${prefix}:${item.key}`} flipKey={`${prefix}:${item.key}`} item={item} activeThreadId={activeThreadId} onOpen={openThread} itemsFor={flatItems} counts={countsFor(item)} />)}</ul>;

  const newBot = <button type="button" className="ob-icon-button" aria-label="New bot" title="New bot" onClick={createBot}><Plus /></button>;
  const sectionForm = sectionDraft !== null ? <div className="ob-section-create">
    <input ref={sectionInput} className="ob-input" aria-label="New section name" placeholder="Section name" value={sectionDraft} maxLength={80} autoFocus disabled={sectionPending}
      onChange={(event) => setSectionDraft(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Escape") setSectionDraft(null); if (event.key === "Enter") void createSection(); }} />
    <button type="button" className="ob-small-button" disabled={sectionPending || !sectionDraft.trim()} onClick={() => void createSection()}>Add</button>
    <button type="button" className="ob-small-button ob-small-button-quiet" disabled={sectionPending} onClick={() => setSectionDraft(null)}>Cancel</button>
  </div> : null;

  const agentMode = prefs.groupBy === "agent";
  // Pinned bots sit in their own strip at the top of Bots, in the order they were pinned, and leave their section.
  const pinnedRows = pinnedIds.flatMap((botId) => view.rows.filter((row) => row.bot.id === botId));
  const unpinned = view.rows.filter((row) => !pinnedIds.includes(row.bot.id));
  const unsectionedRows = unpinned.filter((row) => row.bot.sectionId === null);
  const sectionGroups = data.sections.map((section) => ({ section, rows: unpinned.filter((row) => row.bot.sectionId === section.id) }));
  const botsCollapsed = collapsed.has("bots");
  const chatsCollapsed = collapsed.has("chats");
  const completedFlat = prefs.showCompleted ? ordered.completed : [];
  const hiddenShown = prefs.showHidden ? ordered.hiddenGroups : [];
  const noGroups = !ordered.groups.some((group) => group.items.length) && !hiddenShown.length && !ordered.pinned.length && !completedFlat.length;

  // Arrow keys walk the visible rows. No animation here: keyboard moves repeat too often to animate.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select")) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".agent-row, .ob-chat-row, .ob-thread-row, .ob-section-toggle")).filter((row) => !row.closest("[inert]"));
    const here = rows.findIndex((row) => row === target || row.contains(target));
    if (here < 0) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, here + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    rows[next]?.focus();
  };

  return <TooltipProvider><div className="ob ob-list" data-compact={compact ? "" : undefined}
    onPointerEnter={(event) => { if (event.pointerType !== "touch") setPointerInside(true); }} onPointerLeave={() => setPointerInside(false)}>
    <div className="ob-view-bar">
      <ViewRow prefs={prefs} onChange={updatePrefs} onOpenChange={(open) => { setMenuOpen(open); if (open) refreshHidden(); }}
        onCreateSection={() => { setSectionDraft(""); sectionInput.current?.focus(); }} onCreateProject={() => openOverlay({ kind: "project" })}
        trailing={agentMode ? null : <ViewRowButton label="New bot" onClick={createBot}><Plus /></ViewRowButton>} />
    </div>
    <nav ref={listRef} className="ob-scroll" aria-label="Bots and threads" onKeyDown={onKeyDown}>
      {loading ? <p className="ob-note">Loading…</p> : null}
      {sidebar.status === "error" || error || actionError ? <p role="alert" className="ob-note">{actionError ?? error ?? "Could not load the sidebar."}</p> : null}
      {warnings.map((warning) => <p key={warning} role="status" className="ob-note">{warning}</p>)}
      {agentMode ? null : sectionForm}
      {ordered.needsYou.length ? <section className="ob-needs" aria-label="Needs you">
        <h3 className="ob-needs-head"><span>Needs you</span><span className="ob-needs-count">{ordered.needsYou.length}</span></h3>
        <ul>{ordered.needsYou.map((item) => item.type === "bot"
          ? <NeedsBotRow key={`needs:${item.key}`} flipKey={`needs:${item.key}`} item={item} current={Boolean(activeThreadId) && stripTarget(item.row)?.id === activeThreadId}
            onOpen={(row) => { const target = stripTarget(row); if (target) openThread(target); else openRow(row); }} onMarkSeen={markSeen} />
          : <FlatThreadRow key={`needs:${item.key}`} flipKey={`needs:${item.key}`} item={item} activeThreadId={activeThreadId} onOpen={openThread} itemsFor={flatItems} counts={countsFor(item)} />)}</ul>
      </section> : null}
      {ordered.pinned.length ? <section className="ob-group" aria-label="Pinned">
        {sectionHead("pinned", "Pinned", ordered.pinned.length, "pinned conversations", { flipKey: "head:pinned" })}
        {collapsible("pinned", flatList(ordered.pinned, "pin"))}
      </section> : null}
      {agentMode ? <>
        <div className="ob-section-head">
          <ContextMenu.Root><ContextMenu.Trigger asChild>
          <button type="button" className="ob-section-toggle" aria-expanded={!botsCollapsed} onClick={() => toggleSection("bots")}>
            <span className="ob-section-name">Bots</span>
            {allPaused(data.pause) ? <span className="ob-section-paused">Paused</span> : null}
            <SectionCount count={view.rows.length} collapsed={botsCollapsed} noun="bots" />
            <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={botsCollapsed ? "" : undefined} /></span>
          </button>
          </ContextMenu.Trigger>
          <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label="Bots actions">
            <PauseMenuItems actions={[everyBotAction(data.pause)]} onPause={setPause} />
          </ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>
          {newBot}
        </div>
        {sectionForm}
        <div className="ob-collapse" data-collapsed={botsCollapsed ? "" : undefined} inert={botsCollapsed}><div>
          {pinnedRows.length ? <section className="ob-bot-section ob-pinned-bots" aria-label="Pinned bots">
            <p className="ob-pinned-label">Pinned</p>
            <ul>{pinnedRows.map((row) => renderBotRow(row, null))}</ul>
          </section> : null}
          {unsectionedRows.length ? <ul>{unsectionedRows.map((row) => renderBotRow(row, null))}</ul> : null}
          {sectionGroups.map(({ section, rows: sectionRows }) => {
            const key = `section:${section.id}`;
            const sectionCollapsed = collapsed.has(key);
            return <section key={section.id} className="ob-bot-section" aria-label={section.name}>
              <div className="ob-section-head">
                <ContextMenu.Root><ContextMenu.Trigger asChild>
                <button type="button" className="ob-section-toggle" aria-expanded={!sectionCollapsed} onClick={() => toggleSection(key)}>
                  <span className="ob-section-name" title={section.name}>{section.name}</span>
                  {sectionPaused(data.pause, section.id) ? <span className="ob-section-paused">Paused</span> : null}
                  <SectionCount count={sectionRows.length} collapsed={sectionCollapsed} noun="bots" />
                  <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={sectionCollapsed ? "" : undefined} /></span>
                </button>
                </ContextMenu.Trigger>
                <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={`${section.name} actions`}>
                  <PauseMenuItems actions={[sectionPauseAction(data.pause, section.id)]} onPause={setPause} />
                  <ContextMenu.Separator className="ob-menu-separator" />
                  <PauseMenuItems actions={[everyBotAction(data.pause)]} onPause={setPause} />
                </ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>
              </div>
              <div className="ob-collapse" data-collapsed={sectionCollapsed ? "" : undefined} inert={sectionCollapsed}><div>
                {sectionRows.length ? <ul>{sectionRows.map((row) => renderBotRow(row, null))}</ul> : <p className="ob-note">No bots in this section yet.</p>}
              </div></div>
            </section>;
          })}
          {loaded && !bots.length ? <p className="ob-note">No bots yet. Use + above to add one.</p> : null}
        </div></div>
        <div className="ob-section-head">
          <button type="button" className="ob-section-toggle" aria-expanded={!chatsCollapsed} onClick={() => toggleSection("chats")}>
            <span className="ob-section-name">Chats</span><SectionCount count={view.chats.length} collapsed={chatsCollapsed} noun="chats" />
            <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={chatsCollapsed ? "" : undefined} /></span>
          </button>
          <button type="button" className="ob-icon-button" aria-label="New chat" title="New chat" onClick={() => newChatIn(null)}><Plus /></button>
        </div>
        <div className="ob-collapse" data-collapsed={chatsCollapsed ? "" : undefined} inert={chatsCollapsed}><div>
          <ul>
            {view.chats.map((thread) => <ThreadTreeRow key={thread.id} flipKey={`chat:${thread.id}`} thread={thread} childrenByParent={view.chatChildrenByParent} activeThreadId={activeThreadId} depth={0} childOpen={chatChildOpen} onToggleChildren={toggleChatChildren} onOpen={openThread} itemsFor={chatItems} />)}
          </ul>
        </div></div>
      </> : <>
        {ordered.groups.map((group) => group.items.length ? renderGroup(group) : null)}
        {completedFlat.length ? <ul className="ob-flat-completed">
          <li><button type="button" className="ob-thread-row ob-thread-more" aria-expanded={showFlatCompleted} onClick={() => setShowFlatCompleted(!showFlatCompleted)}>
            <span className="ob-thread-icon"><ChevronDown className="ob-thread-more-icon" /></span><span className="ob-thread-title">{completedFlat.length} completed</span>
          </button></li>
          {showFlatCompleted ? completedFlat.map((item) => <FlatThreadRow key={`done:${item.key}`} flipKey={`done:${item.key}`} item={item} activeThreadId={activeThreadId} onOpen={openThread} itemsFor={flatItems} counts={countsFor(item)} />) : null}
        </ul> : null}
        {hiddenShown.length ? <p className="ob-note ob-hidden-note">Hidden in BB</p> : null}
        {hiddenShown.map(renderGroup)}
        {loaded && !loading && noGroups ? <p className="ob-note">Nothing to show yet.</p> : null}
      </>}
      <ArchivedSection onOpen={(threadId) => { navigate.toThread(threadId); onNavigate(); }} />
    </nav>
    {overlay?.kind === "conversation" ? <ConversationDialog target={overlay.target} onClose={closeOverlay} onCreate={async (request) => {
      const threadId = await start.create(overlay.target, request);
      closeOverlay(); navigate.toThread(threadId); onNavigate();
    }} /> : null}
    {overlay?.kind === "chat" ? <ChatDialog target={overlay.target} onClose={closeOverlay} onCreate={async (request) => {
      const created = await sdk.threads.spawn(request);
      closeOverlay(); navigate.toThread(created.id); onNavigate();
    }} /> : null}
    {overlay?.kind === "project" ? <ProjectCreateDialog hosts={data.hosts} onCreateProject={async (input) => { const project = await data.rpc.call("project_create", input); void data.refresh(); return project; }} onBrowseProjects={(input) => data.rpc.call("project_browse", input)} onClose={closeOverlay} onCreated={(project) => { closeOverlay(); navigate.toProject(project.id); onNavigate(); }} /> : null}
    {overlay?.kind === "assign" ? <AssignConversationDialog bots={bots} title={overlay.thread.displayTitle} onClose={closeOverlay} onAssign={async (botId) => {
      if (grouped.agent.owners.has(overlay.thread.id)) throw new Error("This conversation has already been assigned. Refresh and try again.");
      await data.rpc.call("conversation_assign", { botId, threadId: overlay.thread.id });
      await data.refresh();
    }} /> : null}
    {overlay?.kind === "delete" ? <DeleteBotDialog bot={overlay.bot} onClose={closeOverlay} onDelete={async (botId) => {
      await data.rpc.call("bot_delete", { botId });
      await data.refresh();
    }} /> : null}
    {overlay?.kind === "memory" ? <BotMemoryDialog bot={overlay.bot} onClose={closeOverlay} onOpenThread={(threadId) => { closeOverlay(); navigate.toThread(threadId); onNavigate(); }} /> : null}
    {editor.element}
  </div></TooltipProvider>;
}
