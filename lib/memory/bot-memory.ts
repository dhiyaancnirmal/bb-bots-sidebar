// A bot's memory: plain files in its private folder, every write journaled. The files are the source of truth; the
// bot row's old `memory` column is read once, by the migration, and kept untouched as a backup.
import type { BotMetadata } from "../../contract";
import { validateMemory, validateThreadNote } from "../memory-limit";
import { parseMemoryEntries } from "./entries";
import { createMemoryJournal, type MemoryActor, type MemoryJournalEntry, type MemoryJournalRows } from "./journal";
import { appendLine, editMemoryText, loadedMemory, memoryDate, memoryLogLine, memoryLogPath, planFactAppend, planIndexUpdate, type MemoryUpdate, type MemoryUpdatePlan } from "./notes";
import { foldForMatch } from "./entries";
import { redactSecretsInText } from "./redact";
import {
  ARCHIVE_TOPIC, MEMORY_INDEX, MemoryStoreError, canonicalMemoryPath, deleteMemoryDoc, ensureMemoryFolder, hashMemoryText, isMemoryThreadId, isMemoryTopicName, listMemoryLogs, listMemoryTopics,
  memoryOverview, parseMemoryPath, readMemoryDoc, resolveMemoryPath, threadNotePath, writeMemoryDoc, type MemoryDoc, type MemoryFolder,
} from "./store";
import { mergeTopicText, parseTopicHeader, readTopicHead, renderTopicIndex } from "./topics";
import { join } from "node:path";

export { MemoryStoreError } from "./store";
export type { MemoryJournalEntry } from "./journal";

/** Where the migration marker lives: one bot_state key per bot. */
export const memoryMarkerKey = (botId: string) => `memory-files:${botId}`;
export interface MemoryMarker { migratedAt: number; rowSha256: string; fileSha256: string }
const MIGRATION_ROW = "This row moved the bot's memory out of the database into MEMORY.md. Undoing it would empty the bot's memory; the database copy is kept.";

import { errorText } from "../boundary";

export interface MemoryWho { actor: MemoryActor; via: string; threadId?: string }
export interface BotMemoryDeps {
  folder: (botId: string) => string;
  rows: MemoryJournalRows;
  state: (key: string) => unknown;
  setState: (key: string, value: unknown) => void;
  log?: (line: string) => void;
  now?: () => Date;
}

export const RECENT_LOG_DAYS = 7;
export const SEARCH_MAX_HITS = 50;
export const READ_MAX_CHARS = 24_000;

/** A topic as the bot names it: "clients", "clients.md" or "memory/clients.md". */
export function topicPath(topic: string): string {
  const name = topic.trim().replace(/^memory\//i, "");
  const file = /\.md$/i.test(name) ? name : `${name}.md`;
  // "Archive" and "archive.md" are one file on a case-insensitive disk: the archive has one reserved spelling.
  if (file.toLowerCase() === ARCHIVE_TOPIC) return `memory/${ARCHIVE_TOPIC}`;
  if (!isMemoryTopicName(file)) throw new MemoryStoreError("path", `not a topic name: ${JSON.stringify(topic)}. Use letters, numbers, spaces, dots, dashes or underscores, with no slashes.`);
  return `memory/${file}`;
}

export function logPath(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day.trim())) throw new MemoryStoreError("path", `not a log day: ${JSON.stringify(day)}. Use YYYY-MM-DD.`);
  return `memory/log/${day.trim()}.md`;
}

export function createBotMemory(deps: BotMemoryDeps) {
  const journal = createMemoryJournal(deps.rows, deps.log);
  const now = () => deps.now?.() ?? new Date();
  const folder = (botId: string): MemoryFolder => ({ botId, dir: deps.folder(botId) });
  const migrated = (botId: string) => deps.state(memoryMarkerKey(botId)) !== null;

  function requireMigrated(botId: string) {
    if (!migrated(botId)) throw new MemoryStoreError("not-ready", "This bot's memory has not moved to its files yet. Try again in a moment.");
  }

  /**
   * Moves the row's memory into MEMORY.md once. Idempotent: a marked bot is skipped, and a file that already holds the
   * row's text, redacted, is marked without a write (the old mirror exported the row unredacted, so an export holding
   * a secret is rewritten). Additive: the row is never changed.
   */
  function migrate(bot: BotMetadata): { changed: boolean; skipped: boolean; redacted: boolean } {
    if (migrated(bot.id)) return { changed: false, skipped: true, redacted: false };
    const where = folder(bot.id);
    ensureMemoryFolder(where);
    const current = readMemoryDoc(where, MEMORY_INDEX);
    let changed = false;
    let text = current.text;
    if (!current.exists && bot.memory === "") {
      // A new bot, or one that never had memory: an empty file, with nothing to journal.
      writeMemoryDoc(where, MEMORY_INDEX, "");
      changed = true;
    } else if (current.text !== redactSecretsInText(bot.memory)) {
      const written = journal.write(where, MEMORY_INDEX, bot.memory, { actor: "import", via: "migration", irreversible: MIGRATION_ROW });
      changed = true;
      text = written.doc.text;
    }
    deps.setState(memoryMarkerKey(bot.id), { migratedAt: Date.now(), rowSha256: hashMemoryText(bot.memory), fileSha256: hashMemoryText(text) } satisfies MemoryMarker);
    return { changed, skipped: false, redacted: text !== bot.memory };
  }

  function read(botId: string, path: string): MemoryDoc {
    requireMigrated(botId);
    const where = folder(botId);
    return readMemoryDoc(where, canonicalMemoryPath(where, path));
  }

  /** MEMORY.md as it is now; before the migration, the row's copy. */
  function index(bot: BotMetadata): { text: string; hash: string } {
    if (!migrated(bot.id)) return { text: bot.memory, hash: hashMemoryText(bot.memory) };
    const doc = readMemoryDoc(folder(bot.id), MEMORY_INDEX);
    return { text: doc.text, hash: doc.hash };
  }

  /** A whole-file save of MEMORY.md (editor, raw-state RPC, bot_update_state overwrite): checked against the hash the
   * writer read, and never past what loads. */
  function overwrite(botId: string, content: string, expectedHash: string | undefined, who: MemoryWho) {
    requireMigrated(botId);
    validateMemory(content);
    return journal.write(folder(botId), MEMORY_INDEX, content, { ...who, ...(expectedHash !== undefined ? { expectedHash } : {}) });
  }

  /** Throws now what overwrite() would throw for reasons other than a disk error, so a caller that saves other state
   * first (the editor's bot_update) can refuse before writing anything. */
  function assertWritable(botId: string, content: string) {
    requireMigrated(botId);
    validateMemory(content);
    const where = folder(botId);
    ensureMemoryFolder(where);
    resolveMemoryPath(where, MEMORY_INDEX);
  }

  type UpdateResult = { path: string; entry?: string; moved: string[]; truncated: boolean; undated?: string[]; journal: (MemoryJournalEntry | null)[] };

  /** One memory_update: MEMORY.md by default, a topic file when `topic` is named, the calling conversation's own note
   * when `thread` is set. */
  function update(botId: string, change: MemoryUpdate & { topic?: string; title?: string; description?: string; thread?: boolean }, who: MemoryWho & { source?: string }): UpdateResult {
    requireMigrated(botId);
    const where = folder(botId);
    const opts = { now: now(), ...(who.source ? { source: who.source } : {}) };
    const base = { actor: who.actor, via: who.via, ...(who.threadId ? { threadId: who.threadId } : {}) };
    if (change.thread) {
      if (change.topic !== undefined) throw new MemoryStoreError("path", "Give topic or thread, not both.");
      if (!who.threadId) throw new MemoryStoreError("path", "Only a conversation has its own note.");
      const path = threadNotePath(who.threadId);
      const doc = readMemoryDoc(where, path);
      const edit = editMemoryText(doc.text, change, opts);
      if (!edit.ok) throw new MemoryStoreError(edit.code === "conflict" ? "conflict" : "path", edit.error);
      try { validateThreadNote(edit.next); } catch (error) { throw new MemoryStoreError("too-large", errorText(error)); }
      const written = journal.write(where, path, edit.next, { ...base, expectedHash: doc.hash });
      return { path, ...(edit.entry ? { entry: edit.entry } : {}), moved: [], truncated: false, journal: [written.entry] };
    }
    if (change.topic !== undefined) {
      const path = canonicalMemoryPath(where, topicPath(change.topic));
      if (path === `memory/${ARCHIVE_TOPIC}` && change.action !== "remove") throw new MemoryStoreError("forbidden", "memory/archive.md is filled by MEMORY.md's budget; only remove works on it.");
      const doc = readMemoryDoc(where, path);
      let next: string;
      let entry: string | undefined;
      if (!doc.exists || !doc.text.trim()) {
        if (change.action !== "append") throw new MemoryStoreError("conflict", `${path} does not exist yet; append to create it.`);
        const edit = editMemoryText("", change, opts);
        if (!edit.ok) throw new MemoryStoreError(edit.code === "conflict" ? "conflict" : "path", edit.error);
        entry = edit.entry;
        const name = path.slice("memory/".length, -".md".length);
        next = mergeTopicText(null, { title: change.title?.trim() || name, ...(change.description?.trim() ? { description: change.description } : {}), aliases: [], lines: [entry!] });
      } else {
        const edit = editMemoryText(doc.text, change, opts);
        if (!edit.ok) throw new MemoryStoreError(edit.code === "conflict" ? "conflict" : "path", edit.error);
        next = edit.next;
        entry = edit.entry;
      }
      const written = journal.write(where, path, next, { ...base, expectedHash: doc.hash });
      return { path, ...(entry ? { entry } : {}), moved: [], truncated: false, journal: [written.entry] };
    }
    return writeIndexPlan(where, (current, archive) => planIndexUpdate(current, archive, change, opts), base);
  }

  /** bot_update_state memory/append: the exact fact as one dated entry of MEMORY.md (planFactAppend). */
  function appendFact(botId: string, fact: string, who: MemoryWho & { source?: string }): UpdateResult {
    requireMigrated(botId);
    const opts = { now: now(), ...(who.source ? { source: who.source } : {}) };
    const base = { actor: who.actor, via: who.via, ...(who.threadId ? { threadId: who.threadId } : {}) };
    return writeIndexPlan(folder(botId), (current, archive) => planFactAppend(current, archive, fact, opts), base);
  }

  function writeIndexPlan(where: MemoryFolder, planFor: (current: string, archive: string) => MemoryUpdatePlan, base: MemoryWho): UpdateResult {
    // No await between reading the file and replacing it, so two tool calls cannot interleave here.
    const current = readMemoryDoc(where, MEMORY_INDEX);
    const archivePath = `memory/${ARCHIVE_TOPIC}`;
    const archive = readMemoryDoc(where, archivePath);
    const plan = planFor(current.text, archive.text);
    if (!plan.ok) throw new MemoryStoreError(plan.code === "conflict" ? "conflict" : "path", plan.error);
    const rows: (MemoryJournalEntry | null)[] = [];
    // Archive first: a line never leaves MEMORY.md before it is in the archive.
    if (plan.archiveNext !== undefined) rows.push(journal.write(where, archivePath, plan.archiveNext, { ...base, expectedHash: archive.hash }).entry);
    rows.push(journal.write(where, MEMORY_INDEX, plan.next, { ...base, expectedHash: current.hash }).entry);
    return { path: MEMORY_INDEX, ...(plan.entry ? { entry: plan.entry } : {}), moved: plan.moved, truncated: plan.truncated, ...(plan.undated ? { undated: plan.undated } : {}), journal: rows };
  }

  /** bot_update_state memory/forget: every line of MEMORY.md that is exactly this fact, as `- fact` or a dated entry. */
  function forget(botId: string, fact: string, who: MemoryWho) {
    requireMigrated(botId);
    const where = folder(botId);
    const current = readMemoryDoc(where, MEMORY_INDEX);
    const dated = new Set(parseMemoryEntries(current.text).filter((entry) => entry.end === entry.line + 1 && entry.body === fact).map((entry) => entry.line));
    const parts = current.text.split(/(?<=\n)/);
    const next = parts.filter((part, index) => part.replace(/\r?\n$/, "") !== `- ${fact}` && !dated.has(index)).join("");
    if (next === current.text) return { changed: false as const, doc: current };
    const written = journal.write(where, MEMORY_INDEX, next, { ...who, expectedHash: current.hash });
    return { changed: true as const, doc: written.doc };
  }

  function appendLog(botId: string, text: string, who: MemoryWho & { source?: string }) {
    requireMigrated(botId);
    if (typeof text !== "string" || !text.trim()) throw new MemoryStoreError("path", "memory_log needs the text of what happened.");
    const at = now();
    const where = folder(botId);
    const path = memoryLogPath(at);
    const line = memoryLogLine(text, { now: at, ...(who.source ? { source: who.source } : {}) });
    const doc = readMemoryDoc(where, path);
    journal.write(where, path, appendLine(doc.text, line), { actor: who.actor, via: who.via, ...(who.threadId ? { threadId: who.threadId } : {}), expectedHash: doc.hash });
    return { path, line };
  }

  /** Plain-text search: lines of MEMORY.md, topics, the archive and the logs (newest day first) holding every word. */
  function search(botId: string, query: string, limit = 20) {
    requireMigrated(botId);
    const words = foldForMatch(query).split(" ").filter(Boolean);
    if (!words.length) throw new MemoryStoreError("path", "memory_search needs a few words to look for.");
    const where = folder(botId);
    const paths = [MEMORY_INDEX, ...listMemoryTopics(where).map((file) => file.path), ...listMemoryLogs(where).reverse().map((file) => file.path)];
    const hits: { path: string; line: number; text: string }[] = [];
    let total = 0;
    for (const path of paths) {
      let doc: MemoryDoc;
      try { doc = readMemoryDoc(where, path); } catch { continue; }
      doc.text.split("\n").forEach((line, index) => {
        const folded = foldForMatch(line);
        if (!words.every((word) => folded.includes(word))) return;
        total += 1;
        if (hits.length < Math.min(limit, SEARCH_MAX_HITS)) hits.push({ path, line: index + 1, text: line.length > 300 ? `${line.slice(0, 299)}…` : line });
      });
    }
    return { query, hits, total };
  }

  function topicIndex(where: MemoryFolder): string {
    return renderTopicIndex(listMemoryTopics(where).map((topic) => ({ name: topic.name, header: parseTopicHeader(readTopicHead(join(where.dir, topic.path))) })));
  }

  /** What loads at session start: MEMORY.md within the budget, the topic index and the recent log days. Synchronous,
   * for bb.agents.configure. Never throws: a bot whose files cannot be read gets its row's copy. */
  function forPrompt(bot: BotMetadata): PromptMemory {
    const today = memoryDate(now());
    try {
      if (!migrated(bot.id)) throw new Error("not migrated");
      const where = folder(bot.id);
      const memory = loadedMemory(readMemoryDoc(where, MEMORY_INDEX).text, now());
      return { memory, topicIndex: topicIndex(where), logDays: listMemoryLogs(where).slice(-RECENT_LOG_DAYS).reverse().map((file) => file.name.slice(0, -3)), today };
    } catch {
      return { memory: loadedMemory(bot.memory, now()), topicIndex: "", logDays: [], today };
    }
  }

  function overview(botId: string) {
    requireMigrated(botId);
    return memoryOverview(folder(botId));
  }

  /** What a file kind accepts from the person's editor. Logs are the bot's own record: read and delete only. */
  function assertEditable(path: string, text: string) {
    const ref = parseMemoryPath(path);
    if (ref.kind === "log") throw new MemoryStoreError("forbidden", "Work logs are the bot's record of what it did: read or delete a day, but not edit it.");
    try {
      if (ref.kind === "index") validateMemory(text);
      if (ref.kind === "thread") validateThreadNote(text);
    } catch (error) { throw new MemoryStoreError("too-large", errorText(error)); }
    return ref;
  }

  /** A whole-file save from the Memory panel, checked against the hash the person read. */
  function writeDoc(botId: string, path: string, text: string, expectedHash: string, who: MemoryWho) {
    requireMigrated(botId);
    const where = folder(botId);
    const canonical = canonicalMemoryPath(where, path);
    assertEditable(canonical, text);
    return journal.write(where, canonical, text, { ...who, expectedHash });
  }

  /** Deletes a topic, a log day or a conversation note, journaled so it can be undone. MEMORY.md is never deleted. */
  function deleteDoc(botId: string, path: string, expectedHash: string, who: MemoryWho) {
    requireMigrated(botId);
    const where = folder(botId);
    path = canonicalMemoryPath(where, path);
    const current = readMemoryDoc(where, path);
    if (!current.exists) return null;
    if (current.hash !== expectedHash) throw new MemoryStoreError("conflict", `${path} changed since you read it.`, { currentHash: current.hash });
    return journal.remove(where, path, who);
  }

  /** Puts a file back to the text a journal row left, as a new change. Unlike undo it may skip newer rows, so it is
   * checked against the hash the person last saw. */
  function restore(botId: string, entryId: string, expectedHash: string, who: MemoryWho) {
    requireMigrated(botId);
    const entry = deps.rows.get(botId, entryId);
    if (!entry) throw new MemoryStoreError("path", "No such memory change for this bot.");
    if (entry.after === null || entry.afterHash === null) throw new MemoryStoreError("forbidden", "This change deleted the file; undo it to bring the file back.");
    if (hashMemoryText(entry.after) !== entry.afterHash) throw new MemoryStoreError("forbidden", "This version contained sensitive text that was hidden, so it cannot be restored exactly.");
    assertEditable(entry.path, entry.after);
    return journal.write(folder(botId), entry.path, entry.after, { ...who, via: "restore", expectedHash });
  }

  /** The note of one conversation as it loads into that conversation; empty when there is none. Never throws. */
  function threadNote(botId: string, threadId: string): string {
    try {
      if (!migrated(botId) || !isMemoryThreadId(threadId)) return "";
      return readMemoryDoc(folder(botId), threadNotePath(threadId)).text;
    } catch {
      return "";
    }
  }

  /** A deleted conversation's note goes, with its journal rows: nothing of it is kept for another conversation. */
  function pruneThread(botId: string, threadId: string): boolean {
    if (!isMemoryThreadId(threadId) || !migrated(botId)) return false;
    const path = threadNotePath(threadId);
    const where = folder(botId);
    let removed = false;
    try { removed = deleteMemoryDoc(where, path).before !== null; } catch (error) { deps.log?.(`memory: could not remove the note of deleted thread ${threadId} for ${botId}: ${error instanceof Error ? error.message : String(error)}`); }
    try { deps.rows.purge?.(botId, path); } catch (error) { deps.log?.(`memory: could not purge journal rows of deleted thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`); }
    return removed;
  }

  return {
    migrate, migrated, read, index, overwrite, assertWritable, update, appendFact, forget, appendLog, search, forPrompt, overview,
    writeDoc, deleteDoc, restore, threadNote, pruneThread,
    entry: (botId: string, entryId: string) => deps.rows.get(botId, entryId),
    journal: (botId: string, limit = 50) => journal.list(botId, limit),
    /** `editor: true` (the Memory panel) holds an undo to the panel's own rules: never a work log, and never past
     * MEMORY.md's or a conversation note's budget. */
    undo: (botId: string, entryId: string, who: { actor?: MemoryActor; threadId?: string; editor?: boolean } = {}) => {
      requireMigrated(botId);
      const { editor, ...rest } = who;
      if (editor) {
        const entry = deps.rows.get(botId, entryId);
        if (entry) {
          const ref = parseMemoryPath(entry.path);
          if (ref.kind === "log") return { ok: false as const, error: "Work logs are the bot's record of what it did; their changes are not undone from the Memory panel." };
          // What the undo would leave: nothing for a created topic or note, empty for a created MEMORY.md, else the text before.
          const next = entry.kind === "created" ? "" : entry.before ?? "";
          try { assertEditable(entry.path, next); } catch (error) { return { ok: false as const, error: errorText(error) }; }
        }
      }
      return journal.revert(folder(botId), entryId, rest);
    },
  };
}
export type BotMemory = ReturnType<typeof createBotMemory>;
export interface PromptMemory {
  memory: ReturnType<typeof loadedMemory>;
  topicIndex: string;
  /** YYYY-MM-DD, newest first. */
  logDays: string[];
  today: string;
}

/** Bounded text for a tool reply. */
export function readSlice(text: string, offset = 0): { text: string; offset: number; nextOffset: number | null; totalChars: number } {
  const start = Math.max(0, Math.min(offset, text.length));
  const end = Math.min(text.length, start + READ_MAX_CHARS);
  return { text: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null, totalChars: text.length };
}
