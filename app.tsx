import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
} from "@get-bb/plugin-sdk/app";
import type { PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { BotsList } from "./components/ob/sidebar";
import { registerSidebarToggle } from "./components/sidebar-toggle";
import { ThreadBotHeaderAction, ThreadBotInfoRow, ThreadBotPromptSection } from "./components/thread-bot-picker";
import { useCompactViewport } from "./hooks/use-compact";

/** BB's Home sidebar: bots with their threads inline, and every other thread in the same list. */
function HomeSidebar({ activeThreadId, isCompactViewport, onNavigate }: PluginThreadListProps) {
  // BB also flags coarse pointers. Phone row metrics are for phone widths only, so a wide touch screen keeps the desktop rows.
  const narrow = useCompactViewport();
  return <BotsList activeThreadId={activeThreadId} compact={isCompactViewport && narrow} onNavigate={onNavigate} />;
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
  registerSidebarToggle(app);
});
