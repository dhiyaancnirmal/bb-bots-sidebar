// Registers bots-switchable: one BB provider, four harnesses underneath (see lib/switchable/bridge.ts).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, joinModel, type AcpLaunch, type Harness } from "./harnesses";
import { SWITCHES_KIND, switchesStateSchema } from "./records";

export const COMMAND_SETTING: Readonly<Record<Harness, string>> = {
  claude: "switchableClaudeCommand",
  codex: "switchableCodexCommand",
  antigravity: "switchableAntigravityCommand",
  devin: "switchableDevinCommand",
};

/** Settings shape for bb.settings.define: one optional ACP command override per harness. */
export function switchableSettings() {
  return Object.fromEntries(HARNESSES.map((harness) => [COMMAND_SETTING[harness], {
    type: "string" as const,
    label: `Switchable: ${HARNESS_SPECS[harness].label} ACP command`,
    description: `Command and arguments that start ${HARNESS_SPECS[harness].label} over ACP in switchable conversations. Empty uses "${[HARNESS_SPECS[harness].acpLaunchSpec.command, ...HARNESS_SPECS[harness].acpLaunchSpec.args].join(" ")}".`,
    default: "",
  }]));
}

/** "devin acp --flag" → a launch; blank or malformed values keep the built-in launch. */
export function parseCommandOverride(harness: Harness, value: unknown): AcpLaunch {
  const base = HARNESS_SPECS[harness].acpLaunchSpec;
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return base;
  const [command, ...args] = value.trim().split(/\s+/);
  return { ...base, command: command!, args, env: {} };
}

export function harnessBridgeOptions(settings: Readonly<Record<string, unknown>> = {}) {
  return Object.fromEntries(HARNESSES.map((harness) => {
    const launch = parseCommandOverride(harness, settings[COMMAND_SETTING[harness]]);
    return [harness, { acpLaunchSpec: { ...launch }, acpDialect: HARNESS_SPECS[harness].acpDialect }];
  }));
}

function fallbackModel(harness: Harness, native: string, displayName: string, isDefault: boolean) {
  return {
    id: joinModel(harness, native),
    displayName: `${HARNESS_SPECS[harness].label} · ${displayName}`,
    description: displayName,
    supportedReasoningEfforts: [
      { reasoningEffort: "low" as const, description: "Low" },
      { reasoningEffort: "medium" as const, description: "Medium" },
      { reasoningEffort: "high" as const, description: "High" },
    ],
    defaultReasoningEffort: "medium" as const,
    isDefault,
  };
}

/** The command settings only, for comparing two settings snapshots. */
export function commandSettings(settings: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(HARNESSES.map((harness) => settings[COMMAND_SETTING[harness]] ?? ""));
}

/**
 * Registers bots-switchable with launches resolved from `settings`. Sessionless requests (model
 * discovery, health) carry only the declaration's bridge options, and sessions carry
 * deriveProviderOptions: both come from harnessBridgeOptions over the same settings, so all three
 * launch the same command. Call again (after disposing) when a command setting changes.
 */
export function registerSwitchableProvider(bb: BbPluginApi, settings: Readonly<Record<string, unknown>> = {}) {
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
    models: {
      scope: "host",
      fallback: [
        fallbackModel("claude", "default", "default", true),
        fallbackModel("codex", "default", "default", false),
        fallbackModel("antigravity", "default", "default", false),
        fallbackModel("devin", "default", "default", false),
      ],
    },
    extensionKinds: { [SWITCHES_KIND]: { state: switchesStateSchema } },
    deriveProviderOptions(context) {
      return { harnesses: harnessBridgeOptions(context.settings) };
    },
  });
}
