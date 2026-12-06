// Ported from OpenMausBot, server/workspace.ts (memoryDate, memoryEntry, editMemoryText, updateMemory, makeRoom,
// appendMemoryArchive, appendMemoryLog, loadMemory, memoryTopicIndex) at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot).
// Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0.
// Modified: split into pure planning functions so every write goes through the journal (journal.ts); the budget
// counts characters; edits may target a topic file as well as MEMORY.md; forget/prefer, the search index, the
// language seeds and the prompt wording are left out.
import { MEMORY_ENTRY_MAX_CHARS, MEMORY_ENTRY_MAX_LINES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../memory-limit";
import { alwaysCore, isExpired, isMemoryDate, parseMemoryEntries, undatedLines, withoutEntries, withoutExpired, type MemoryEntryLine } from "./entries";
import { redactSecretsInText } from "./redact";
import { cutToBudget, memoryLineCount, memoryOverBudget } from "./store";

/** One memory_update as the tool receives it: which fields go with which action is checked by parseUpdate. */
export type MemoryUpdateInput = { action: "append" | "replace" | "remove" | "supersede"; text?: string; oldText?: string; until?: string };
type MemoryUpdate =
  | { action: "append"; text: string }
  | { action: "replace" | "supersede"; oldText: string; text: string }
  | { action: "remove"; oldText: string };
export type MemoryUpdateOptions = { source?: string; now?: Date; until?: string };
export type MemoryRefusal = { ok: false; error: string; code: "invalid" | "conflict" };

const pad = (n: number) => String(n).padStart(2, "0");
export const memoryDate = (now: Date = new Date()): string => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

const SEP = " · ";
const DATED_ENTRY = /^(- \d{4}-\d{2}-\d{2} · (?:from [^·\n]* · )?)(.*)$/;
const UPDATED_MARK = / · updated \d{4}-\d{2}-\d{2}$/;
const ENTRY_MARKS = / · (?:updated|confirmed|until|expired|superseded|moved) \d{4}-\d{2}-\d{2}/g;
const TYPED_PREFIX = /^\s*- \d{4}-\d{2}-\d{2} · (?:from [^·\n]* · )?/;
const BULLET = /^(?:[-*•]|\d+[.)])\s+/;
const BARE_BULLET = /^\s*(?:[-*•]|\d+[.)])\s*$/;

/** `- <date> · from <source> · `: an entry's lead, its source cleaned of separators. */
function entryLead(opts: MemoryUpdateOptions, stamp = memoryDate(opts.now)): string {
  const source = (opts.source ?? "").replace(/·/g, "-").replace(/\s+/g, " ").trim().slice(0, 80);
  return `- ${stamp}${SEP}${source === "" ? "" : `from ${source}${SEP}`}`;
}

function normaliseEntryText(text: string): string {
  const trimmed = text.trim().replace(BULLET, "");
  if (trimmed.includes("```")) return trimmed.replace(/\n/g, "\n  ");
  return trimmed.replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ");
}

export function memoryEntry(text: string, opts: MemoryUpdateOptions = {}): string {
  const until = opts.until === undefined || opts.until === "" ? "" : ` · until ${opts.until}`;
  return `${entryLead(opts)}${normaliseEntryText(text).replace(/ · until \d{4}-\d{2}-\d{2}$/, "")}${until}`;
}

function parseEntry(line: string): { prefix: string; body: string } | null {
  const m = DATED_ENTRY.exec(line);
  if (!m) return null;
  const [, prefix = "", body = ""] = m;
  return { prefix, body };
}

function lineSpan(text: string, index: number, length: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const newline = text.indexOf("\n", index + length);
  return { start, end: newline === -1 ? text.length : newline };
}

export type MemoryEdit = { ok: true; next: string; entry: string | null } | MemoryRefusal;

const invalid = (error: string): MemoryRefusal => ({ ok: false, code: "invalid", error });

/** Parse, don't validate: the fields each action takes, or the reason the call is refused. */
function parseUpdate({ action, text, oldText, until }: MemoryUpdateInput): MemoryUpdate | MemoryRefusal {
  let update: MemoryUpdate | null = null;
  switch (action) {
    case "append":
      if (text !== undefined && text.trim() !== "" && oldText === undefined) update = { action, text };
      break;
    case "remove":
      if (oldText !== undefined && oldText.trim() !== "" && text === undefined) update = { action, oldText };
      break;
    case "replace":
    case "supersede":
      if (text !== undefined && text.trim() !== "" && oldText !== undefined && oldText.trim() !== "") update = { action, text, oldText };
  }
  if (update === null) return invalid("Use append with text, replace or supersede with text and oldText, or remove with oldText.");
  if (text !== undefined && (text.length > MEMORY_ENTRY_MAX_CHARS || text.split("\n").length > MEMORY_ENTRY_MAX_LINES)) {
    return invalid(`text is ${text.length} characters over ${text.split("\n").length} lines; keep it to one fact of at most ${MEMORY_ENTRY_MAX_CHARS} characters and ${MEMORY_ENTRY_MAX_LINES} lines.`);
  }
  if (until !== undefined && (!isMemoryDate(until) || (action !== "append" && action !== "supersede"))) {
    return invalid("until is a YYYY-MM-DD date, the last day the fact holds, and goes with append or supersede.");
  }
  return update;
}

/** What one memory_update makes of a notes file's text, before any budget or write. */
export function editMemoryText(current: string, input: MemoryUpdateInput, opts: MemoryUpdateOptions = {}): MemoryEdit {
  const update = parseUpdate(input);
  if ("ok" in update) return update;
  const entryOpts = input.until === undefined ? opts : { ...opts, until: input.until };
  const today = memoryDate(opts.now);
  if (update.action === "append") {
    const entry = memoryEntry(redactSecretsInText(update.text), entryOpts);
    return { ok: true, next: appendLine(current, entry), entry };
  }
  const { oldText } = update;
  const index = current.indexOf(oldText);
  if (index === -1 || current.includes(oldText, index + 1)) {
    return { ok: false, code: "conflict", error: "oldText must match exactly once in the latest file. Read it again with memory_read and retry with a current, unique passage." };
  }
  const span = lineSpan(current, index, oldText.length);
  const line = current.slice(span.start, span.end);
  const parsed = oldText.includes("\n") ? null : parseEntry(line);
  const replaceLine = (replacement: string) => current.slice(0, span.start) + replacement + current.slice(span.end);
  const dropLine = (text: string, { start, end }: { start: number; end: number }) => text.slice(0, start) + text.slice(text[end] === "\n" ? end + 1 : end);
  switch (update.action) {
    case "remove": {
      const left = parsed && parseEntry(line.slice(0, index - span.start) + line.slice(index - span.start + oldText.length));
      // Only a date and a source would be left: that entry is gone, not a blank note.
      if (left?.body.replace(ENTRY_MARKS, "").replace(/~~/g, "").trim() === "") return { ok: true, next: dropLine(current, span), entry: null };
      const next = current.slice(0, index) + current.slice(index + oldText.length);
      const rest = lineSpan(next, index, 0);
      // Only the bullet would be left: that note is gone, not an empty "- " line.
      if (BARE_BULLET.test(next.slice(rest.start, rest.end))) return { ok: true, next: dropLine(next, rest), entry: null };
      const atLineStart = index === 0 || next[index - 1] === "\n";
      return { ok: true, next: atLineStart && next[index] === "\n" ? next.slice(0, index) + next.slice(index + 1) : next, entry: null };
    }
    case "supersede": {
      if (oldText.includes("\n")) return invalid("supersede works on one entry line at a time; give oldText from a single entry.");
      const body = parsed ? parsed.body : line.replace(BULLET, "");
      if (body.startsWith("~~")) {
        return { ok: false, code: "conflict", error: "That entry is already struck through. Replace or remove it, or append the new fact on its own." };
      }
      const struck = `${parsed ? parsed.prefix : line === body ? "" : "- "}~~${body}~~${SEP}superseded ${today}`;
      const entry = memoryEntry(redactSecretsInText(update.text), entryOpts);
      return { ok: true, next: appendLine(replaceLine(struck), entry), entry };
    }
    case "replace": {
      const text = redactSecretsInText(update.text);
      if (!parsed) return { ok: true, next: current.slice(0, index) + text + current.slice(index + oldText.length), entry: null };
      const swapped = line.slice(0, index - span.start) + text.replace(TYPED_PREFIX, "") + line.slice(index - span.start + oldText.length);
      const body = parseEntry(swapped)?.body ?? normaliseEntryText(swapped);
      const entry = `${parsed.prefix}${body.replace(UPDATED_MARK, "")}${SEP}updated ${today}`;
      return { ok: true, next: replaceLine(entry), entry };
    }
  }
}

/** The oldest dated entries that must leave MEMORY.md for it to load whole: struck ones first, then expired ones, then
 * the oldest live ones. Undated lines, health and safety facts and the entry just written never move. */
function makeRoom(text: string, today: string, keep: string | null): { text: string; moved: string[] } {
  if (!memoryOverBudget(text)) return { text, moved: [] };
  const all = text.split("\n");
  const kept = keep?.split("\n")[0]?.replace(/\r$/, "");
  const group = (e: MemoryEntryLine) => (e.struck ? 0 : isExpired(e, today) ? 1 : 2);
  const order = parseMemoryEntries(text)
    .filter((e) => e.raw !== kept && (group(e) < 2 || !alwaysCore(e.body)))
    // Stable sorts, last key first: by group, then date, then position.
    .sort((a, b) => a.line - b.line).sort((a, b) => a.date.localeCompare(b.date)).sort((a, b) => group(a) - group(b));
  const size = (e: MemoryEntryLine) => all.slice(e.line, e.end).join("\n").length + 1;
  let lines = memoryLineCount(text);
  let chars = text.length;
  if (lines - order.reduce((sum, e) => sum + e.end - e.line, 0) > MEMORY_MAX_LINES || chars - order.reduce((sum, e) => sum + size(e), 0) > MEMORY_MAX_CHARS) return { text, moved: [] };
  const out: MemoryEntryLine[] = [];
  for (const e of order) {
    if (lines <= MEMORY_MAX_LINES && chars <= MEMORY_MAX_CHARS) break;
    out.push(e);
    lines -= e.end - e.line;
    chars -= size(e);
  }
  out.sort((a, b) => a.line - b.line);
  return { text: withoutEntries(text, out).join("\n"), moved: out.map((e) => all.slice(e.line, e.end).join("\n")) };
}

export type MemoryUpdatePlan =
  | { ok: true; next: string; entry: string | null; moved: string[]; archiveNext: string | null; truncated: boolean; undated: string[] }
  | MemoryRefusal;

/** One memory_update on MEMORY.md: the new text, and the archive's when entries had to move out to make room. The
 * caller writes the archive first, so a line is never out of MEMORY.md before it is in the archive. */
export function planIndexUpdate(current: string, archive: string, update: MemoryUpdateInput, opts: MemoryUpdateOptions = {}): MemoryUpdatePlan {
  const edit = editMemoryText(current, update, opts);
  return edit.ok ? withRoom(edit, archive, opts) : edit;
}

/** bot_update_state's memory/append: the fact as given, one dated line, with none of memory_update's rewording or entry
 * cap (its schema already holds a fact to one line of at most 2,000 characters). */
export function planFactAppend(current: string, archive: string, fact: string, opts: MemoryUpdateOptions = {}): MemoryUpdatePlan {
  const entry = `${entryLead(opts)}${fact}`;
  return withRoom({ next: appendLine(current, entry), entry }, archive, opts);
}

function withRoom(edit: { next: string; entry: string | null }, archive: string, opts: MemoryUpdateOptions): MemoryUpdatePlan {
  const today = memoryDate(opts.now);
  const room = makeRoom(edit.next, today, edit.entry);
  const moved = room.moved.length > 0;
  return {
    ok: true, next: room.text, entry: edit.entry, moved: room.moved,
    archiveNext: moved ? appendLine(archive, room.moved.map((line) => line.replace(/^.*/, `$&${SEP}moved ${today}`)).join("\n")) : null,
    truncated: memoryOverBudget(room.text),
    undated: moved ? undatedLines(redactSecretsInText(room.text)) : [],
  };
}

export const memoryLogPath = (now: Date = new Date()): string => `memory/log/${memoryDate(now)}.md`;

/** One line for today's log: `- HH:MM · from <source> · text`. */
export function memoryLogLine(text: string, opts: MemoryUpdateOptions = {}): string {
  const now = opts.now ?? new Date();
  return `${entryLead(opts, `${pad(now.getHours())}:${pad(now.getMinutes())}`)}${normaliseEntryText(redactSecretsInText(text))}`;
}

export function appendLine(current: string, line: string): string {
  return `${current}${current !== "" && !current.endsWith("\n") ? "\n" : ""}${line}\n`;
}

/** MEMORY.md as a session sees it: expired entries hidden, then cut to the budget. Null when empty. */
export function loadedMemory(raw: string, now: Date = new Date()): { text: string; truncated: boolean; lines: number; chars: number; expired: number } | null {
  if (raw.trim() === "") return null;
  const visible = withoutExpired(raw, memoryDate(now));
  return { ...cutToBudget(visible.text), lines: memoryLineCount(raw), chars: raw.length, expired: visible.hidden };
}
