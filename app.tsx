import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_THREAD_INFO_SECTION_GROUPS,
} from "@get-bb/plugin-sdk/app";
import type { PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { BotsList } from "./components/ob/sidebar";
import { registerSidebarToggle } from "./components/sidebar-toggle";
import { NO_BOT_THREAD_CHOICE, openThreadInfoPanel, ThreadBotInfoRow, ThreadBotPromptSection, useThreadBotActionData } from "./components/thread-bot-picker";
import { headerIconRegistrations, NO_BOT_HEADER_ICON, useThreadBotHeaderIcons } from "./components/thread-bot-header-icon";
import { PluginMessageLabelLine } from "./components/plugin-message-label";
import { HarnessSwitchMarker } from "./components/harness-switch-marker";
import { HarnessSwitchOverlay, useHarnessSwitchActionData } from "./components/harness-switch";
import { ProviderRailOverlay, requestProviderRail } from "./components/provider-rail";
import { SwitchDivider } from "./components/switch-divider";
import { CheckBackLine } from "./components/check-back-line";
import { switchBlockCopy } from "./lib/harness-copy";
import { useCompactViewport } from "./hooks/use-compact";
import { BotQuestionsBannerDetails, BotQuestionsBannerSummary, BotQuestionsSection, useBotQuestionsVisible } from "./components/bot-questions";
import { TeamPanel } from "./components/team-panel";

/** BB's Home sidebar: bots with their threads inline, and every other thread in the same list. */
function HomeSidebar({ activeThreadId, activeProjectId, isCompactViewport, onNavigate }: PluginThreadListProps) {
  // BB also flags coarse pointers. Phone row metrics are for phone widths only, so a wide touch screen keeps the desktop rows.
  const narrow = useCompactViewport();
  return <BotsList activeThreadId={activeThreadId} activeProjectId={activeProjectId} compact={isCompactViewport && narrow} onNavigate={onNavigate} />;
}

export default definePluginApp((app) => {
  // The menu action is the assignment picker. The header action is the bot's avatar and name, and opens
  // the Info tab: BB leaves header actions with `choices` out of the header, and takes only an icon name,
  // so the avatar comes from a pool of registered icons (see thread-bot-header-icon).
  for (const icon of headerIconRegistrations) app.experimental_icons.register(icon);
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
    useData: ({ threadIds }) => useThreadBotHeaderIcons(threadIds, useThreadBotActionData(threadIds)),
    item({ thread, data, panel }) {
      const value = data.entries[thread.id];
      if (!value) return { label: "Bot", detail: "Loading…", icon: "Bot", disabled: true, run: () => {} };
      const current = value.bots.find((bot) => bot.id === value.botId) ?? null;
      return {
        label: current ? current.name : "No bot",
        detail: current ? "Bot. Open Info to change" : "Open Info to assign a bot",
        icon: current ? data.icons[thread.id] ?? "Bot" : NO_BOT_HEADER_ICON,
        disabled: data.pending.has(thread.id),
        run: () => { openThreadInfoPanel(panel); },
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
        run: () => { requestProviderRail(thread.id); },
      };
    },
  });
  app.slots.experimental_messageMetadata({ id: "plugin-message-label", placement: "above", component: PluginMessageLabelLine });
  app.slots.experimental_messageMetadata({ id: "switch-divider", placement: "above", component: SwitchDivider });
  // Always visible (the action row hides until hover): the bot said it will check back, and when.
  app.slots.experimental_messageMetadata({ id: "check-back", placement: "above", component: CheckBackLine });
  app.slots.experimental_threadHeaderRow({ id: "harness-switch-marker", order: 0, component: HarnessSwitchMarker });
  app.slots.experimental_appOverlay({ id: "harness-switch-dialog", component: HarnessSwitchOverlay });
  app.slots.experimental_appOverlay({ id: "provider-rail", component: ProviderRailOverlay });
  // ⌘⇧H (Ctrl+Shift+H elsewhere; H for harness): the Provider Rail for the thread in view. Bot conversations only;
  // on any other thread the rail closes itself because it has no bot context.
  app.commands.register({
    id: "provider-rail", title: "Bots: Switch harness or model",
    // Not ⌘⇧M: BB core binds that to "Toggle model picker" and drops a conflicting plugin default.
    defaultShortcut: { key: "h", mod: true, shift: true },
    isAvailable: ({ threadId }) => Boolean(threadId),
    run: ({ threadId }) => { if (threadId) requestProviderRail(threadId); },
  });
  app.slots.experimental_threadInfoRow({ id: "thread-bot", group: experimental_THREAD_INFO_ROW_GROUPS.thread, component: ThreadBotInfoRow });
  // "0_bot" sorts before bb's own sections, so it sits right below the details rows.
  app.slots.experimental_threadInfoSection({ id: "thread-bot-prompt", group: "0_bot", component: ThreadBotPromptSection });
  // The Questions panel: every decision the bot is waiting on, answered in one go. In the context card it
  // sits right under Child threads (bb's "related" sections); narrow panes get a pill in the context row,
  // and phones reach it in the Info tab. It renders nothing unless the bot is waiting on Dhiyaan.
  app.slots.experimental_threadContextItem({
    id: "bot-questions", title: "Bot questions", group: experimental_THREAD_INFO_SECTION_GROUPS.related, order: 1000,
    card: { section: BotQuestionsSection },
    banner: { summary: BotQuestionsBannerSummary, details: BotQuestionsBannerDetails, useVisible: useBotQuestionsVisible },
  });
  app.slots.experimental_threadInfoSection({ id: "bot-questions-info", group: experimental_THREAD_INFO_SECTION_GROUPS.related, order: 1000, component: BotQuestionsSection });
  app.slots.experimental_threadList({
    id: "bot-projects",
    title: "Bots Sidebar",
    description: "Bots with their conversations inline, next to every other thread.",
    component: HomeSidebar,
  });
  registerSidebarToggle(app);
  // Wave 5: a calm board of what the bots and their workers are doing, and the shared team files.
  app.slots.navPanel({ id: "team", title: "Team", icon: "Users", path: "team", component: TeamPanel });
});
