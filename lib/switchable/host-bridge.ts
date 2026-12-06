// Wires the switchable bridge to the real process: the stock ACP bridge, stdout, and
// atomic 0600 state files in the plugin's data dir.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge as acp } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { createSwitchableBridge } from "./bridge";
import { filePersistence, STATE_MODE } from "./persistence";
import { takeRoutingEnv, takeSwitchEnv } from "./env";
import { installStdoutTap } from "./stdout-tap";

let bridge: ReturnType<typeof createSwitchableBridge> | null = null;
const early: string[] = [];

export const switchableProviderBridge = experimental_defineProviderBridge({
  start({ dataDir, pluginId }) {
    const dir = join(dataDir, "switchable");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = (message: string) => {
      try { appendFileSync(join(dir, "bridge.log"), `${new Date().toISOString()} ${message}\n`, { mode: STATE_MODE }); } catch { /* logging never fails the bridge */ }
    };
    // Children inherit the bridge's environment; prefixed pool vars must reach only their own harness.
    const processSwitchEnv = takeSwitchEnv(process.env);
    // Harness sign-in and pool routing too: each child gets back only its own harness's.
    const processRoutingEnv = takeRoutingEnv(process.env);
    let current: ReturnType<typeof createSwitchableBridge> | null = null;
    const tap = installStdoutTap(process.stdout, (line) => current ? current.onOutputLine(line) : [line], (error) => { log(`output transform failed: ${String(error)}`); });
    current = createSwitchableBridge({ inner: acp, emit: (line) => { tap.emit(line); }, persistence: filePersistence(dir), log, pluginId, processSwitchEnv, processRoutingEnv });
    bridge = current;
    log("bridge started");
    for (const line of early.splice(0)) void current.handleLine(line);
  },
  handleLine(line) {
    if (!bridge) { early.push(line); return; }
    void bridge.handleLine(line);
  },
  onClose: () => acp.onClose?.(),
  onSigterm: () => acp.onSigterm?.(),
  onSigint: () => acp.onSigint?.(),
});
