// A bot's memory: plain files in its private folder, every write journaled. The files are the source of truth; the
// bot row's old `memory` column is read once, by the migration, and kept untouched as a backup.
import { join } from "node:path";

import type { BotMetadata } from "../../contract";
import { errorText, sha256 } from "../kernel";
import { validateMemory, validateThreadNote } from "../memory-limit";
import { foldForMatch, parseMemoryEntries } from "./entries";
import { createMemoryJournal, type MemoryActor, type MemoryJournalRows, type MemoryWho, type RevertResult } from "./journal";
import { appendLine, editMemoryText, loadedMemory, memoryDate, memoryLogLine, memoryLogPath, planFactAppend, planIndexUpdate, type MemoryRefusal, type MemoryUpdateInput, type MemoryUpdatePlan } from "./notes";
import { redactSecretsInText } from "./redact";
import {
  ARCHIVE_PATH, LOG_DAY, MEMORY_INDEX, MemoryStoreError, PLAIN_ID, canonicalMemoryPath, deleteMemoryDoc, ensureMemoryFolder, isMemoryTopicName, listMemoryFiles,
  memoryOverview, parseMemoryPath, readMemoryDoc, resolveMemoryPath, threadNotePath, writeMemoryDoc, type MemoryFolder,
} from "./store";
import { newTopicText, parseTopicHeader, readTopicHead, renderTopicIndex } from "./topics";

export { MemoryStoreError } from "./store";
export type { MemoryJournalEntry, MemoryWho } from "./journal";

/** Where the migration marker lives: one bot_state key per bot. */
export const memoryMarkerKey = (botId: string) => `memory-files:${botId}`;
export type MemoryMarker = { migratedAt: number; rowSha256: string; fileSha256: string };
const MIGRATION_ROW = "This row moved the bot's memory out of the database into MEMORY.md. Undoing it would empty the bot's memory; the database copy is kept.";

export type BotMemoryDeps = {
  folder: (botId: string) => string;
  rows: MemoryJournalRows;
  state: <T>(key: string) => T | null;
  setState: (key: string, value: unknown) => void;
  log?: (line: string) => void;
};

export const SEARCH_MAX_HITS = 50;
const READ_MAX_CHARS = 24_000;

/** A topic as the bot names it: "clients", "clients.md" or "memory/clients.md". */
export function topicPath(topic: string): string {
  const name = topic.trim().replace(/^memory\//i, "");
  const file = /\.md$/i.test(name) ? name : `${name}.md`;
  // "Archive" and "archive.md" are one file on a case-insensitive disk: the archive has one reserved spelling.
  if (file.toLowerCase() === "archive.md") return ARCHIVE_PATH;
  if (!isMemoryTopicName(file)) throw new MemoryStoreError("path", `not a topic name: ${JSON.stringify(topic)}. Use letters, numbers, spaces, dots, dashes or underscores, with no slashes.`);
  return `memory/${file}`;
}

export function logPath(day: string): string {
  if (!LOG_DAY.test(day.trim())) throw new MemoryStoreError("path", `not a log day: ${JSON.stringify(day)}. Use YYYY-MM-DD.`);
  return `memory/log/${day.trim()}.md`;
}

/** Bounded text for a tool reply. */
export function readSlice(text: string, offset = 0): { text: string; offset: number; nextOffset: number | null; totalChars: number } {
  const start = Math.max(0, Math.min(offset, text.length));
  const end = Math.min(text.length, start + READ_MAX_CHARS);
  return { text: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null, totalChars: text.length };
}

const refused = (plan: MemoryRefusal) => new MemoryStoreError(plan.code === "conflict" ? "conflict" : "path", plan.error);
/** A who for the journal, its source (the conversation) left out. */
const journalWho = ({ actor, via, threadId }: MemoryWho): MemoryWho => ({ actor, via, ...(threadId === undefined || threadId === "" ? {} : { threadId }) });
const notesOpts = (who: { source?: string }) => ({ now: new Date(), ...(who.source === undefined || who.source === "" ? {} : { source: who.source }) });
/** A size limit (MEMORY.md's, a conversation note's) as the store reports it. */
function withinLimit(check: () => unknown): void {
  try { check(); } catch (error) { throw new MemoryStoreError("too-large", errorText(error)); }
}

export type MemoryUpdateResult = { path: string; entry: string | null; moved: string[]; truncated: boolean };

export function createBotMemory(deps: BotMemoryDeps) {
  const journal = createMemoryJournal(deps.rows, deps.log);
  const folder = (botId: string): MemoryFolder => ({ botId, dir: deps.folder(botId) });
  const migrated = (botId: string) => deps.state<unknown>(memoryMarkerKey(botId)) !== null;
  /** The bot's folder, once its memory has moved into files. */
  function ready(botId: string): MemoryFolder {
    if (!migrated(botId)) throw new MemoryStoreError("not-ready", "This bot's memory has not moved to its files yet. Try again in a moment.");
    return folder(botId);
  }

  /**
   * Moves the row's memory into MEMORY.md once. Idempotent: a marked bot is skipped, and a file that already holds the
   * row's text, redacted, is marked without a write (the old mirror exported the row unredacted, so an export holding
   * a secret is rewritten). Additive: the row is never changed. Whether it wrote anything.
   */
  function migrate(bot: BotMetadata): boolean {
    if (migrated(bot.id)) return false;
    const where = folder(bot.id);
    ensureMemoryFolder(where);
    const current = readMemoryDoc(where, MEMORY_INDEX);
    // A new bot, or one that never had memory: an empty file, with nothing to journal.
    const empty = !current.exists && bot.memory === "";
    const changed = empty || current.text !== redactSecretsInText(bot.memory);
    let text = current.text;
    if (empty) writeMemoryDoc(where, MEMORY_INDEX, "");
    else if (changed) text = journal.write(where, MEMORY_INDEX, bot.memory, { actor: "import", via: "migration", irreversible: MIGRATION_ROW }).doc.text;
    deps.setState(memoryMarkerKey(bot.id), { migratedAt: Date.now(), rowSha256: sha256(bot.memory), fileSha256: sha256(text) } satisfies MemoryMarker);
    return changed;
  }

  /** MEMORY.md as it is now; before the migration, the row's copy. */
  function index(bot: BotMetadata): { text: string; hash: string } {
    if (!migrated(bot.id)) return { text: bot.memory, hash: sha256(bot.memory) };
    const doc = readMemoryDoc(folder(bot.id), MEMORY_INDEX);
    return { text: doc.text, hash: doc.hash };
  }

  /** One MEMORY.md change planned against it and the archive, the archive written first, so a line never leaves
   * MEMORY.md before it is in the archive. No await between reading the files and replacing them. */
  function writeIndexPlan(where: MemoryFolder, planFor: (current: string, archive: string) => MemoryUpdatePlan, who: MemoryWho): MemoryUpdateResult {
    const current = readMemoryDoc(where, MEMORY_INDEX);
    const archive = readMemoryDoc(where, ARCHIVE_PATH);
    const plan = planFor(current.text, archive.text);
    if (!plan.ok) throw refused(plan);
    if (plan.archiveNext !== null) journal.write(where, ARCHIVE_PATH, plan.archiveNext, { ...who, expectedHash: archive.hash });
    journal.write(where, MEMORY_INDEX, plan.next, { ...who, expectedHash: current.hash });
    return { path: MEMORY_INDEX, entry: plan.entry, moved: plan.moved, truncated: plan.truncated };
  }

  /** One memory_update to a topic file or the calling conversation's own note: the file's text edited, a missing
   * topic created by its first append. */
  function updateFile(where: MemoryFolder, path: string, change: MemoryUpdateInput & { title?: string; description?: string }, who: MemoryWho & { source?: string }, limit: (text: string) => unknown): MemoryUpdateResult {
    const doc = readMemoryDoc(where, path);
    const creating = path.startsWith("memory/threads/") ? false : !doc.exists || doc.text.trim() === "";
    if (creating && change.action !== "append") throw new MemoryStoreError("conflict", `${path} does not exist yet; append to create it.`);
    const edit = editMemoryText(creating ? "" : doc.text, change, notesOpts(who));
    if (!edit.ok) throw refused(edit);
    const title = change.title?.trim() ?? "";
    const next = creating ? newTopicText(title === "" ? path.slice("memory/".length, -".md".length) : title, change.description, edit.entry ?? "") : edit.next;
    withinLimit(() => limit(next));
    journal.write(where, path, next, { ...journalWho(who), expectedHash: doc.hash });
    return { path, entry: edit.entry, moved: [], truncated: false };
  }

  /** One memory_update: MEMORY.md by default, a topic file when `topic` is named, the calling conversation's own note
   * when `thread` is set. */
  function update(botId: string, change: MemoryUpdateInput & { topic?: string; title?: string; description?: string; thread?: boolean }, who: MemoryWho & { source?: string }): MemoryUpdateResult {
    const where = ready(botId);
    if (change.thread === true) {
      if (change.topic !== undefined) throw new MemoryStoreError("path", "Give topic or thread, not both.");
      if (who.threadId === undefined || who.threadId === "") throw new MemoryStoreError("path", "Only a conversation has its own note.");
      return updateFile(where, threadNotePath(who.threadId), change, who, validateThreadNote);
    }
    if (change.topic !== undefined) {
      const path = canonicalMemoryPath(where, topicPath(change.topic));
      if (path === ARCHIVE_PATH && change.action !== "remove") throw new MemoryStoreError("forbidden", "memory/archive.md is filled by MEMORY.md's budget; only remove works on it.");
      return updateFile(where, path, change, who, () => undefined);
    }
    return writeIndexPlan(where, (current, archive) => planIndexUpdate(current, archive, change, notesOpts(who)), journalWho(who));
  }

  /** What a file kind accepts from the person's editor. Logs are the bot's own record: read and delete only. */
  function assertEditable(path: string, text: string) {
    const { kind } = parseMemoryPath(path);
    if (kind === "log") throw new MemoryStoreError("forbidden", "Work logs are the bot's record of what it did: read or delete a day, but not edit it.");
    withinLimit(() => kind === "index" ? validateMemory(text) : kind === "thread" ? validateThreadNote(text) : text);
  }

  /** The note of one conversation as it loads into that conversation; empty when there is none. Never throws. */
  function threadNote(botId: string, threadId: string): string {
    try {
      return migrated(botId) && PLAIN_ID.test(threadId) ? readMemoryDoc(folder(botId), threadNotePath(threadId)).text : "";
    } catch {
      return "";
    }
  }

  return {
    migrate, migrated, index, update, threadNote,
    read: (botId: string, path: string) => {
      const where = ready(botId);
      return readMemoryDoc(where, canonicalMemoryPath(where, path));
    },
    folder: (botId: string) => folder(botId).dir,
    overview: (botId: string) => memoryOverview(ready(botId)),
    entry: (botId: string, entryId: string) => deps.rows.get(botId, entryId),
    journal: (botId: string, limit = 50) => journal.list(botId, limit),

    /** A whole-file save of MEMORY.md (editor, raw-state RPC, bot_update_state overwrite): checked against the hash the
     * writer read, and never past what loads. */
    overwrite(botId: string, content: string, expectedHash: string | undefined, who: MemoryWho) {
      const where = ready(botId);
      validateMemory(content);
      return journal.write(where, MEMORY_INDEX, content, { ...who, ...(expectedHash === undefined ? {} : { expectedHash }) });
    },

    /** Throws now what overwrite() would throw for reasons other than a disk error, so a caller that saves other state
     * first (the editor's bot_update) can refuse before writing anything. */
    assertWritable(botId: string, content: string) {
      const where = ready(botId);
      validateMemory(content);
      ensureMemoryFolder(where);
      resolveMemoryPath(where, MEMORY_INDEX);
    },

    /** bot_update_state memory/append: the exact fact as one dated entry of MEMORY.md (planFactAppend). */
    appendFact(botId: string, fact: string, who: MemoryWho & { source?: string }) {
      return writeIndexPlan(ready(botId), (current, archive) => planFactAppend(current, archive, fact, notesOpts(who)), journalWho(who));
    },

    /** bot_update_state memory/forget: every line of MEMORY.md that is exactly this fact, as `- fact` or a dated entry.
     * Whether it changed. */
    forget(botId: string, fact: string, who: MemoryWho): boolean {
      const where = ready(botId);
      const current = readMemoryDoc(where, MEMORY_INDEX);
      const dated = new Set(parseMemoryEntries(current.text).filter((entry) => entry.end === entry.line + 1 && entry.body === fact).map((entry) => entry.line));
      const next = current.text.split(/(?<=\n)/).filter((part, index) => part.replace(/\r?\n$/, "") !== `- ${fact}` && !dated.has(index)).join("");
      if (next === current.text) return false;
      journal.write(where, MEMORY_INDEX, next, { ...who, expectedHash: current.hash });
      return true;
    },

    appendLog(botId: string, text: string, who: MemoryWho & { source?: string }) {
      const where = ready(botId);
      if (text.trim() === "") throw new MemoryStoreError("path", "memory_log needs the text of what happened.");
      const opts = notesOpts(who);
      const path = memoryLogPath(opts.now);
      const line = memoryLogLine(text, opts);
      const doc = readMemoryDoc(where, path);
      journal.write(where, path, appendLine(doc.text, line), { ...journalWho(who), expectedHash: doc.hash });
      return { path, line };
    },

    /** Plain-text search: lines of MEMORY.md, topics, the archive and the logs (newest day first) holding every word. */
    search(botId: string, query: string, limit = 20) {
      const where = ready(botId);
      const words = foldForMatch(query).split(" ").filter((word) => word !== "");
      if (words.length === 0) throw new MemoryStoreError("path", "memory_search needs a few words to look for.");
      const paths = [MEMORY_INDEX, ...listMemoryFiles(where, "topic").map((file) => file.path), ...listMemoryFiles(where, "log").reverse().map((file) => file.path)];
      const hits: { path: string; line: number; text: string }[] = [];
      let total = 0;
      for (const path of paths) {
        let text: string;
        try { text = readMemoryDoc(where, path).text; } catch { continue; }
        text.split("\n").forEach((line, index) => {
          const folded = foldForMatch(line);
          if (!words.every((word) => folded.includes(word))) return;
          total += 1;
          if (hits.length < Math.min(limit, SEARCH_MAX_HITS)) hits.push({ path, line: index + 1, text: line.length > 300 ? `${line.slice(0, 299)}…` : line });
        });
      }
      return { query, hits, total };
    },

    /** What loads at session start: MEMORY.md within the budget, the topic index and the recent log days. Synchronous,
     * for bb.agents.configure. Never throws: a bot whose files cannot be read gets its row's copy. */
    forPrompt(bot: BotMetadata): PromptMemory {
      const today = memoryDate(new Date());
      try {
        const where = ready(bot.id);
        const memory = loadedMemory(readMemoryDoc(where, MEMORY_INDEX).text, new Date());
        const topics = listMemoryFiles(where, "topic").map((topic) => ({ name: topic.name, header: parseTopicHeader(readTopicHead(join(where.dir, topic.path))) }));
        return { memory, topicIndex: renderTopicIndex(topics), logDays: listMemoryFiles(where, "log").slice(-7).reverse().map((file) => file.name.slice(0, -3)), today };
      } catch {
        return { memory: loadedMemory(bot.memory, new Date()), topicIndex: "", logDays: [], today };
      }
    },

    /** A whole-file save from the Memory panel, checked against the hash the person read. */
    writeDoc(botId: string, path: string, text: string, expectedHash: string, who: MemoryWho) {
      const where = ready(botId);
      const canonical = canonicalMemoryPath(where, path);
      assertEditable(canonical, text);
      return journal.write(where, canonical, text, { ...who, expectedHash });
    },

    /** Deletes a topic, a log day or a conversation note, journaled so it can be undone. MEMORY.md is never deleted. */
    deleteDoc(botId: string, path: string, expectedHash: string, who: MemoryWho) {
      const where = ready(botId);
      const canonical = canonicalMemoryPath(where, path);
      const current = readMemoryDoc(where, canonical);
      if (!current.exists) return null;
      if (current.hash !== expectedHash) throw new MemoryStoreError("conflict", `${canonical} changed since you read it.`, current.hash);
      return journal.remove(where, canonical, who);
    },

    /** Puts a file back to the text a journal row left, as a new change. Unlike undo it may skip newer rows, so it is
     * checked against the hash the person last saw. */
    restore(botId: string, entryId: string, expectedHash: string, who: MemoryWho) {
      const where = ready(botId);
      const entry = deps.rows.get(botId, entryId);
      if (!entry) throw new MemoryStoreError("path", "No such memory change for this bot.");
      if (entry.after === null || entry.afterHash === null) throw new MemoryStoreError("forbidden", "This change deleted the file; undo it to bring the file back.");
      if (sha256(entry.after) !== entry.afterHash) throw new MemoryStoreError("forbidden", "This version contained sensitive text that was hidden, so it cannot be restored exactly.");
      assertEditable(entry.path, entry.after);
      return journal.write(where, entry.path, entry.after, { ...who, via: "restore", expectedHash });
    },

    /** Undoes one journal row (journal.ts revert). `editor: true` (the Memory panel) holds an undo to the panel's own
     * rules: never a work log, and never past MEMORY.md's or a conversation note's budget. */
    undo(botId: string, entryId: string, who: { actor?: MemoryActor; threadId?: string; editor?: boolean } = {}): RevertResult {
      const where = ready(botId);
      const { editor = false, ...rest } = who;
      const entry = editor ? deps.rows.get(botId, entryId) : null;
      if (entry && parseMemoryPath(entry.path).kind === "log") return { ok: false, error: "Work logs are the bot's record of what it did; their changes are not undone from the Memory panel." };
      // What the undo would leave: nothing for a created topic or note, empty for a created MEMORY.md, else the text before.
      if (entry) try { assertEditable(entry.path, entry.kind === "created" ? "" : entry.before ?? ""); } catch (error) { return { ok: false, error: errorText(error) }; }
      return journal.revert(where, entryId, rest);
    },

    /** A deleted conversation's note goes, with its journal rows: nothing of it is kept for another conversation. */
    pruneThread(botId: string, threadId: string): boolean {
      if (!PLAIN_ID.test(threadId) || !migrated(botId)) return false;
      const path = threadNotePath(threadId);
      let removed = false;
      try { removed = deleteMemoryDoc(folder(botId), path).before !== null; } catch (error) { deps.log?.(`memory: could not remove the note of deleted thread ${threadId} for ${botId}: ${errorText(error)}`); }
      try { deps.rows.purge(botId, path); } catch (error) { deps.log?.(`memory: could not purge journal rows of deleted thread ${threadId}: ${errorText(error)}`); }
      return removed;
    },
  };
}
export type BotMemory = ReturnType<typeof createBotMemory>;
export type PromptMemory = {
  memory: ReturnType<typeof loadedMemory>;
  topicIndex: string;
  /** YYYY-MM-DD, newest first. */
  logDays: string[];
  today: string;
};
