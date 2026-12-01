const NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", devin: "Devin", "devin-cli": "Devin" };

/** The harness a provider id stands for, as people say it: "Claude Code", "Codex". */
export function harnessName(providerId: string): string {
  const known = NAMES[providerId];
  if (known) return known;
  return providerId.replace(/^acp-/, "").split(/[-_]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || providerId;
}

export type SwitchBlock = "running" | "continued" | "archived" | "no-workspace";

/** The real reason a harness switch is unavailable. */
export function switchBlockCopy(block: SwitchBlock | null | undefined): string {
  if (block === "continued") return "Already continued in another harness. Open the newer thread to switch again.";
  if (block === "archived") return "Unavailable for an archived conversation.";
  if (block === "no-workspace") return "Unavailable until the conversation has a workspace.";
  return "Unavailable while this conversation is running.";
}
