// Shared between server.ts, host.ts and app.tsx. Throwaway spike code (BOT-37).
import { z } from "zod";

export const PLUGIN_ID = "bot37-switch";
export const PROVIDER_ID = "bot37-switch";
/** Composite model ids are `<harness>::<native model id>`. */
export const MODEL_SEPARATOR = "::";

export const HARNESSES = ["claude", "codex", "devin"] as const;
export type Harness = (typeof HARNESSES)[number];

export type HarnessSpec = {
  label: string;
  acpLaunchSpec: { displayName: string; command: string; args: string[]; env: Record<string, string> };
  acpDialect: string;
};

/** Launch facts for each harness. Every command is on the dev instance's PATH. */
export const HARNESS_SPECS: Record<Harness, HarnessSpec> = {
  claude: {
    label: "Claude Code",
    acpLaunchSpec: { displayName: "Claude Code", command: "claude-agent-acp", args: [], env: {} },
    acpDialect: "acp",
  },
  codex: {
    label: "Codex",
    acpLaunchSpec: { displayName: "Codex", command: "codex-acp", args: [], env: {} },
    acpDialect: "acp",
  },
  devin: {
    label: "Devin",
    acpLaunchSpec: {
      displayName: "Devin",
      command: "devin",
      args: ["acp", "--process-model", "in-process"],
      env: {},
    },
    acpDialect: "acp",
  },
};

export function splitModel(model: string | undefined | null): { harness: Harness; native: string } | null {
  if (!model) return null;
  const at = model.indexOf(MODEL_SEPARATOR);
  if (at < 0) return null;
  const harness = model.slice(0, at) as Harness;
  if (!HARNESSES.includes(harness)) return null;
  return { harness, native: model.slice(at + MODEL_SEPARATOR.length) };
}

export const switchRecordSchema = z.object({
  /** Host clock, ms, when the bridge took the turn that switched. */
  at: z.number(),
  clientRequestId: z.string(),
  /** The switching message's text, whitespace collapsed, first 200 characters (BB's outline preview). */
  userPreview: z.string().optional(),
  fromHarness: z.string(),
  fromLabel: z.string(),
  toHarness: z.string(),
  toLabel: z.string(),
  /** "Switched to Codex · GPT-6.2 Sol" */
  text: z.string(),
  /** Characters of carried context sent to the new session (agent-only). */
  noteChars: z.number(),
});
export type SwitchRecord = z.infer<typeof switchRecordSchema>;
export const switchesStateSchema = z.object({ switches: z.array(switchRecordSchema).max(200) });
export type SwitchesState = z.infer<typeof switchesStateSchema>;
export const switchItemSchema = switchRecordSchema;
