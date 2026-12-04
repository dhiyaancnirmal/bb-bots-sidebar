// BOT-39: an embedded ThreadChat page (/plugins/bot39-probe/embedded/<threadId>), to check
// that other plugins' messageMetadata lines mount in an embedded chat too.
import { definePluginApp, ThreadChat } from "@get-bb/plugin-sdk/app";
function Embedded({ subPath }: { subPath: string }) {
  const threadId = subPath.split("/").filter(Boolean)[0] ?? "";
  return <div style={{ height: "100%", overflowY: "auto" }}>{threadId ? <ThreadChat threadId={threadId} variant="timeline" layout="document" /> : null}</div>;
}
export default definePluginApp((app) => {
  app.slots.navPanel({ id: "embedded", title: "BOT-39 embedded chat", icon: "Layers", path: "embedded", component: Embedded });
});
