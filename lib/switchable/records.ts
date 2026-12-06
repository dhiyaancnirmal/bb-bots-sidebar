// The bridge's record of each switch it made, published as thread extension state for the inline
// divider and the header pill.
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
const activeSchema = z.object({ harness: z.string(), model: z.string(), label: z.string() });
export const switchesStateSchema = z.object({ switches: z.array(switchRecordSchema).max(SWITCHES_MAX), active: activeSchema.optional() });

/** BB's outline preview: whitespace collapsed, first 200 characters. */
export const outlinePreview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

/** The browser side of the bridge's messageKey: first 16 hex of SHA-256 over the outline preview. */
export async function previewDigest(preview: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(outlinePreview(preview))));
  return Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Which user message a switch record sits above. The bridge never sees BB's message ids, so a
 * record carries a digest of the message's outline preview (never the text) and matches the message
 * whose preview digests the same, created no more than ten minutes before the bridge took the turn
 * (queued messages wait). A record without a key falls back to the nearest time.
 */
export function switchFor(switches: readonly SwitchRecord[], createdAt: number, key: string | null): SwitchRecord | null {
  let best: SwitchRecord | null = null;
  for (const record of switches) {
    const lag = record.at - createdAt;
    const matches = (record.messageKey ?? "") === "" ? lag >= -5_000 && lag <= 15_000 : record.messageKey === key && lag >= -2_000 && lag <= 600_000;
    if (matches && (!best || Math.abs(lag) < Math.abs(best.at - createdAt))) best = record;
  }
  return best;
}
