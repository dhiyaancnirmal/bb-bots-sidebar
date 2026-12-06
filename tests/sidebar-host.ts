import { renderSlot as renderSdkSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";

// The SDK deliberately doesn't emulate BB's registered thread actions. Supply
// explicit test doubles; lifecycle tests control the resulting sidebar snapshot.
export function renderSlot<Props extends object>(registration: { component: React.ComponentType<Props> }, props: Props, options: RenderSlotOptions = {}) {
  const nativeActionCalls: Array<{ key: string; threadId: string }> = [];
  const slot = renderSdkSlot(registration, props, {
    ...options,
    sdk: { ...options.sdk, providers: {
      // The Provider Rail lists catalogs; an empty one unless a test supplies models.
      models: async () => ({ models: [], selectedOnlyModels: [], modelLoadError: null }) as never,
      ...options.sdk?.providers,
    }, threads: {
      update: async ({ threadId, title }) => makeThreadResponse({ id: threadId, ...(title !== undefined ? { title } : {}) }),
      ...options.sdk?.threads,
    } },
    threadActions: options.threadActions ?? ((thread, { requestRename }) => [
      { key: "bb--core/rename", pluginId: "bb--core", group: "settings", action: { label: "Rename…", icon: "Pencil", run: async () => requestRename(thread.id) } },
      ...[
        ["open-in-split", "Open in split"],
        [(thread as { isUnread?: boolean }).isUnread ? "mark-read" : "mark-unread", (thread as { isUnread?: boolean }).isUnread ? "Mark as read" : "Mark as unread"],
        ["archive", "Archive conversation"],
      ].map(([id, label]) => ({
        key: `bb--core/${id}`, pluginId: "bb--core", group: "lifecycle",
        action: { label: label!, icon: "Archive" as const, run: async () => { nativeActionCalls.push({ key: `bb--core/${id}`, threadId: thread.id }); } },
      })),
    ]),
  });
  return Object.assign(slot, { nativeActionCalls });
}
