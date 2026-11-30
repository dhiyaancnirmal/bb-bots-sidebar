import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { openQuickAddOverlay, QuickAddOverlay } from "./quick-add-overlay";
import { TasksPage } from "./tasks-page";

export const TASKS_NAV_PANEL_ID = "tasks";
export const QUICK_ADD_OVERLAY_ID = "quick-add";
export const QUICK_ADD_COMMAND_ID = "quick-add-task";

/**
 * Coordinator wiring seam for BOT-27. app.tsx stays owned by the integrator;
 * calling this once registers the additive Tasks page, overlay, and palette command.
 * Bare C remains page-scoped in TasksPage because SDK 0.6.157 has no pluginPage
 * bare-key command scope; the global command uses a modified, rebindable shortcut.
 */
export function registerTasksAndQuickAdd(app: PluginAppBuilder) {
  app.slots.navPanel({
    id: TASKS_NAV_PANEL_ID,
    title: "Tasks",
    icon: "CheckSquare",
    path: "tasks",
    component: TasksPage,
  });
  app.slots.experimental_appOverlay({ id: QUICK_ADD_OVERLAY_ID, component: QuickAddOverlay });
  app.commands.register({
    id: QUICK_ADD_COMMAND_ID,
    title: "Bots: quick add task",
    defaultShortcut: { key: "k", mod: true, alt: true },
    run: () => openQuickAddOverlay(),
  });
}
