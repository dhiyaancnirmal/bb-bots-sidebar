import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS,
} from "@get-bb/plugin-sdk/app";
import type { PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { BotsList } from "./components/ob/sidebar";
import { registerSidebarToggle } from "./components/sidebar-toggle";
import { NO_BOT_THREAD_CHOICE, openThreadInfoPanel, ThreadBotInfoRow, ThreadBotPromptSection, useThreadBotActionData } from "./components/thread-bot-picker";
import { HarnessSwitchMarker } from "./components/harness-switch-marker";
import { EarlierSegmentsAboveMessage } from "./components/earlier-segments";
import { HarnessSwitchOverlay, requestHarnessSwitch, useHarnessSwitchActionData } from "./components/harness-switch";
import { BrainOverlay } from "./components/brain-dialog";
import { switchBlockCopy } from "./lib/harness-copy";
import { useCompactViewport } from "./hooks/use-compact";

/** BB's Home sidebar: bots with their threads inline, and every other thread in the same list. */
function HomeSidebar({ activeThreadId, activeProjectId, isCompactViewport, onNavigate }: PluginThreadListProps) {
  // BB also flags coarse pointers. Phone row metrics are for phone widths only, so a wide touch screen keeps the desktop rows.
  const narrow = useCompactViewport();
  return <BotsList activeThreadId={activeThreadId} activeProjectId={activeProjectId} compact={isCompactViewport && narrow} onNavigate={onNavigate} />;
}

export default definePluginApp((app) => {
  // The menu action is the assignment picker; the header action shows the current
  // bot and opens the Info tab because BB's replacement action API no longer
  // renders plugin-owned select controls inside the header itself.
  app.slots.experimental_threadAction({
    id: "thread-bot", title: "Bot", icon: "Bot", group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: ({ threadIds }) => useThreadBotActionData(threadIds),
    item({ thread, data }) {
      const value = data.entries[thread.id];
      if (!value) return null;
      const current = value.bots.find((bot) => bot.id === value.botId) ?? null;
      const visible = value.bots.filter((bot) => !bot.hidden || bot.id === value.botId);
      const hidden = value.bots.filter((bot) => bot.hidden && bot.id !== value.botId);
      return {
        label: "Bot", detail: current ? current.name : value.detached ? "No bot (detached)" : "No bot", icon: "Bot", disabled: data.pending.has(thread.id),
        choices: {
          heading: "Assign bot",
          hint: current && !value.explicit ? "Inherited from the parent conversation." : value.detached ? "Inheritance is off until a bot is chosen." : undefined,
          items: [
            { id: NO_BOT_THREAD_CHOICE, label: "No bot", selected: value.botId === null },
            ...visible.map((bot) => ({ id: bot.id, label: bot.role ? `${bot.name} — ${bot.role}` : bot.name, selected: bot.id === value.botId })),
            ...hidden.map((bot) => ({ id: bot.id, label: `${bot.name} (hidden)`, selected: bot.id === value.botId })),
          ],
        },
        run: async ({ value: picked }) => {
          if (picked !== undefined) await data.choose(thread.id, picked === NO_BOT_THREAD_CHOICE ? null : picked);
        },
      };
    },
  });
  app.slots.experimental_threadAction({
    id: "thread-bot-header", title: "Bot", icon: "Bot", group: experimental_THREAD_ACTION_GROUPS.organize, placement: "header",
    useData: ({ threadIds }) => useThreadBotActionData(threadIds),
    item({ thread, data, experimental_panel }) {
      const value = data.entries[thread.id];
      if (!value) return { label: "Bot", detail: "Loading…", icon: "Bot", disabled: true, run: () => {} };
      const current = value.bots.find((bot) => bot.id === value.botId) ?? null;
      return {
        label: current ? `Bot: ${current.name}` : "No bot",
        detail: "Open Info to change",
        icon: "Bot",
        disabled: data.pending.has(thread.id),
        run: () => { openThreadInfoPanel(experimental_panel); },
      };
    },
  });
  app.slots.experimental_threadAction({
    id: "harness-switch", title: "Switch harness", icon: "ArrowLeftRight", group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: ({ threadIds }) => useHarnessSwitchActionData(threadIds),
    item({ thread, data }) {
      const context = data.entries[thread.id];
      if (!context) return null;
      return {
        label: "Switch harness…",
        detail: context.canSwitch ? undefined : switchBlockCopy(context.switchBlock),
        icon: "ArrowLeftRight",
        disabled: !context.canSwitch,
        run: () => { requestHarnessSwitch(thread.id); },
      };
    },
  });
  app.slots.experimental_threadHeaderRow({ id: "harness-switch-marker", order: 0, component: HarnessSwitchMarker });
  // A bot has one conversation: its earlier segments render above the newest segment's first message.
  app.slots.experimental_messageMetadata({ id: "earlier-segments", placement: "above", component: EarlierSegmentsAboveMessage });
  app.slots.experimental_appOverlay({ id: "harness-switch-dialog", component: HarnessSwitchOverlay });
  app.slots.experimental_appOverlay({ id: "brain-dialog", component: BrainOverlay });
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
