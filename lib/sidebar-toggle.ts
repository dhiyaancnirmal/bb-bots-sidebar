import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** The server-synced preference that picks the sidebar's thread list. */
export const THREAD_LIST_KEY = "sidebar.threadListProvider";
/** This plugin's own Home thread list (`bot-projects` in app.tsx). */
export const BOTS_LIST = "bots-sidebar/bot-projects";
export const CURSOR_LIST = "cursor-sidebar/cursor-sidebar";

/** The list to switch to. Anything but Cursor Sidebar counts as Bots, including `__automatic__`, which resolves to Bots when both are installed. */
export function nextThreadList(current: string): string {
  return current === CURSOR_LIST ? BOTS_LIST : CURSOR_LIST;
}

type UiPreferences = Pick<BbPluginApi["sdk"]["system"]["uiPreferences"], "list" | "set">;

/** Flips the sidebar between the two lists. The expected revision makes a concurrent change fail instead of being overwritten. */
export async function toggleThreadList(preferences: UiPreferences): Promise<{ threadList: string }> {
  const current = (await preferences.list()).preferences[THREAD_LIST_KEY];
  const threadList = nextThreadList(String(current.value));
  await preferences.set({ key: THREAD_LIST_KEY, value: threadList, expectedRevision: current.revision });
  return { threadList };
}
