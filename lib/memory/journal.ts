// Ported from OpenMausBot, server/memory-journal.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0. Modified: rows live in the plugin's SQLite database instead of one
// NDJSON file per bot, and keep the after text as well as the before text; a change made outside the plugin is
// journaled when the next write finds it, not at turn boundaries; an undo refuses when a later change touched the
// same file; cross-server adoption and the turn snapshots are dropped.
//
// Kept outside the bot's folder on purpose: an audit trail the audited bot can rewrite is not an audit trail.
import { randomBytes } from "node:crypto";

import { redactSecretsInText } from "./redact";
import { MEMORY_INDEX, MemoryStoreError, deleteMemoryDoc, hashMemoryText, readMemoryDoc, writeMemoryDoc, type MemoryDoc, type MemoryFolder } from "./store";

/** bot: a bot's tool call. person: the editor, a raw-state RPC or the CLI. import: the move from the bot row. */
export type MemoryActor = "bot" | "person" | "import";
export type MemoryChangeKind = "created" | "edited" | "deleted";

export interface MemoryJournalEntry {
  id: string;
  at: number;
  botId: string;
  path: string;
  actor: MemoryActor;
  /** How: the tool or route that wrote, "disk" for a change made outside the plugin, "undo" for an undo. */
  via: string;
  threadId?: string;
  kind: MemoryChangeKind;
  beforeHash: string | null;
  afterHash: string | null;
  before: string | null;
  after: string | null;
  diff: string;
  added: number;
  removed: number;
  canRevert: boolean;
  revertUnavailableReason?: string;
}

/** Where rows are kept: the plugin database (lib/bot-store.ts). */
export interface MemoryJournalRows {
  insert(entry: MemoryJournalEntry): void;
  /** Newest first. */
  list(botId: string, limit: number): MemoryJournalEntry[];
  get(botId: string, id: string): MemoryJournalEntry | null;
  /** The newest row for one file. */
  last(botId: string, path: string): MemoryJournalEntry | null;
}

export const DIFF_CAP = 8_000;
export const TEXT_CAP = 256 * 1024;
const LCS_CELL_CAP = 4_000_000;
const CONTEXT = 2;

type Op = { tag: " " | "-" | "+"; line: string };

function editScript(fullA: string[], fullB: string[]): Op[] {
  if (fullA.length * fullB.length > LCS_CELL_CAP) {
    return [...fullA.map((line) => ({ tag: "-" as const, line })), ...fullB.map((line) => ({ tag: "+" as const, line }))];
  }
  let shared = 0;
  while (shared < fullA.length && shared < fullB.length && fullA[shared] === fullB[shared]) shared++;
  const ops: Op[] = fullA.slice(0, shared).map((line) => ({ tag: " ", line }));
  const a = fullA.slice(shared);
  const b = fullB.slice(shared);
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j]
        ? table[(i + 1) * cols + j + 1]! + 1
        : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ tag: " ", line: a[i]! });
      i++;
      j++;
    } else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) {
      ops.push({ tag: "-", line: a[i++]! });
    } else {
      ops.push({ tag: "+", line: b[j++]! });
    }
  }
  while (i < a.length) ops.push({ tag: "-", line: a[i++]! });
  while (j < b.length) ops.push({ tag: "+", line: b[j++]! });
  return ops;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface UnifiedDiff { text: string; added: number; removed: number; truncated: boolean }

export function unifiedDiff(before: string, after: string, path: string, cap = DIFF_CAP): UnifiedDiff {
  if (before === after) return { text: "", added: 0, removed: 0, truncated: false };
  const ops = editScript(splitLines(before), splitLines(after));
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.tag === "+") added++;
    else if (op.tag === "-") removed++;
  }
  const changes: number[] = [];
  ops.forEach((op, k) => {
    if (op.tag !== " ") changes.push(k);
  });
  const hunks: Array<{ start: number; end: number }> = [];
  let index = 0;
  while (index < changes.length) {
    let lastChange = changes[index]!;
    let next = index + 1;
    while (next < changes.length && changes[next]! - lastChange <= CONTEXT * 2 + 1) lastChange = changes[next++]!;
    hunks.push({ start: Math.max(0, changes[index]! - CONTEXT), end: Math.min(ops.length - 1, lastChange + CONTEXT) });
    index = next;
  }
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const hunk of hunks) {
    for (; cursor < hunk.start; cursor++) {
      if (ops[cursor]!.tag !== "+") oldLine++;
      if (ops[cursor]!.tag !== "-") newLine++;
    }
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldCount = slice.filter((op) => op.tag !== "+").length;
    const newCount = slice.filter((op) => op.tag !== "-").length;
    // an empty side is conventionally anchored on the line before it
    lines.push(`@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`);
    for (const op of slice) lines.push(`${op.tag}${op.line}`);
    for (; cursor <= hunk.end; cursor++) {
      if (ops[cursor]!.tag !== "+") oldLine++;
      if (ops[cursor]!.tag !== "-") newLine++;
    }
  }
  let text = lines.join("\n");
  let truncated = false;
  if (text.length > cap) {
    text = `${text.slice(0, cap)}\n… (diff cut here)`;
    truncated = true;
  }
  return { text, added, removed, truncated };
}

export interface MemoryChangeInput {
  path: string;
  actor: MemoryActor;
  via: string;
  threadId?: string;
  before: string | null;
  after: string | null;
  /** The migration's row: undoing it would empty the bot's only copy of its memory. */
  irreversible?: string;
}

/** A text kept for undo or for the record: whole and redacted, or not at all when it is too large. */
function kept(text: string | null): { text: string | null; exact: boolean; tooLarge: boolean } {
  if (text === null) return { text: null, exact: true, tooLarge: false };
  if (Buffer.byteLength(text, "utf8") > TEXT_CAP) return { text: null, exact: false, tooLarge: true };
  const redacted = redactSecretsInText(text);
  return { text: redacted, exact: redacted === text, tooLarge: false };
}

export function memoryChangeEntry(botId: string, change: MemoryChangeInput, now = Date.now()): MemoryJournalEntry | null {
  const { before, after } = change;
  if (before === after) return null;
  const kind: MemoryChangeKind = before === null ? "created" : after === null ? "deleted" : "edited";
  // Redact before diffing: a diff's +/- prefixes would hide a secret whose key sits on the line above.
  const diff = unifiedDiff(redactSecretsInText(before ?? ""), redactSecretsInText(after ?? ""), change.path);
  const keptBefore = kept(before);
  const keptAfter = kept(after);
  let canRevert = true;
  let revertUnavailableReason: string | undefined;
  if (change.irreversible) {
    canRevert = false;
    revertUnavailableReason = change.irreversible;
  } else if (keptBefore.tooLarge) {
    canRevert = false;
    revertUnavailableReason = "The earlier version was too large to keep, so this change cannot be undone.";
  } else if (!keptBefore.exact) {
    canRevert = false;
    revertUnavailableReason = "The earlier version contained sensitive text that was hidden, so it cannot be restored exactly.";
  }
  const entry: MemoryJournalEntry = {
    id: `mem_${randomBytes(6).toString("hex")}`,
    at: now,
    botId,
    path: change.path,
    actor: change.actor,
    via: change.via,
    kind,
    beforeHash: before === null ? null : hashMemoryText(before),
    afterHash: after === null ? null : hashMemoryText(after),
    before: keptBefore.text,
    after: keptAfter.text,
    diff: redactSecretsInText(diff.text),
    added: diff.added,
    removed: diff.removed,
    canRevert,
  };
  if (change.threadId) entry.threadId = change.threadId;
  if (revertUnavailableReason) entry.revertUnavailableReason = revertUnavailableReason;
  return entry;
}

export interface JournaledWriteOptions { actor: MemoryActor; via: string; threadId?: string; expectedHash?: string; irreversible?: string }

export function createMemoryJournal(rows: MemoryJournalRows, log: (line: string) => void = () => {}) {
  function record(folder: MemoryFolder, change: MemoryChangeInput): MemoryJournalEntry | null {
    const entry = memoryChangeEntry(folder.botId, change);
    if (!entry) return null;
    // A journal write must never fail the change it records.
    try { rows.insert(entry); } catch (error) { log(`memory journal: could not record a change for ${folder.botId}: ${error instanceof Error ? error.message : String(error)}`); }
    return entry;
  }

  /** A file that differs from what the journal last saw was changed outside the plugin (an editor on the server, a
   * bot's own file tools there): record it as the person's, so the next row's undo restores the right text. */
  function reconcile(folder: MemoryFolder, path: string, current: MemoryDoc): void {
    let last: MemoryJournalEntry | null;
    try { last = rows.last(folder.botId, path); } catch { return; }
    if (!last) return;
    const currentHash = current.exists ? current.hash : null;
    if (last.afterHash === currentHash) return;
    const before = last.after !== null && hashMemoryText(last.after) === last.afterHash ? last.after : null;
    if (before === null && last.afterHash !== null) {
      // The text the journal last saw is not kept: record the outside change without an undo.
      record(folder, { path, actor: "person", via: "disk", before: "", after: current.exists ? current.text : null, irreversible: "The version before this outside change was not kept, so it cannot be restored." });
      return;
    }
    record(folder, { path, actor: "person", via: "disk", before, after: current.exists ? current.text : null });
  }

  function write(folder: MemoryFolder, path: string, text: string, opts: JournaledWriteOptions): { doc: MemoryDoc; entry: MemoryJournalEntry | null } {
    reconcile(folder, path, readMemoryDoc(folder, path));
    const result = writeMemoryDoc(folder, path, text, opts.expectedHash === undefined ? {} : { expectedHash: opts.expectedHash });
    const entry = record(folder, { path, actor: opts.actor, via: opts.via, ...(opts.threadId ? { threadId: opts.threadId } : {}), before: result.before, after: result.after, ...(opts.irreversible ? { irreversible: opts.irreversible } : {}) });
    return { doc: { path, text: result.after, hash: result.hash, exists: true }, entry };
  }

  function remove(folder: MemoryFolder, path: string, opts: Omit<JournaledWriteOptions, "expectedHash">): MemoryJournalEntry | null {
    reconcile(folder, path, readMemoryDoc(folder, path));
    const result = deleteMemoryDoc(folder, path);
    return record(folder, { path, actor: opts.actor, via: opts.via, ...(opts.threadId ? { threadId: opts.threadId } : {}), before: result.before, after: null });
  }

  type RevertResult = { ok: true; entry: MemoryJournalEntry | null; doc: MemoryDoc } | { ok: false; error: string };

  /** Puts one file back to that row's earlier text. Only the newest change to a file can be undone, so an undo never
   * silently throws away a later write; undo the newer rows first. The undo is itself a row, so it can be undone. */
  function revert(folder: MemoryFolder, entryId: string, opts: { actor?: MemoryActor; threadId?: string } = {}): RevertResult {
    const entry = rows.get(folder.botId, entryId);
    if (!entry) return { ok: false, error: "no such memory change for this bot" };
    if (!entry.canRevert) return { ok: false, error: entry.revertUnavailableReason ?? "this change cannot be undone" };
    const current = readMemoryDoc(folder, entry.path);
    if ((current.exists ? current.hash : null) !== entry.afterHash) {
      return { ok: false, error: `${entry.path} changed after this row. Undo its newer changes first (bb bots memory <bot> --log lists them, newest first).` };
    }
    const actor = opts.actor ?? "person";
    const threadId = opts.threadId ? { threadId: opts.threadId } : {};
    try {
      if (entry.kind === "created") {
        if (entry.path === MEMORY_INDEX) {
          const written = write(folder, entry.path, "", { actor, via: "undo", ...threadId });
          return { ok: true, entry: written.entry, doc: written.doc };
        }
        const removed = remove(folder, entry.path, { actor, via: "undo", ...threadId });
        return { ok: true, entry: removed, doc: { path: entry.path, text: "", hash: hashMemoryText(""), exists: false } };
      }
      const written = write(folder, entry.path, entry.before ?? "", { actor, via: "undo", ...threadId });
      return { ok: true, entry: written.entry, doc: written.doc };
    } catch (error) {
      if (error instanceof MemoryStoreError) return { ok: false, error: error.message };
      throw error;
    }
  }

  return { write, remove, revert, record, list: (botId: string, limit = 50) => rows.list(botId, limit), get: (botId: string, id: string) => rows.get(botId, id) };
}
export type MemoryJournal = ReturnType<typeof createMemoryJournal>;
