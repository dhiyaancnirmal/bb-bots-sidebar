// Ported from OpenMausBot, server/memory-journal.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0. Modified: rows live in the plugin's SQLite database instead of one
// NDJSON file per bot, and keep the after text as well as the before text; a change made outside the plugin is
// journaled when the next write finds it, not at turn boundaries; an undo refuses when a later change touched the
// same file; cross-server adoption and the turn snapshots are dropped.
//
// Kept outside the bot's folder on purpose: an audit trail the audited bot can rewrite is not an audit trail.
import { randomBytes } from "node:crypto";

import { errorText, sha256 } from "../kernel";
import { unifiedDiff } from "./diff";
import { redactSecretsInText } from "./redact";
import { MEMORY_INDEX, MemoryStoreError, deleteMemoryDoc, readMemoryDoc, writeMemoryDoc, type MemoryDoc, type MemoryFolder } from "./store";

export { DIFF_CAP, unifiedDiff } from "./diff";

/** bot: a bot's tool call. person: the editor, a raw-state RPC or the CLI. import: the move from the bot row. */
export type MemoryActor = "bot" | "person" | "import";

export type MemoryJournalEntry = {
  id: string;
  at: number;
  botId: string;
  path: string;
  actor: MemoryActor;
  /** How: the tool or route that wrote, "disk" for a change made outside the plugin, "undo" for an undo. */
  via: string;
  threadId?: string;
  kind: "created" | "edited" | "deleted";
  beforeHash: string | null;
  afterHash: string | null;
  before: string | null;
  after: string | null;
  diff: string;
  added: number;
  removed: number;
  canRevert: boolean;
  revertUnavailableReason?: string;
};

/** Where rows are kept: the plugin database (lib/bot-store.ts). */
export type MemoryJournalRows = {
  insert(entry: MemoryJournalEntry): void;
  /** Newest first. */
  list(botId: string, limit: number): MemoryJournalEntry[];
  get(botId: string, id: string): MemoryJournalEntry | null;
  /** The newest row for one file. */
  last(botId: string, path: string): MemoryJournalEntry | null;
  /** Drops every row of one file: a deleted conversation's note leaves nothing behind. */
  purge(botId: string, path: string): void;
};

export const TEXT_CAP = 256 * 1024;

/** Who changed memory, and how. */
export type MemoryWho = { actor: MemoryActor; via: string; threadId?: string };
type MemoryChangeInput = MemoryWho & {
  path: string;
  before: string | null;
  after: string | null;
  /** The migration's row: undoing it would empty the bot's only copy of its memory. */
  irreversible?: string;
};

/** A text kept for undo or for the record: whole and redacted, or not at all when it is too large. */
const kept = (text: string | null) => text === null || Buffer.byteLength(text, "utf8") > TEXT_CAP ? null : redactSecretsInText(text);

export function memoryChangeEntry(botId: string, change: MemoryChangeInput, now = Date.now()): MemoryJournalEntry | null {
  const { before, after } = change;
  if (before === after) return null;
  // Redact before diffing: a diff's +/- prefixes would hide a secret whose key sits on the line above.
  const diff = unifiedDiff(redactSecretsInText(before ?? ""), redactSecretsInText(after ?? ""), change.path);
  const keptBefore = kept(before);
  const reason = change.irreversible
    ?? (before !== null && keptBefore === null ? "The earlier version was too large to keep, so this change cannot be undone."
      : keptBefore !== before ? "The earlier version contained sensitive text that was hidden, so it cannot be restored exactly." : undefined);
  return {
    id: `mem_${randomBytes(6).toString("hex")}`,
    at: now,
    botId,
    path: change.path,
    actor: change.actor,
    via: change.via,
    ...(change.threadId === undefined || change.threadId === "" ? {} : { threadId: change.threadId }),
    kind: before === null ? "created" : after === null ? "deleted" : "edited",
    beforeHash: before === null ? null : sha256(before),
    afterHash: after === null ? null : sha256(after),
    before: keptBefore,
    after: kept(after),
    diff: redactSecretsInText(diff.text),
    added: diff.added,
    removed: diff.removed,
    canRevert: reason === undefined,
    ...(reason === undefined || reason === "" ? {} : { revertUnavailableReason: reason }),
  };
}

export type JournaledWriteOptions = MemoryWho & { expectedHash?: string; irreversible?: string };
export type RevertResult = { ok: true; entry: MemoryJournalEntry | null; doc: MemoryDoc } | { ok: false; error: string };

export function createMemoryJournal(rows: MemoryJournalRows, log: (line: string) => void = () => undefined) {
  function record(folder: MemoryFolder, change: MemoryChangeInput): MemoryJournalEntry | null {
    const entry = memoryChangeEntry(folder.botId, change);
    if (!entry) return null;
    // A journal write must never fail the change it records.
    try { rows.insert(entry); } catch (error) { log(`memory journal: could not record a change for ${folder.botId}: ${errorText(error)}`); }
    return entry;
  }

  /** A file that differs from what the journal last saw was changed outside the plugin (an editor on the server, a
   * bot's own file tools there): record it as the person's, so the next row's undo restores the right text. */
  function reconcile(folder: MemoryFolder, path: string): void {
    const current = readMemoryDoc(folder, path);
    let last: MemoryJournalEntry | null;
    try { last = rows.last(folder.botId, path); } catch { return; }
    const currentHash = current.exists ? current.hash : null;
    if (!last || last.afterHash === currentHash) return;
    const after = current.exists ? current.text : null;
    if (last.after !== null && sha256(last.after) === last.afterHash) record(folder, { path, actor: "person", via: "disk", before: last.after, after });
    // The text the journal last saw is not kept: record the outside change without an undo.
    else if (last.afterHash !== null) record(folder, { path, actor: "person", via: "disk", before: "", after, irreversible: "The version before this outside change was not kept, so it cannot be restored." });
    else record(folder, { path, actor: "person", via: "disk", before: null, after });
  }

  function write(folder: MemoryFolder, path: string, text: string, { expectedHash, ...who }: JournaledWriteOptions): { doc: MemoryDoc; entry: MemoryJournalEntry | null } {
    reconcile(folder, path);
    const result = writeMemoryDoc(folder, path, text, expectedHash);
    const entry = record(folder, { ...who, path, before: result.before, after: result.after });
    return { doc: { path, text: result.after, hash: result.hash, exists: true }, entry };
  }

  function remove(folder: MemoryFolder, path: string, who: MemoryWho): MemoryJournalEntry | null {
    reconcile(folder, path);
    return record(folder, { ...who, path, before: deleteMemoryDoc(folder, path).before, after: null });
  }

  /** Puts one file back to that row's earlier text. Only the newest change to a file can be undone, so an undo never
   * silently throws away a later write; undo the newer rows first. The undo is itself a row, so it can be undone. */
  function revert(folder: MemoryFolder, entryId: string, who: { actor?: MemoryActor; threadId?: string } = {}): RevertResult {
    const entry = rows.get(folder.botId, entryId);
    if (!entry) return { ok: false, error: "no such memory change for this bot" };
    if (!entry.canRevert) return { ok: false, error: entry.revertUnavailableReason ?? "this change cannot be undone" };
    const current = readMemoryDoc(folder, entry.path);
    if ((current.exists ? current.hash : null) !== entry.afterHash) {
      return { ok: false, error: `${entry.path} changed after this row. Undo its newer changes first (bb bots memory <bot> --log lists them, newest first).` };
    }
    const undo: MemoryWho = { actor: who.actor ?? "person", via: "undo", ...(who.threadId === undefined || who.threadId === "" ? {} : { threadId: who.threadId }) };
    try {
      if (entry.kind === "created" && entry.path !== MEMORY_INDEX) {
        return { ok: true, entry: remove(folder, entry.path, undo), doc: { path: entry.path, text: "", hash: sha256(""), exists: false } };
      }
      // A created MEMORY.md is emptied, never deleted.
      const written = write(folder, entry.path, entry.kind === "created" ? "" : entry.before ?? "", undo);
      return { ok: true, entry: written.entry, doc: written.doc };
    } catch (error) {
      if (error instanceof MemoryStoreError) return { ok: false, error: error.message };
      throw error;
    }
  }

  return { write, remove, revert, record, list: (botId: string, limit = 50) => rows.list(botId, limit), get: (botId: string, id: string) => rows.get(botId, id) };
}
export type MemoryJournal = ReturnType<typeof createMemoryJournal>;
