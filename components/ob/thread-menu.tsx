import { useState } from "react";
import type { ReactElement } from "react";
import { experimental_ThreadActionsContextMenu as ThreadActionsContextMenu, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { RenameConversationDialog } from "../rename-conversation-dialog";

/** BB's own thread actions (archive, pin, rename, …) as the row's context menu. */
export function ThreadMenu({ thread, children, items = [] }: { thread: PluginSidebarThread; children: ReactElement; items?: { label: string; run: () => void }[] | undefined }) {
  const sdk = useSdk();
  const [renaming, setRenaming] = useState(false);
  return <>
    <ThreadActionsContextMenu thread={thread} requestRename={() => setRenaming(true)}
      inline={items.map((item) => ({ key: item.label, group: "00-bots", action: { label: item.label, icon: "MessageCircle", run: item.run } }))}>{children}</ThreadActionsContextMenu>
    {renaming ? <RenameConversationDialog title={thread.title ?? thread.titleFallback ?? "Untitled conversation"} onSave={async (title) => { await sdk.threads.update({ threadId: thread.id, title }); }} onClose={() => setRenaming(false)} /> : null}
  </>;
}
