import { z } from "zod";

/** Extension kinds the provider declares; BB namespaces them as `<pluginId>/<kind>`. */
export const SWITCHES_KIND = "switches";
export const switchesExtensionKind = (pluginId: string) => `${pluginId}/${SWITCHES_KIND}`;
export const SWITCHES_MAX = 200;

export const switchRecordSchema = z.object({
  /** Host clock, ms, when the bridge took the turn that switched. */
  at: z.number(),
  clientRequestId: z.string(),
  /**
   * Which user message the divider sits above: the first 16 hex of the SHA-256 of that message's
   * outline preview (visible text, whitespace collapsed, first 200 characters). The bridge never
   * learns BB's message ids, and the prompt text itself is not kept here.
   */
  messageKey: z.string().optional(),
  fromHarness: z.string(),
  fromModel: z.string().optional(),
  fromLabel: z.string(),
  toHarness: z.string(),
  toModel: z.string().optional(),
  toLabel: z.string(),
  /** "Switched to Codex · GPT-6.2 Sol" */
  text: z.string(),
  /** Characters of carried context sent to the new session (agent-only). */
  noteChars: z.number(),
});
export type SwitchRecord = z.infer<typeof switchRecordSchema>;
/** What the bridge is actually running, which a failed switch leaves different from what BB asked for. */
export const activeSchema = z.object({ harness: z.string(), model: z.string(), label: z.string() });
export type ActiveRun = z.infer<typeof activeSchema>;
export const switchesStateSchema = z.object({ switches: z.array(switchRecordSchema).max(SWITCHES_MAX), active: activeSchema.optional() });
export type SwitchesState = z.infer<typeof switchesStateSchema>;
