import { useEffect } from "react";
import { useRpc, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../contract";

// A footer action's callback is not a React component, so an always-mounted
// overlay hands it the RPC client.
let rpc: ReturnType<typeof useRpc<typeof rpcContract>> | null = null;

function RpcBridge() {
  const client = useRpc<typeof rpcContract>();
  useEffect(() => {
    rpc = client;
    return () => { if (rpc === client) rpc = null; };
  }, [client]);
  return null;
}

/** A sidebar footer button that switches the sidebar between this plugin's Home list and Cursor Sidebar. */
export function registerSidebarToggle(app: PluginAppBuilder) {
  app.slots.experimental_appOverlay({ id: "rpc-bridge", component: RpcBridge });
  app.experimental_sidebarFooter.register({
    kind: "action",
    id: "toggle-bots",
    label: "Toggle Bots sidebar",
    icon: "Bot",
    onActivate: () => {
      if (rpc === null) return;
      rpc.call("sidebar_toggle", null).catch((error: unknown) => {
        toast.error(`Couldn't switch the sidebar: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  });
}
