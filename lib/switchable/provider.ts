// Registers bots-switchable: one BB provider, four harnesses underneath (see lib/switchable/bridge.ts).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, byHarness, joinModel, type AcpLaunch, type Harness } from "./harnesses";
import { SWITCHES_KIND, switchesStateSchema } from "./records";

type Settings = Readonly<Record<string, unknown>>;
/** "switchableClaudeCommand", "switchableCodexCommand", ... */
const commandSetting = (harness: Harness) => `switchable${harness.charAt(0).toUpperCase()}${harness.slice(1)}Command`;

/** Settings shape for bb.settings.define: one optional ACP command override per harness. */
export function switchableSettings() {
  return Object.fromEntries(HARNESSES.map((harness) => {
    const { label, acpLaunchSpec } = HARNESS_SPECS[harness];
    return [commandSetting(harness), {
      type: "string" as const,
      label: `Switchable: ${label} ACP command`,
      description: `Command and arguments that start ${label} over ACP in switchable conversations. Empty uses "${[acpLaunchSpec.command, ...acpLaunchSpec.args].join(" ")}".`,
      default: "",
    }];
  }));
}

/** "devin acp --flag" → a launch; blank or malformed values keep the built-in launch. */
export function parseCommandOverride(harness: Harness, value: unknown): AcpLaunch {
  const base = HARNESS_SPECS[harness].acpLaunchSpec;
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) return base;
  const [command = "", ...args] = value.trim().split(/\s+/);
  return { ...base, command, args, env: {} };
}

export function harnessBridgeOptions(settings: Settings = {}) {
  return byHarness((harness) => ({ acpLaunchSpec: { ...parseCommandOverride(harness, settings[commandSetting(harness)]) }, acpDialect: HARNESS_SPECS[harness].acpDialect }));
}

const fallbackModel = (harness: Harness, isDefault: boolean) => ({
  id: joinModel(harness, "default"),
  displayName: `${HARNESS_SPECS[harness].label} · default`,
  description: "default",
  supportedReasoningEfforts: [
    { reasoningEffort: "low" as const, description: "Low" },
    { reasoningEffort: "medium" as const, description: "Medium" },
    { reasoningEffort: "high" as const, description: "High" },
  ],
  defaultReasoningEffort: "medium" as const,
  isDefault,
});

/**
 * Declares bots-switchable with launches resolved from `settings`. Sessionless requests (model
 * discovery, health) carry only the declaration's bridge options, and sessions carry
 * deriveProviderOptions: both come from harnessBridgeOptions over the same settings, so all three
 * launch the same command.
 */
function declare(bb: BbPluginApi, settings: Settings) {
  return bb.providers.register({
    id: SWITCHABLE_PROVIDER_ID,
    displayName: "Switchable",
    family: "bots",
    icon: "ArrowLeftRight",
    strings: {
      signInHint: "Sign in to Claude Code, Codex, Antigravity and Devin on the machine, or route them through Unified Account Pooler.",
      expiredHint: "A harness sign-in expired. Sign in to it on the machine, then reload.",
      installUrl: "https://agentclientprotocol.com",
    },
    experimental_bridgeOptions: { harnesses: harnessBridgeOptions(settings) },
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    },
    composerActions: [],
    completedTurnDisplay: "flat",
    models: { scope: "host", fallback: HARNESSES.map((harness) => fallbackModel(harness, harness === "claude")) },
    extensionKinds: { [SWITCHES_KIND]: { state: switchesStateSchema } },
    deriveProviderOptions(context) {
      return { harnesses: harnessBridgeOptions(context.settings) };
    },
  });
}

/** Registers bots-switchable, and declares it again whenever a command setting changes. */
export async function registerSwitchableProvider(bb: BbPluginApi, settings: {
  get(): Promise<Settings>;
  onChange(listener: (next: Settings, prev: Settings) => void): void;
}) {
  const commands = (values: Settings) => JSON.stringify(HARNESSES.map((harness) => values[commandSetting(harness)] ?? ""));
  // Model discovery and health use the declaration's launches, so they follow the command settings
  // the same way sessions do.
  let registration = declare(bb, await settings.get().catch(() => ({})));
  settings.onChange((next, prev) => {
    if (commands(next) === commands(prev)) return;
    registration.dispose();
    registration = declare(bb, next);
  });
}
