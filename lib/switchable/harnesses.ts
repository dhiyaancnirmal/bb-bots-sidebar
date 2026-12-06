// The bots-switchable provider: one BB provider whose threads never change provider in
// BB's eyes, while its bridge drives Claude Code, Codex, Antigravity or Devin underneath
// over ACP. The harness is chosen by the model: the picker lists `<harness>::<model>`.
// Shared by server.ts (registration), host.ts (bridge) and the app (rail, divider).

export const SWITCHABLE_PROVIDER_ID = "bots-switchable";
/** Composite model ids are `<harness>::<native model id>`. */
export const MODEL_SEPARATOR = "::";

export const HARNESSES = ["claude", "codex", "antigravity", "devin"] as const;
export type Harness = (typeof HARNESSES)[number];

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
   * The unified-pool launcher for this harness. It keeps the pool's machine token out of the
   * agent's environment, so the bridge launches it instead of the bare CLI whenever pooled
   * routing reaches this child. Claude Code and Codex read their pooled env directly.
   */
  pooledCommand?: string;
  /** An env var only present when unified-pool routes this harness. */
  pooledMarker?: string;
};

/** Launch facts for each harness. Commands resolve on the host's PATH; settings can override them. */
export const HARNESS_SPECS: Readonly<Record<Harness, HarnessSpec>> = {
  claude: {
    label: "Claude Code",
    nativeProviderId: "claude-code",
    acpLaunchSpec: { displayName: "Claude Code", command: "claude-agent-acp", args: [], env: {} },
    acpDialect: "acp",
  },
  codex: {
    label: "Codex",
    nativeProviderId: "codex",
    acpLaunchSpec: { displayName: "Codex", command: "codex-acp", args: [], env: {} },
    acpDialect: "acp",
  },
  antigravity: {
    label: "Antigravity",
    nativeProviderId: "acp-antigravity",
    // BB's own acp-antigravity launch: `agy acp` with the antigravity dialect.
    acpLaunchSpec: {
      displayName: "Antigravity", command: "agy", args: ["acp"], env: {},
      permissionCli: { full: ["--dangerously-skip-permissions"], insertAfterArgs: 1 },
    },
    acpDialect: "antigravity",
    pooledCommand: "agy-pool",
    pooledMarker: "BB_UNIFIED_POOL_ANTIGRAVITY_URL",
  },
  devin: {
    label: "Devin",
    nativeProviderId: "acp-devin",
    acpLaunchSpec: { displayName: "Devin", command: "devin", args: ["acp", "--process-model", "in-process"], env: {} },
    acpDialect: "acp",
    pooledCommand: "devin-pool",
    pooledMarker: "BB_UNIFIED_POOL_DEVIN_URL",
  },
};

export function isHarness(value: unknown): value is Harness {
  return typeof value === "string" && (HARNESSES as readonly string[]).includes(value);
}

export function splitModel(model: string | undefined | null): { harness: Harness; native: string } | null {
  if (!model) return null;
  const at = model.indexOf(MODEL_SEPARATOR);
  if (at <= 0) return null;
  const harness = model.slice(0, at);
  const native = model.slice(at + MODEL_SEPARATOR.length);
  if (!isHarness(harness) || !native) return null;
  return { harness, native };
}

export function joinModel(harness: Harness, native: string): string {
  return `${harness}${MODEL_SEPARATOR}${native}`;
}

/** The harness a stock provider id runs, if it is one of the four. */
export function harnessForProvider(providerId: string): Harness | null {
  for (const harness of HARNESSES) if (HARNESS_SPECS[harness].nativeProviderId === providerId) return harness;
  return null;
}

/** The harness an execution runs on, whether native (`codex`) or switchable (`codex::gpt-6.2-sol`). */
export function harnessOf(execution: { providerId: string; model: string | null | undefined }): Harness | null {
  if (execution.providerId === SWITCHABLE_PROVIDER_ID) return splitModel(execution.model)?.harness ?? null;
  return harnessForProvider(execution.providerId);
}

/** "Codex · GPT-6.2 Sol" from a picker display name or a bare native id. */
export function harnessModelLabel(harness: Harness, nativeName: string): string {
  const name = harness === "codex" && /^\d/.test(nativeName) ? `GPT-${nativeName}` : nativeName;
  return `${HARNESS_SPECS[harness].label} · ${name}`;
}
