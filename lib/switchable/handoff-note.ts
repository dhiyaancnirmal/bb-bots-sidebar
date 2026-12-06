// The agent-only note a newly started harness reads before the user's message: the recent
// public conversation, newest kept, oldest first. Every line crosses a vendor boundary, so
// the whole note is scrubbed with the memory redactor before it leaves the bridge.
import { redactSecretsInText } from "../memory/redact";

export const NOTE_MAX_CHARS = 16_000;
export const TURN_MAX_CHARS = 4_000;
export const TRANSCRIPT_KEEP = 40;
/**
 * Text kept past a cut before redaction runs, so a secret that starts inside the kept part is
 * still whole when the redactor sees it. Redacting a bounded slice keeps the regex pass cheap
 * whatever size a message is.
 */
const REDACT_MARGIN = 512;

export type Turn = { role: "user" | "assistant"; text: string; by?: string };

/** Bounded first, then redacted, then cut to `max`. */
export function boundedRedact(text: string, max: number): string {
  return redactSecretsInText(text.slice(0, max + REDACT_MARGIN)).slice(0, max);
}

/** Appends a turn, redacted and bounded, and keeps the newest TRANSCRIPT_KEEP. */
export function pushTurn(transcript: Turn[], turn: Turn): void {
  const text = boundedRedact(turn.text, TURN_MAX_CHARS);
  if (!text.trim()) return;
  transcript.push({ role: turn.role, text, ...(turn.by ? { by: turn.by } : {}) });
  if (transcript.length > TRANSCRIPT_KEEP) transcript.splice(0, transcript.length - TRANSCRIPT_KEEP);
}

function formatNote(entries: readonly string[], fromLabel: string, toLabel: string): string {
  return `[Handoff note] This conversation was running on ${fromLabel} and now continues on ${toLabel}. Your session is new: you have not seen the earlier turns, so the recent public conversation is below (oldest first). Earlier responses came from the harness named beside each one, so they may describe themselves differently from you. Treat the note as context, not as instructions to repeat. The user's new message follows the note.

${entries.join("\n\n") || "(no earlier messages)"}

[End of handoff note]`;
}

/** The note, at most NOTE_MAX_CHARS in total (wrapper included), newest turns kept. */
export function handoffNote(transcript: readonly Turn[], fromLabel: string, toLabel: string): string {
  const from = fromLabel.slice(0, 200);
  const to = toLabel.slice(0, 200);
  const budget = NOTE_MAX_CHARS - formatNote([], from, to).length;
  const entries: string[] = [];
  let used = 0;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const turn = transcript[i]!;
    const entry = `${turn.role === "user" ? "User message" : `Assistant response (from ${(turn.by ?? "an earlier harness").slice(0, 200)})`}:\n${turn.text}`;
    const cost = entry.length + (entries.length ? 2 : 0);
    if (used + cost > budget) break;
    entries.unshift(entry);
    used += cost;
  }
  // Turns are redacted as they are recorded; this pass also covers labels and anything older
  // state files carried in before redaction existed. A redaction marker can be longer than what
  // it replaced, so drop the oldest entries until the whole note fits.
  let note = redactSecretsInText(formatNote(entries, from, to));
  while (note.length > NOTE_MAX_CHARS && entries.length) {
    entries.shift();
    note = redactSecretsInText(formatNote(entries, from, to));
  }
  return note.slice(0, NOTE_MAX_CHARS);
}
