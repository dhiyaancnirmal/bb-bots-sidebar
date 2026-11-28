import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { experimental_useSidebarThreads, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../../contract";
import { useBotData } from "../../hooks/use-bot-data";
import { useBotEditor } from "../../hooks/use-bot-editor";
import { useStartConversation } from "../../hooks/use-start-conversation";
import { buildBotView, sidebarTime, threadStatus, type BotViewRow, type ThreadStatus } from "../../lib/bot-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { SidebarBotIcon } from "../sidebar-bot-icon";
import { SidebarConversationStatus } from "../sidebar-conversation-status";
import { ConversationDialog, type ConversationTarget } from "../conversation-dialog";
import { AssignConversationDialog } from "../assign-conversation-dialog";
import { worktreeLaunchEnvironment, projectLaunchEnvironment } from "../../lib/worktree-launch";
import { ProjectCreateDialog } from "../project-create-dialog";
import { Bell, ChevronDown, Plus, XMark } from "./icons";
import { ThreadMenu } from "./thread-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import "../../openbot.css";

export const BOTS_PANEL_PATH = "bots";
const EARLIER_LIMIT = 3;

export type SidebarMode = "home" | "panel";

function StatusBadge({ status, unread }: { status: ThreadStatus; unread: number }) {
  if (status === "idle") return null;
  const label = status === "waiting" ? "Waiting for you" : status === "error" ? "Unread error" : status === "working" ? "Working" : `${unread} unread`;
  return <span className="agent-row-agent-status" data-state={status} role="img" aria-label={label}>
    {status === "working" ? <span className="agent-row-thinking-dots" aria-hidden="true"><i /><i /><i /></span> : null}
    {status === "waiting" ? <Bell /> : null}
    {status === "error" ? <XMark /> : null}
    {status === "unread" ? (unread > 9 ? "9+" : unread) : null}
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

function ThreadRow({ thread, current, onOpen }: { thread: PluginSidebarThread; current: boolean; onOpen: (thread: PluginSidebarThread) => void }) {
  return <li className="ob-thread-item">
    <ThreadMenu thread={thread}>
      <button type="button" className="ob-thread-row" aria-current={current ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-thread-icon"><SidebarConversationStatus thread={thread} /></span>
        <span className="ob-thread-title">{thread.displayTitle}</span>
        <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
      </button>
    </ThreadMenu>
  </li>;
}

type NewKind = "default" | "project" | "worktree";
function BotItem({ row, open, selected, activeThreadId, compact, onToggle, onOpenBot, onOpenThread, onNew, onEdit }: {
  row: BotViewRow; open: boolean; selected: boolean; activeThreadId: string | null; compact: boolean;
  onToggle: () => void; onOpenBot: (bot: BotMetadata) => void; onOpenThread: (thread: PluginSidebarThread) => void; onNew: (bot: BotMetadata, kind?: NewKind) => void; onEdit: (bot: BotMetadata, tab?: "setup" | "context" | "projects") => void;
}) {
  const portalScope = usePortalScopeProps();
  const { bot } = row;
  const [all, setAll] = useState(false);
  const { shown, hidden, canCollapse } = shownThreads(row.threads, activeThreadId, all);
  const latest = row.threads[0];
  const preview = latest ? latest.displayTitle : "No conversations yet";
  return <li className="ob-item">
    <ContextMenu.Root>
    <ContextMenu.Trigger asChild>
    <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} aria-pressed={selected}
        aria-label={`${bot.name}${bot.role ? `, ${bot.role}` : ""}. ${preview}`} onClick={() => onOpenBot(bot)}>
        <span className="agent-row-avatar">
          <SidebarBotIcon botId={bot.id} avatar={bot.avatar} threads={row.threads} idleVariant={0} selected={false} size={compact ? 48 : 46} />
          <StatusBadge status={row.status} unread={row.unread} />
        </span>
        <span className="agent-row-copy">
          <span className="agent-row-heading">
            <span className="agent-row-title"><strong dir="auto">{bot.name}</strong>{bot.role ? <span className="agent-role-badge" title={bot.role}>{bot.role}</span> : null}</span>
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
      <button type="button" className="agent-row-new agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={onToggle}>
        <ChevronDown style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 160ms var(--ob-ease-out)" }} />
      </button>
    <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
      <div className="ob-threads-clip">
        <ul className="ob-threads-list" aria-label={`${bot.name}’s conversations`}>
          {shown.map((thread) => <ThreadRow key={thread.id} thread={thread} current={activeThreadId === thread.id} onOpen={onOpenThread} />)}
          {canCollapse ? <li className="ob-thread-item">
            <button type="button" className="ob-thread-row ob-thread-more" aria-expanded={all} onClick={() => setAll(!all)}>
              <span className="ob-thread-icon"><ChevronDown style={{ transform: all ? "rotate(180deg)" : undefined }} /></span>
              <span className="ob-thread-title">{all ? "Show less" : `${hidden} more`}</span>
            </button>
          </li> : null}
          <li className="ob-thread-item ob-thread-new">
            <button type="button" className="ob-thread-row ob-thread-more" onClick={() => onNew(bot)}>
              <span className="ob-thread-icon"><Plus /></span><span className="ob-thread-title">New conversation</span>
            </button>
          </li>
          {!shown.length ? <li className="ob-empty">No conversations yet.</li> : null}
        </ul>
      </div>
    </div>
  </li>;
}

/**
 * The bot list: OpenBot's sidebar. In Home mode it is BB's thread list, so
 * bots with their conversations inline and every other thread share one list.
 * In panel mode it is the Bots page's own sidebar, and rows open bot pages.
 */
export function BotsList({ mode, activeThreadId, activeBotId, compact, onNavigate }: {
  mode: SidebarMode; activeThreadId: string | null; activeBotId: string | null; compact: boolean; onNavigate: () => void;
}) {
  const sidebar = experimental_useSidebarThreads();
  const navigate = useBbNavigate();
  const portalScope = usePortalScopeProps();
  const data = useBotData();
  const { bots, threadBindings, detachedThreadIds, completions, loaded, error, warnings } = data;
  const [actionError, setActionError] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ConversationTarget | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [assigning, setAssigning] = useState<PluginSidebarThread | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [openBots, setOpenBots] = useState<Set<string>>(() => new Set());
  const reportError = useCallback((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)), []);

  const view = useMemo(() => buildBotView({ bots, threads: sidebar.threads, bindings: threadBindings, detached: detachedThreadIds, completions, activeThreadId }),
    [bots, sidebar.threads, threadBindings, detachedThreadIds, completions, activeThreadId]);
  const firstOf = useCallback((bot: BotMetadata) => view.rows.find((row) => row.bot.id === bot.id)?.threads[0], [view]);
  const start = useStartConversation(data, firstOf);
  const editor = useBotEditor(data, { onError: reportError, onCreated: (bot) => { navigate.toPluginPanel(BOTS_PANEL_PATH, { subPath: bot.id }); onNavigate(); } });

  // A conversation in view, or a bot starting work, unfolds its bot once. After that the user decides.
  const activeOwner = activeThreadId ? view.owners.get(activeThreadId) ?? null : null;
  const unfoldId = activeOwner ?? (mode === "panel" ? activeBotId : null);
  useEffect(() => { if (unfoldId) setOpenBots((current) => current.has(unfoldId) ? current : new Set([...current, unfoldId])); }, [unfoldId, activeThreadId]);
  const workingKey = view.rows.filter((row) => row.status === "working").map((row) => row.bot.id).join(" ");
  const seenWorking = useRef(new Set<string>());
  useEffect(() => {
    const now = new Set(workingKey ? workingKey.split(" ") : []);
    const started = [...now].filter((id) => !seenWorking.current.has(id));
    seenWorking.current = now;
    if (started.length) setOpenBots((current) => new Set([...current, ...started]));
  }, [workingKey]);

  const toggle = (id: string) => setOpenBots((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const openThread = (thread: PluginSidebarThread, botId?: string) => {
    if (mode === "panel" && botId) navigate.toPluginPanel(BOTS_PANEL_PATH, { subPath: `${botId}/${thread.id}` });
    else navigate.toThread(thread.id);
    onNavigate();
  };
  const openBot = (bot: BotMetadata) => {
    const first = firstOf(bot);
    if (mode === "home" && first) { navigate.toThread(first.id); onNavigate(); return; }
    navigate.toPluginPanel(BOTS_PANEL_PATH, { subPath: first ? `${bot.id}/${first.id}` : bot.id });
    onNavigate();
  };
  const newConversation = (bot: BotMetadata, kind: NewKind = "default") => {
    if (mode === "panel" && kind === "default") { navigate.toPluginPanel(BOTS_PANEL_PATH, { subPath: bot.id }); onNavigate(); return; }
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

  const loading = sidebar.status === "loading" || !loaded;
  const botsCollapsed = collapsed.has("bots");
  const chatsCollapsed = collapsed.has("chats");
  return <TooltipProvider><div className="ob ob-list" data-compact={compact ? "" : undefined} data-mode={mode}>
    <nav className="ob-scroll" aria-label={mode === "home" ? "Bots and threads" : "Bots"}>
      {loading ? <p className="ob-note">Loading…</p> : null}
      {sidebar.status === "error" || error || actionError ? <p role="alert" className="ob-note">{actionError ?? error ?? "Could not load the sidebar."}</p> : null}
      {warnings.map((warning) => <p key={warning} role="status" className="ob-note">{warning}</p>)}
      <div className="ob-section-head">
        <button type="button" className="ob-section-toggle" aria-expanded={!botsCollapsed} onClick={() => toggleSection("bots")}>
          <span className="ob-section-name">Bots</span><span className="ob-section-count">{bots.length}</span>
          <ChevronDown className="ob-section-chevron" data-collapsed={botsCollapsed ? "" : undefined} />
        </button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild><button type="button" className="ob-icon-button" aria-label="Create…" title="Create…"><Plus /></button></DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="end" sideOffset={4} aria-label="Create" className="ob-menu">
            <DropdownMenu.Item className="ob-menu-item" onSelect={editor.create}>Bot</DropdownMenu.Item>
            <DropdownMenu.Item className="ob-menu-item" onSelect={() => setCreatingProject(true)}>Project</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      <div className="ob-collapse" data-collapsed={botsCollapsed ? "" : undefined}><div>
        <ul>
          {view.rows.map((row) => <BotItem key={row.bot.id} row={row} compact={compact}
            open={openBots.has(row.bot.id)} selected={mode === "panel" && activeBotId === row.bot.id && !activeThreadId}
            activeThreadId={activeThreadId} onToggle={() => toggle(row.bot.id)} onOpenBot={openBot}
            onOpenThread={(thread) => openThread(thread, row.bot.id)} onNew={newConversation} onEdit={(bot, tab) => void editor.edit(bot, tab)} />)}
        </ul>
        {loaded && !bots.length ? <p className="ob-note">No bots yet. Create one with the + above.</p> : null}
      </div></div>
      {mode === "home" ? <>
        <div className="ob-section-head">
          <button type="button" className="ob-section-toggle" aria-expanded={!chatsCollapsed} onClick={() => toggleSection("chats")}>
            <span className="ob-section-name">Threads</span><span className="ob-section-count">{view.chats.length}</span>
            <ChevronDown className="ob-section-chevron" data-collapsed={chatsCollapsed ? "" : undefined} />
          </button>
        </div>
        <div className="ob-collapse" data-collapsed={chatsCollapsed ? "" : undefined}><div>
          <ul>
            {view.chats.map((thread) => <li key={thread.id}>
              <ThreadMenu thread={thread} items={[{ label: "Assign to bot…", run: () => setAssigning(thread) }]}>
                <button type="button" className="ob-chat-row" aria-current={activeThreadId === thread.id ? "page" : undefined} onClick={() => openThread(thread)}>
                  <span className="ob-thread-icon"><SidebarConversationStatus thread={thread} /></span>
                  <span className="ob-thread-title">{thread.displayTitle}</span>
                  <span className="ob-thread-time">{sidebarTime(Math.max(thread.updatedAt, thread.latestAttentionAt))}</span>
                </button>
              </ThreadMenu>
            </li>)}
          </ul>
        </div></div>
      </> : null}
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
