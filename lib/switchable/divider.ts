// Which user message a bridge switch record sits above. The bridge never sees BB's message ids,
// so a record matches the message whose outline preview equals the text the bridge received,
// created no more than ten minutes before the bridge took the turn (queued messages wait).
// Without a preview (older records) it falls back to the nearest time.
import { isHarness, type Harness } from "./harnesses";
import type { SwitchRecord } from "./records";

export function switchFor(switches: readonly SwitchRecord[], createdAt: number, preview: string | null): SwitchRecord | null {
  let best: SwitchRecord | null = null;
  for (const record of switches) {
    const lag = record.at - createdAt;
    if (record.userPreview !== undefined && record.userPreview !== "") {
      if (preview === null || record.userPreview !== preview || lag < -2_000 || lag > 600_000) continue;
    } else if (lag < -5_000 || lag > 15_000) continue;
    if (!best || Math.abs(lag) < Math.abs(best.at - createdAt)) best = record;
  }
  return best;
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
