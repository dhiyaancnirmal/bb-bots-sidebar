import { useCallback, useEffect, useMemo, useState } from "react";
import { ThreadChat, experimental_NewThreadComposer as NewThreadComposer, experimental_useSidebarThreads, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useBotData } from "../../hooks/use-bot-data";
import { useBotEditor } from "../../hooks/use-bot-editor";
import { useStartConversation } from "../../hooks/use-start-conversation";
import { buildBotView } from "../../lib/bot-view";
import { launchComposerSeeds } from "../../lib/launch-preset";
import { conversationDraftKey } from "../../lib/worktree-launch";
import { BotIcon } from "../bot-icon";
import { SidebarConversationStatus } from "../sidebar-conversation-status";
import type { ConversationTarget } from "../conversation-dialog";
import { Pencil, Plus } from "./icons";
import { BOTS_PANEL_PATH } from "./sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import "../../openbot.css";

/** `subPath` is "", "<botId>" or "<botId>/<threadId>". */
export function parseBotRoute(subPath: string): { botId: string | null; threadId: string | null } {
  const [botId, threadId] = subPath.split("/").filter(Boolean);
  return { botId: botId ?? null, threadId: threadId ?? null };
}

function NewConversation({ target, onCreate }: { target: ConversationTarget; onCreate: (request: Parameters<NonNullable<React.ComponentProps<typeof NewThreadComposer>["onSubmit"]>>[0]) => Promise<void> }) {
  // Seeds are captured once per target; refreshes must not reset the user's choices.
  const seeds = useMemo(() => launchComposerSeeds(target.bot.launchPreset), [target]);
  const [error, setError] = useState<string | null>(null);
  return <div className="ob-composer">
    <NewThreadComposer {...seeds} defaultProjectId={target.projectId} defaultEnvironment={target.environment} layout="contained"
      placeholder={`Message ${target.bot.name}`}
      draftKey={conversationDraftKey({ botId: target.bot.id, kind: target.kind, makeMain: false, projectId: target.projectId, environment: target.environment })}
      onSubmit={async (request) => { setError(null); try { await onCreate(request); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); throw cause; } }} />
    {error ? <p role="alert" className="ob-note">{error}</p> : null}
  </div>;
}

/** OpenBot's agent page: identity, the bot's threads as tabs, and the conversation or a composer to start one. */
export function BotPage({ subPath }: PluginNavPanelProps) {
  const { botId, threadId } = parseBotRoute(subPath);
  const navigate = useBbNavigate();
  const sidebar = experimental_useSidebarThreads();
  const data = useBotData();
  const { bots, threadBindings, detachedThreadIds, completions, loaded } = data;
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<ConversationTarget | null>(null);
  const view = useMemo(() => buildBotView({ bots, threads: sidebar.threads, bindings: threadBindings, detached: detachedThreadIds, completions, activeThreadId: threadId }),
    [bots, sidebar.threads, threadBindings, detachedThreadIds, completions, threadId]);
  const row = view.rows.find((entry) => entry.bot.id === botId);
  const firstOf = useCallback((bot: { id: string }) => view.rows.find((entry) => entry.bot.id === bot.id)?.threads[0], [view]);
  const start = useStartConversation(data, firstOf);
  const editor = useBotEditor(data, { onError: (cause) => setError(cause instanceof Error ? cause.message : String(cause)) });
  const bot = row?.bot;
  const open = threadId && view.owners.get(threadId) === botId ? sidebar.threads.find((thread) => thread.id === threadId) : undefined;

  // Prepare the new-conversation target for the empty state; rebuilt only when the bot changes.
  const botKey = bot?.id ?? null;
  useEffect(() => {
    setTarget(null);
    if (!bot || open) return;
    let cancelled = false;
    start.prepare(bot).then((next) => { if (!cancelled) setTarget(next); }, (cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botKey, Boolean(open)]);

  if (!loaded || sidebar.status === "loading") return <div className="ob ob-page"><p className="ob-note">Loading…</p></div>;
  if (!bot || !row) {
    return <div className="ob ob-page ob-page-empty"><p className="ob-empty-title">{bots.length ? "Choose a bot" : "No bots yet"}</p><p className="ob-note">{bots.length ? "Pick a bot from the list to see its conversations." : "Create a bot from the + in the sidebar."}</p></div>;
  }
  const tabs: PluginSidebarThread[] = open && !row.threads.some((thread) => thread.id === open.id) ? [...row.threads, open] : row.threads;
  const go = (id?: string) => navigate.toPluginPanel(BOTS_PANEL_PATH, { subPath: id ? `${bot.id}/${id}` : bot.id });
  return <TooltipProvider><div className="ob ob-page" data-bot-page={bot.id}>
    <header className="ob-page-header">
      <span className="ob-page-avatar"><BotIcon avatar={bot.avatar} size={22} working={row.status === "working"} /></span>
      <h1 className="ob-page-name">{bot.name}</h1>
      {bot.role ? <span className="agent-role-badge">{bot.role}</span> : null}
      <div className="ob-tabs" role="tablist" aria-label={`${bot.name}’s conversations`}>
        {tabs.map((thread) => <button key={thread.id} type="button" role="tab" className="ob-tab" aria-selected={thread.id === threadId} onClick={() => go(thread.id)}>
          <span className="ob-thread-icon"><SidebarConversationStatus thread={thread} /></span><span className="ob-tab-title">{thread.displayTitle}</span>
        </button>)}
        <button type="button" className="ob-icon-button" aria-label={`New conversation with ${bot.name}`} title="New conversation" onClick={() => go()}><Plus /></button>
      </div>
      <button type="button" className="ob-icon-button" aria-label={`Edit ${bot.name}`} title="Edit bot" onClick={() => void editor.edit(bot)}><Pencil /></button>
    </header>
    {error ? <p role="alert" className="ob-note">{error}</p> : null}
    {open ? <div className="ob-chat"><ThreadChat key={open.id} threadId={open.id} variant="full" layout="contained" /></div> : <div className="ob-welcome">
      <div className="ob-welcome-head">
        <BotIcon avatar={bot.avatar} size={96} working={row.status === "working"} />
        <h2 className="ob-welcome-name">{bot.name}</h2>
        {bot.role ? <p className="ob-welcome-role">{bot.role}</p> : null}
      </div>
      {target ? <NewConversation key={`${target.bot.id}:${target.projectId}`} target={target} onCreate={async (request) => { const id = await start.create(target, request); go(id); }} /> : <p className="ob-note">Preparing…</p>}
    </div>}
    {editor.element}
  </div></TooltipProvider>;
}
