// The bots-switchable provider: one BB provider whose threads never change provider in
// BB's eyes, while its bridge drives Claude Code, Codex, Antigravity or Devin underneath
// over ACP. The harness is chosen by the model: the picker lists `<harness>::<model>`.
// Shared by server.ts (registration), host.ts (bridge) and the app (rail, divider).
import { z } from "zod";
import type { SwitchBlock } from "../../contract";

export const SWITCHABLE_PROVIDER_ID = "bots-switchable";
/** Composite model ids are `<harness>::<native model id>`. */
const MODEL_SEPARATOR = "::";

export const HARNESSES = ["claude", "codex", "antigravity", "devin"] as const;
export const harnessSchema = z.enum(HARNESSES);
export type Harness = z.infer<typeof harnessSchema>;
export const parseHarness = (value: unknown): Harness | null => harnessSchema.safeParse(value).data ?? null;
/** One value per harness, in rail order. */
export const byHarness = <T>(value: (harness: Harness) => T): Record<Harness, T> =>
  ({ claude: value("claude"), codex: value("codex"), antigravity: value("antigravity"), devin: value("devin") });

export type AcpLaunch = {
  displayName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  permissionCli?: { full?: string[]; insertAfterArgs?: number };
};

export type HarnessSpec = {
  label: string;
  /** The stock BB provider that runs this harness natively (Path B). */
  nativeProviderId: string;
  acpLaunchSpec: AcpLaunch;
  acpDialect: string;
  /**
   * The unified-pool launcher for this harness, and the env var only present when unified-pool
   * routes it. The launcher keeps the pool's machine token out of the agent's environment, so the
   * bridge launches it instead of the bare CLI whenever pooled routing reaches this child. Claude
   * Code and Codex read their pooled env directly.
   */
  pooled?: { command: string; marker: string };
};

const launch = (displayName: string, command: string, args: string[] = []): AcpLaunch => ({ displayName, command, args, env: {} });

/** Launch facts for each harness. Commands resolve on the host's PATH; settings can override them. */
export const HARNESS_SPECS: Readonly<Record<Harness, HarnessSpec>> = {
  claude: { label: "Claude Code", nativeProviderId: "claude-code", acpLaunchSpec: launch("Claude Code", "claude-agent-acp"), acpDialect: "acp" },
  codex: { label: "Codex", nativeProviderId: "codex", acpLaunchSpec: launch("Codex", "codex-acp"), acpDialect: "acp" },
  antigravity: {
    label: "Antigravity",
    nativeProviderId: "acp-antigravity",
    // BB's own acp-antigravity launch: `agy acp` with the antigravity dialect.
    acpLaunchSpec: { ...launch("Antigravity", "agy", ["acp"]), permissionCli: { full: ["--dangerously-skip-permissions"], insertAfterArgs: 1 } },
    acpDialect: "antigravity",
    pooled: { command: "agy-pool", marker: "BB_UNIFIED_POOL_ANTIGRAVITY_URL" },
  },
  devin: {
    label: "Devin",
    nativeProviderId: "acp-devin",
    acpLaunchSpec: launch("Devin", "devin", ["acp", "--process-model", "in-process"]),
    acpDialect: "acp",
    pooled: { command: "devin-pool", marker: "BB_UNIFIED_POOL_DEVIN_URL" },
  },
};

export function splitModel(model: unknown): { harness: Harness; native: string } | null {
  if (typeof model !== "string") return null;
  const at = model.indexOf(MODEL_SEPARATOR);
  const harness = parseHarness(model.slice(0, at));
  const native = model.slice(at + MODEL_SEPARATOR.length);
  return at > 0 && harness !== null && native !== "" ? { harness, native } : null;
}

export const joinModel = (harness: Harness, native: string) => `${harness}${MODEL_SEPARATOR}${native}`;

/** The harness a stock provider id runs, if it is one of the four. */
export const harnessForProvider = (providerId: string): Harness | null =>
  HARNESSES.find((harness) => HARNESS_SPECS[harness].nativeProviderId === providerId) ?? null;

/** The harness an execution runs on, whether native (`codex`) or switchable (`codex::gpt-6.2-sol`). */
export function harnessOf(execution: { providerId: string; model: string | null | undefined }): Harness | null {
  return execution.providerId === SWITCHABLE_PROVIDER_ID ? splitModel(execution.model)?.harness ?? null : harnessForProvider(execution.providerId);
}

/** "Codex · GPT-6.2 Sol" from a picker display name or a bare native id. */
export function harnessModelLabel(harness: Harness, nativeName: string): string {
  return `${HARNESS_SPECS[harness].label} · ${harness === "codex" && /^\d/.test(nativeName) ? `GPT-${nativeName}` : nativeName}`;
}

/** A catalog name without the `<Harness> · ` the switchable catalog puts in front. */
export function withoutHarnessPrefix(name: string, harness: Harness): string {
  const prefix = `${HARNESS_SPECS[harness].label} · `;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** The harness a provider id stands for, as people say it: "Claude Code", "Codex". */
export function harnessName(providerId: string): string {
  const harness = harnessForProvider(providerId);
  if (harness !== null) return HARNESS_SPECS[harness].label;
  if (providerId === "devin-cli") return "Devin";
  const words = providerId.replace(/^acp-/, "").split(/[-_]+/).filter((word) => word !== "");
  return words.length === 0 ? providerId : words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** The real reason a harness switch is unavailable. */
export function switchBlockCopy(block: SwitchBlock | null | undefined): string {
  switch (block) {
    case "continued": return "Already continued in another harness. Open the newer thread to switch again.";
    case "archived": return "Unavailable for an archived conversation.";
    case "no-workspace": return "Unavailable until the conversation has a workspace.";
    case "running": case null: case undefined: return "Unavailable while this conversation is running.";
  }
}
