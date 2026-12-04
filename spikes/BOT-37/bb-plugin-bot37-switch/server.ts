// BOT-37 spike: one provider whose threads never change provider in BB's eyes,
// while the bridge drives Claude Code, Codex or Devin underneath over ACP.
// The harness is chosen by the model: the picker lists `<harness>::<model>`.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HARNESS_SPECS, PROVIDER_ID, switchItemSchema, switchesStateSchema } from "./contract.js";

export default function plugin(bb: BbPluginApi) {
  bb.settings.define({
    markerRow: {
      type: "boolean",
      label: "Also emit the switch as a timeline item",
      description: "Spike option: compare BB's host-rendered extension row with the message-metadata marker.",
      default: false,
    },
  });

  const fallback = (id: string, displayName: string, isDefault: boolean) => ({
    id,
    displayName,
    description: displayName,
    supportedReasoningEfforts: [{ reasoningEffort: "medium" as const, description: "Medium" }],
    defaultReasoningEffort: "medium" as const,
    isDefault,
  });

  bb.providers.register({
    id: PROVIDER_ID,
    displayName: "Switchable (BOT-37)",
    icon: "Repeat",
    strings: {
      signInHint: "Sign in to Claude Code, Codex and Devin on the machine.",
      expiredHint: "A harness login expired. Sign in to it on the machine, then reload.",
      installUrl: "https://agentclientprotocol.com",
    },
    experimental_bridgeOptions: { harnesses: HARNESS_SPECS },
    maintenance: { health: false, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    composerActions: [],
    completedTurnDisplay: "flat",
    models: {
      scope: "host",
      fallback: [
        fallback("claude::default", "Claude Code · default", true),
        fallback("codex::default", "Codex · default", false),
        fallback("devin::default", "Devin · default", false),
      ],
    },
    extensionKinds: {
      switches: { state: switchesStateSchema },
      switch: { item: switchItemSchema },
    },
    deriveProviderOptions(context) {
      return { markerRow: context.settings.markerRow === true };
    },
  });
}
