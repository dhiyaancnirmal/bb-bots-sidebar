import { useMemo } from "react";
import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalBadge, ExperimentalPageTitle, PluginNavPanelProps, PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { BotPage, parseBotRoute } from "./components/ob/bot-page";
import { BOTS_PANEL_PATH, BotsList } from "./components/ob/sidebar";
import { registerSidebarToggle } from "./components/sidebar-toggle";
import { ThreadBotHeaderAction, ThreadBotInfoRow, ThreadBotPromptSection } from "./components/thread-bot-picker";
import { useBotData } from "./hooks/use-bot-data";
import { useCompactViewport } from "./hooks/use-compact";
import { buildBotView } from "./lib/bot-view";

/** BB's Home sidebar: bots with their threads inline, and every other thread in the same list. */
function HomeSidebar({ activeThreadId, isCompactViewport, onNavigate }: PluginThreadListProps) {
  // BB also flags coarse pointers. Phone row metrics are for phone widths only, so a wide touch screen keeps the desktop rows.
  const narrow = useCompactViewport();
  return <BotsList mode="home" activeThreadId={activeThreadId} activeBotId={null} compact={isCompactViewport && narrow} onNavigate={onNavigate} />;
}

/** The Bots page's own sidebar: the bot list, with the open bot's threads unfolded. */
function PanelSidebar({ subPath }: PluginNavPanelProps) {
  const compact = useCompactViewport();
  const { botId, threadId } = parseBotRoute(subPath);
  return <BotsList mode="panel" activeThreadId={threadId} activeBotId={botId} compact={compact} onNavigate={() => {}} />;
}

function PanelPage(props: PluginNavPanelProps) {
  const compact = useCompactViewport();
  return <div className="ob-panel-root" data-compact={compact ? "" : undefined}><BotPage {...props} /></div>;
}

/** The rail entry shows a dot count of bots that wait for the user. */
function useBotsBadge(): ExperimentalBadge | null {
  const sidebar = experimental_useSidebarThreads();
  const data = useBotData();
  const view = useMemo(() => buildBotView({ bots: data.bots, threads: sidebar.threads, bindings: data.threadBindings, detached: data.detachedThreadIds, completions: data.completions }),
    [data.bots, sidebar.threads, data.threadBindings, data.detachedThreadIds, data.completions]);
  const waiting = view.rows.filter((row) => row.status === "waiting").length;
  return waiting ? { count: waiting, tone: "critical", label: `${waiting} ${waiting === 1 ? "bot is" : "bots are"} waiting for you` } : null;
}

function useBotsPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle | null {
  const { botId } = parseBotRoute(subPath);
  const { bots } = useBotData();
  const bot = bots.find((entry) => entry.id === botId);
  return bot ? { title: bot.name, windowTitle: bot.name } : null;
}

export default definePluginApp((app) => {
  // These register whichever thread list is active, so any thread can be assigned.
  app.slots.experimental_threadHeaderAction({ id: "thread-bot", title: "Bot", component: ThreadBotHeaderAction });
  app.slots.experimental_threadInfoRow({ id: "thread-bot", group: experimental_THREAD_INFO_ROW_GROUPS.thread, component: ThreadBotInfoRow });
  // "0_bot" sorts before bb's own sections, so it sits right below the details rows.
  app.slots.experimental_threadInfoSection({ id: "thread-bot-prompt", group: "0_bot", component: ThreadBotPromptSection });
  app.slots.experimental_threadList({
    id: "bot-projects",
    title: "Bots Sidebar",
    description: "Bots with their conversations inline, next to every other thread.",
    component: HomeSidebar,
  });
  app.slots.navPanel({
    id: "bots",
    title: "Bots",
    icon: "Bot",
    path: BOTS_PANEL_PATH,
    component: PanelPage,
    experimental_sidebar: PanelSidebar,
    experimental_usePageTitle: useBotsPageTitle,
    experimental_useBadge: useBotsBadge,
  });
  registerSidebarToggle(app);
});
