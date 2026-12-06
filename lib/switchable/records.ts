import { z } from "zod";

/** Extension kinds the provider declares; BB namespaces them as `<pluginId>/<kind>`. */
export const SWITCHES_KIND = "switches";
export const switchesExtensionKind = (pluginId: string) => `${pluginId}/${SWITCHES_KIND}`;
export const SWITCHES_MAX = 200;

export const switchRecordSchema = z.object({
  /** Host clock, ms, when the bridge took the turn that switched. */
  at: z.number(),
  clientRequestId: z.string(),
  /** The switching message's text, whitespace collapsed, first 200 characters (BB's outline preview). */
  userPreview: z.string().optional(),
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
export const switchesStateSchema = z.object({ switches: z.array(switchRecordSchema).max(SWITCHES_MAX) });
export type SwitchesState = z.infer<typeof switchesStateSchema>;
