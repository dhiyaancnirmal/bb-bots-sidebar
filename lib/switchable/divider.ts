// Which user message a bridge switch record sits above. The bridge never sees BB's message ids,
// so a record carries a digest of the message's outline preview (never the text) and matches the
// message whose preview digests the same, created no more than ten minutes before the bridge took
// the turn (queued messages wait). A record without a key falls back to the nearest time.
import { isHarness, type Harness } from "./harnesses";
import type { SwitchRecord } from "./records";

export function switchFor(switches: readonly SwitchRecord[], createdAt: number, key: string | null): SwitchRecord | null {
  let best: SwitchRecord | null = null;
  for (const record of switches) {
    const lag = record.at - createdAt;
    if (record.messageKey) {
      if (key === null || record.messageKey !== key || lag < -2_000 || lag > 600_000) continue;
    } else if (lag < -5_000 || lag > 15_000) continue;
    if (!best || Math.abs(lag) < Math.abs(best.at - createdAt)) best = record;
  }
  return best;
}

/** The browser side of the bridge's messageKey: first 16 hex of SHA-256 over the outline preview. */
export async function previewDigest(preview: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(outlinePreview(preview))));
  return Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** BB's outline preview: whitespace collapsed, first 200 characters. */
export function outlinePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function dividerTime(at: number, locale?: string): string {
  return new Date(at).toLocaleTimeString(locale ? [locale] : [], { hour: "numeric", minute: "2-digit" });
}

/** "Switched to Codex · GPT-6.2 Sol · 9:41 PM", the divider's accessible name. */
export function dividerLabel(record: SwitchRecord, locale?: string): string {
  return `${record.text} · ${dividerTime(record.at, locale)}`;
}

export function dividerHarness(record: SwitchRecord): Harness | null {
  return isHarness(record.toHarness) ? record.toHarness : null;
}
