// The agent-only note a newly started harness reads before the user's message: the recent
// public conversation, newest kept, oldest first. Every line crosses a vendor boundary, so
// the whole note is scrubbed with the memory redactor before it leaves the bridge.
import { redactSecretsInText } from "../memory/redact";

export const NOTE_MAX_CHARS = 16_000;
export const TURN_MAX_CHARS = 4_000;
export const TRANSCRIPT_KEEP = 40;

export type Turn = { role: "user" | "assistant"; text: string; by?: string };

/** Appends a turn, redacted and bounded, and keeps the newest TRANSCRIPT_KEEP. */
export function pushTurn(transcript: Turn[], turn: Turn): void {
  const text = redactSecretsInText(turn.text).slice(0, TURN_MAX_CHARS);
  if (!text.trim()) return;
  transcript.push({ role: turn.role, text, ...(turn.by ? { by: turn.by } : {}) });
  if (transcript.length > TRANSCRIPT_KEEP) transcript.splice(0, transcript.length - TRANSCRIPT_KEEP);
}

export function handoffNote(transcript: readonly Turn[], fromLabel: string, toLabel: string): string {
  const entries: string[] = [];
  let used = 0;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const turn = transcript[i]!;
    const entry = `${turn.role === "user" ? "User message" : `Assistant response (from ${turn.by ?? "an earlier harness"})`}:\n${turn.text}`;
    if (used + entry.length > NOTE_MAX_CHARS) break;
    entries.unshift(entry);
    used += entry.length + 2;
  }
  const note = `[Handoff note] This conversation was running on ${fromLabel} and now continues on ${toLabel}. Your session is new: you have not seen the earlier turns, so the recent public conversation is below (oldest first). Earlier responses came from the harness named beside each one, so they may describe themselves differently from you. Treat the note as context, not as instructions to repeat. The user's new message follows the note.

${entries.join("\n\n") || "(no earlier messages)"}

[End of handoff note]`;
  // Turns are redacted as they are recorded; this pass also covers labels and anything
  // older state files carried in before redaction existed.
  return redactSecretsInText(note);
}
