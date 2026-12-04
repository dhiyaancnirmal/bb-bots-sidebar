// Ported from OpenMausBot, server/workspace.ts (memoryDate, memoryEntry, editMemoryText, updateMemory, makeRoom,
// appendMemoryArchive, appendMemoryLog, loadMemory, memoryTopicIndex) at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot).
// Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0.
// Modified: split into pure planning functions so every write goes through the journal (journal.ts); the budget
// counts characters; edits may target a topic file as well as MEMORY.md; forget/prefer, the search index, the
// language seeds and the prompt wording are left out.
import { MEMORY_ENTRY_MAX_CHARS, MEMORY_ENTRY_MAX_LINES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../memory-limit";
import { alwaysCore, isExpired, isMemoryDate, parseMemoryEntries, undatedLines, untilMark, withoutExpired, type MemoryEntryLine } from "./entries";
import { redactSecretsInText } from "./redact";
import { cutToBudget, memoryLineCount, memoryOverBudget } from "./store";

export interface MemoryUpdate {
  action: "append" | "replace" | "remove" | "supersede";
  text?: string;
  oldText?: string;
  until?: string;
}
export interface MemoryUpdateOptions { source?: string; now?: Date; until?: string }

export function memoryDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const SEP = " · ";
const DATED_ENTRY = /^(- \d{4}-\d{2}-\d{2} · (?:from [^·\n]* · )?)(.*)$/;
const UPDATED_MARK = / · updated \d{4}-\d{2}-\d{2}$/;
const ENTRY_MARKS = / · (?:updated|confirmed|until|expired|superseded|moved) \d{4}-\d{2}-\d{2}/g;
const TYPED_PREFIX = /^\s*- \d{4}-\d{2}-\d{2} · (?:from [^·\n]* · )?/;
const BULLET = /^(?:[-*•]|\d+[.)])\s+/;
const BARE_BULLET = /^\s*(?:[-*•]|\d+[.)])\s*$/;

function cleanSource(source: string | undefined): string {
  return (source ?? "").replace(/·/g, "-").replace(/\s+/g, " ").trim().slice(0, 80);
}

function normaliseEntryText(text: string): string {
  const trimmed = text.trim().replace(BULLET, "");
  if (trimmed.includes("```")) return trimmed.replace(/\n/g, "\n  ");
  return trimmed.replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ");
}

export function memoryEntry(text: string, opts: MemoryUpdateOptions = {}): string {
  const source = cleanSource(opts.source);
  return `- ${memoryDate(opts.now)}${SEP}${source ? `from ${source}${SEP}` : ""}${normaliseEntryText(text).replace(/ · until \d{4}-\d{2}-\d{2}$/, "")}${untilMark(opts.until)}`;
}

function parseEntry(line: string): { prefix: string; body: string } | null {
  const m = DATED_ENTRY.exec(line);
  return m ? { prefix: m[1]!, body: m[2]! } : null;
}

function lineSpan(text: string, index: number, length: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const newline = text.indexOf("\n", index + length);
  return { start, end: newline === -1 ? text.length : newline };
}

export type MemoryEdit = { ok: true; next: string; entry?: string } | { ok: false; error: string; code: "invalid" | "conflict" };

export function memoryUpdateProblem(update: MemoryUpdate): Extract<MemoryEdit, { ok: false }> | null {
  const needsText = update.action !== "remove";
  const needsOld = update.action !== "append";
  if (!["append", "replace", "remove", "supersede"].includes(update.action)
    || (needsText && (typeof update.text !== "string" || !update.text.trim()))
    || (!needsText && update.text !== undefined)
    || (needsOld && (typeof update.oldText !== "string" || !update.oldText.trim()))
    || (!needsOld && update.oldText !== undefined)) {
    return { ok: false, code: "invalid", error: "Use append with text, replace or supersede with text and oldText, or remove with oldText." };
  }
  if (update.text !== undefined && (update.text.length > MEMORY_ENTRY_MAX_CHARS || update.text.split("\n").length > MEMORY_ENTRY_MAX_LINES)) {
    return { ok: false, code: "invalid", error: `text is ${update.text.length} characters over ${update.text.split("\n").length} lines; keep it to one fact of at most ${MEMORY_ENTRY_MAX_CHARS} characters and ${MEMORY_ENTRY_MAX_LINES} lines.` };
  }
  if (update.until !== undefined && (!isMemoryDate(update.until) || (update.action !== "append" && update.action !== "supersede"))) {
    return { ok: false, code: "invalid", error: "until is a YYYY-MM-DD date, the last day the fact holds, and goes with append or supersede." };
  }
  return null;
}

/** What one memory_update makes of a notes file's text, before any budget or write. */
export function editMemoryText(current: string, update: MemoryUpdate, opts: MemoryUpdateOptions = {}): MemoryEdit {
  const problem = memoryUpdateProblem(update);
  if (problem) return problem;
  const entryOpts: MemoryUpdateOptions = update.until ? { ...opts, until: update.until } : opts;
  const text = update.text === undefined ? undefined : redactSecretsInText(update.text);
  const today = memoryDate(opts.now);
  const appendEntry = (base: string, entry: string) => `${base}${base && !base.endsWith("\n") ? "\n" : ""}${entry}\n`;
  let next: string;
  let entry: string | undefined;
  if (update.action === "append") {
    entry = memoryEntry(text!, entryOpts);
    next = appendEntry(current, entry);
  } else {
    const oldText = update.oldText!;
    const index = current.indexOf(oldText);
    if (index === -1 || current.indexOf(oldText, index + 1) !== -1) {
      return { ok: false, code: "conflict", error: "oldText must match exactly once in the latest file. Read it again with memory_read and retry with a current, unique passage." };
    }
    const span = lineSpan(current, index, oldText.length);
    const line = current.slice(span.start, span.end);
    const parsed = oldText.includes("\n") ? null : parseEntry(line);
    const replaceLine = (replacement: string) => current.slice(0, span.start) + replacement + current.slice(span.end);
    const left = parsed && parseEntry(line.slice(0, index - span.start) + line.slice(index - span.start + oldText.length));
    if (update.action === "remove" && left && !left.body.replace(ENTRY_MARKS, "").replace(/~~/g, "").trim()) {
      // Only a date and a source would be left: that entry is gone, not a blank note.
      next = current.slice(0, span.start) + current.slice(current[span.end] === "\n" ? span.end + 1 : span.end);
    } else if (update.action === "remove") {
      next = current.slice(0, index) + current.slice(index + oldText.length);
      const rest = lineSpan(next, index, 0);
      const atLineStart = index === 0 || next[index - 1] === "\n";
      if (BARE_BULLET.test(next.slice(rest.start, rest.end))) {
        // Only the bullet would be left: that note is gone, not an empty "- " line.
        next = next.slice(0, rest.start) + next.slice(next[rest.end] === "\n" ? rest.end + 1 : rest.end);
      } else if (atLineStart && next[index] === "\n") next = next.slice(0, index) + next.slice(index + 1);
    } else if (update.action === "supersede") {
      if (oldText.includes("\n")) {
        return { ok: false, code: "invalid", error: "supersede works on one entry line at a time; give oldText from a single entry." };
      }
      const body = parsed ? parsed.body : line.replace(BULLET, "");
      if (body.startsWith("~~")) {
        return { ok: false, code: "conflict", error: "That entry is already struck through. Replace or remove it, or append the new fact on its own." };
      }
      const struck = `${parsed ? parsed.prefix : line === body ? "" : "- "}~~${body}~~${SEP}superseded ${today}`;
      entry = memoryEntry(text!, entryOpts);
      next = appendEntry(replaceLine(struck), entry);
    } else if (!parsed) {
      next = current.slice(0, index) + text! + current.slice(index + oldText.length);
    } else {
      const swapped = line.slice(0, index - span.start) + text!.replace(TYPED_PREFIX, "") + line.slice(index - span.start + oldText.length);
      const reparsed = parseEntry(swapped);
      const body = reparsed ? reparsed.body : normaliseEntryText(swapped);
      entry = `${parsed.prefix}${body.replace(UPDATED_MARK, "")}${SEP}updated ${today}`;
      next = replaceLine(entry);
    }
  }
  return { ok: true, next, ...(entry !== undefined ? { entry } : {}) };
}

/** The oldest dated entries that must leave MEMORY.md for it to load whole: struck ones first, then expired ones, then
 * the oldest live ones. Undated lines, health and safety facts and the entry just written never move. */
export function makeRoom(text: string, today: string, keep: string | undefined): { text: string; moved: string[] } {
  if (!memoryOverBudget(text)) return { text, moved: [] };
  const all = text.split("\n");
  const kept = keep?.split("\n")[0]?.replace(/\r$/, "");
  const group = (e: MemoryEntryLine) => (e.struck ? 0 : isExpired(e, today) ? 1 : 2);
  const order = parseMemoryEntries(text)
    .filter((e) => e.raw !== kept && (group(e) < 2 || !alwaysCore(e.body)))
    .sort((a, b) => group(a) - group(b) || a.date.localeCompare(b.date) || a.line - b.line)
    .map((e) => ({ line: e.line, end: e.end, text: all.slice(e.line, e.end).join("\n") }));
  const size = (e: { text: string }) => e.text.length + 1;
  let lines = memoryLineCount(text);
  let chars = text.length;
  if (lines - order.reduce((sum, e) => sum + e.end - e.line, 0) > MEMORY_MAX_LINES || chars - order.reduce((sum, e) => sum + size(e), 0) > MEMORY_MAX_CHARS) return { text, moved: [] };
  const out: typeof order = [];
  for (const e of order) {
    if (lines <= MEMORY_MAX_LINES && chars <= MEMORY_MAX_CHARS) break;
    out.push(e);
    lines -= e.end - e.line;
    chars -= size(e);
  }
  const gone = new Set<number>();
  for (const e of out) for (let index = e.line; index < e.end; index += 1) gone.add(index);
  return { text: all.filter((_, index) => !gone.has(index)).join("\n"), moved: out.sort((a, b) => a.line - b.line).map((e) => e.text) };
}

export type MemoryUpdatePlan =
  | { ok: true; next: string; entry?: string; moved: string[]; archiveNext?: string; truncated: boolean; undated?: string[] }
  | { ok: false; error: string; code: "invalid" | "conflict" };

/** One memory_update on MEMORY.md: the new text, and the archive's when entries had to move out to make room. The
 * caller writes the archive first, so a line is never out of MEMORY.md before it is in the archive. */
export function planIndexUpdate(current: string, archive: string, update: MemoryUpdate, opts: MemoryUpdateOptions = {}): MemoryUpdatePlan {
  const edit = editMemoryText(current, update, opts);
  if (!edit.ok) return edit;
  return withRoom(edit, archive, opts);
}

/** bot_update_state's memory/append: the fact as given, one dated line, with none of memory_update's rewording or entry
 * cap (its schema already holds a fact to one line of at most 2,000 characters). */
export function planFactAppend(current: string, archive: string, fact: string, opts: MemoryUpdateOptions = {}): MemoryUpdatePlan {
  const source = cleanSource(opts.source);
  const entry = `- ${memoryDate(opts.now)}${SEP}${source ? `from ${source}${SEP}` : ""}${fact}`;
  return withRoom({ next: appendLine(current, entry), entry }, archive, opts);
}

function withRoom(edit: { next: string; entry?: string }, archive: string, opts: MemoryUpdateOptions): MemoryUpdatePlan {
  const today = memoryDate(opts.now);
  const room = makeRoom(edit.next, today, edit.entry);
  const archiveNext = room.moved.length
    ? `${archive}${archive && !archive.endsWith("\n") ? "\n" : ""}${room.moved.map((moved) => moved.replace(/^.*/, `$&${SEP}moved ${today}`)).join("\n")}\n`
    : undefined;
  const undated = room.moved.length ? undatedLines(redactSecretsInText(room.text)) : [];
  return { ok: true, next: room.text, ...(edit.entry !== undefined ? { entry: edit.entry } : {}), moved: room.moved, ...(archiveNext !== undefined ? { archiveNext } : {}), truncated: memoryOverBudget(room.text), ...(undated.length ? { undated } : {}) };
}

export function memoryLogPath(now: Date = new Date()): string {
  return `memory/log/${memoryDate(now)}.md`;
}

/** One line for today's log: `- HH:MM · from <source> · text`. */
export function memoryLogLine(text: string, opts: MemoryUpdateOptions = {}): string {
  const now = opts.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const source = cleanSource(opts.source);
  return `- ${pad(now.getHours())}:${pad(now.getMinutes())}${SEP}${source ? `from ${source}${SEP}` : ""}${normaliseEntryText(redactSecretsInText(text))}`;
}

export function appendLine(current: string, line: string): string {
  return `${current}${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`;
}

/** MEMORY.md as a session sees it: expired entries hidden, then cut to the budget. Null when empty. */
export function loadedMemory(raw: string, now: Date = new Date()): { text: string; truncated: boolean; lines: number; chars: number; expired: number } | null {
  if (!raw.trim()) return null;
  const visible = withoutExpired(raw, memoryDate(now));
  const cut = cutToBudget(visible.text);
  return { text: cut.text, truncated: cut.truncated, lines: memoryLineCount(raw), chars: raw.length, expired: visible.hidden };
}
