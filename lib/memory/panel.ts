// The Memory panel's server side (Wave 5): browse and edit a bot's MEMORY.md, topics, archive, work logs and
// conversation notes, and walk its journal with undo and restore. Every write is a whole-file save checked against
// the hash the person read; a mismatch comes back as a conflict carrying the current text, never as a lost write.
import { join } from "node:path";

import { memoryJournalEntrySchema, type MemoryPanelDoc, type MemorySave } from "../../contract";
import { MEMORY_MAX_CHARS, MEMORY_MAX_LINES, THREAD_NOTE_MAX_CHARS, THREAD_NOTE_MAX_LINES } from "../memory-limit";
import type { BotMemory } from "./bot-memory";
import { MemoryStoreError, parseMemoryPath, readMemoryDoc, type MemoryDoc } from "./store";
import { parseTopicHeader, readTopicHead } from "./topics";

const PERSON = { actor: "person" as const, via: "editor" };
/** A journal row as the panel shows it: no kept texts. */
const journalRow = memoryJournalEntrySchema.omit({ current: true, restorable: true }).strip();

export type MemoryPanelDeps = {
  memory: BotMemory;
  /** Moves the bot's memory into its files if it has not yet, serialised with every other write. */
  prepare: (botId: string) => Promise<unknown>;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  publish: () => void;
  /** Whether a conversation still exists and is not deleted; a deleted one's note is never written back. */
  threadAlive: (threadId: string) => Promise<boolean>;
  /** Synchronous: BB reported this thread deleted (checked again inside the bot's queue, just before the write). */
  threadDeleted: (threadId: string) => boolean;
};

function panelDoc(doc: MemoryDoc): MemoryPanelDoc {
  const { kind } = parseMemoryPath(doc.path);
  const limits = kind === "index" ? { maxChars: MEMORY_MAX_CHARS, maxLines: MEMORY_MAX_LINES } : kind === "thread" ? { maxChars: THREAD_NOTE_MAX_CHARS, maxLines: THREAD_NOTE_MAX_LINES } : { maxChars: null, maxLines: null };
  return { ...doc, kind, editable: kind !== "log", ...limits };
}

const DELETED_NOTE = "This conversation was deleted, so its note was removed and cannot be saved again.";
const noteThread = (path: string) => { const ref = parseMemoryPath(path); return ref.kind === "thread" ? ref.name.slice(0, -".md".length) : null; };

export function createMemoryPanel({ memory, prepare, serial, publish, threadAlive, threadDeleted }: MemoryPanelDeps) {
  /** Ready, then the bot's queue. A note's thread must still exist before the queue (and stillWritable checks, inside
   * it, that BB has not reported it deleted meanwhile). */
  async function queued<T>(botId: string, notePath: string | null, run: () => T): Promise<T> {
    if (!memory.migrated(botId)) await prepare(botId);
    const threadId = notePath === null ? null : noteThread(notePath);
    if (threadId !== null && !(await threadAlive(threadId))) throw new Error(DELETED_NOTE);
    return serial(botId, () => new Promise<T>((resolve) => { resolve(run()); }));
  }
  function stillWritable(path: string) {
    const threadId = noteThread(path);
    if (threadId !== null && threadDeleted(threadId)) throw new Error(DELETED_NOTE);
  }
  const folder = (botId: string) => ({ botId, dir: memory.folder(botId) });
  const read = (botId: string, path: string) => panelDoc(memory.read(botId, path));
  /** Runs one write; a stale hash returns the file as it is now instead of throwing. */
  function saving(botId: string, path: string, write: () => unknown): MemorySave {
    try {
      write();
    } catch (error) {
      if (error instanceof MemoryStoreError && error.code === "conflict") return { status: "conflict", doc: read(botId, path) };
      throw error;
    }
    publish();
    return { status: "saved", doc: read(botId, path) };
  }

  return {
    overview: (botId: string) => queued(botId, null, () => {
      const overview = memory.overview(botId);
      const topics = overview.topics.map((file) => {
        // A topic that cannot be read shows by name.
        const header = parseTopicHeader(readTopicHead(join(memory.folder(botId), file.path)));
        return { ...file, title: header.title ?? null, description: header.description ?? null, aliases: header.aliases.slice(0, 12) };
      });
      const threads = overview.threads.map((file) => ({ ...file, threadId: file.name.slice(0, -".md".length) }));
      // Newest day first: the panel lists recent work at the top.
      return { botId, index: overview.index, topics, logs: [...overview.logs].reverse(), threads };
    }),
    read: (botId: string, path: string) => queued(botId, null, () => read(botId, path)),
    write: (botId: string, path: string, text: string, expectedHash: string) =>
      queued(botId, path, () => {
        stillWritable(path);
        return saving(botId, path, () => memory.writeDoc(botId, path, text, expectedHash, PERSON));
      }),
    remove: (botId: string, path: string, expectedHash: string) =>
      queued(botId, null, () => saving(botId, path, () => memory.deleteDoc(botId, path, expectedHash, PERSON))),
    async journal(botId: string, path: string | undefined, limit: number) {
      return queued(botId, null, () => {
        const rows = memory.journal(botId, Math.min(limit, 200) * (path === undefined ? 1 : 4));
        const entries = (path === undefined ? rows : rows.filter((row) => row.path === path)).slice(0, limit);
        const live = new Map<string, string | null>();
        for (const entry of entries) {
          if (live.has(entry.path)) continue;
          try { const doc = readMemoryDoc(folder(botId), entry.path); live.set(entry.path, doc.exists ? doc.hash : null); } catch { live.set(entry.path, null); }
        }
        return {
          entries: entries.map((entry) => ({
            ...journalRow.parse(entry),
            // Undo needs the file to still be what this row left; restore needs the row's text kept exactly.
            current: entry.afterHash === (live.get(entry.path) ?? null),
            restorable: entry.after !== null && entry.afterHash !== null && entry.kind !== "deleted" && parseMemoryPath(entry.path).kind !== "log",
          })),
          liveHashes: Object.fromEntries(live),
        };
      });
    },
    async undo(botId: string, entryId: string) {
      if (!memory.migrated(botId)) await prepare(botId);
      const target = memory.entry(botId, entryId);
      return queued(botId, target?.path ?? null, () => {
        if (target) stillWritable(target.path);
        const result = memory.undo(botId, entryId, { actor: "person", editor: true });
        if (!result.ok) throw new Error(result.error);
        publish();
        return { ok: true as const, path: result.doc.path };
      });
    },
    async restore(botId: string, entryId: string, expectedHash: string | null) {
      if (!memory.migrated(botId)) await prepare(botId);
      return queued(botId, memory.entry(botId, entryId)?.path ?? null, () => {
        const entry = memory.entry(botId, entryId);
        if (!entry) throw new Error("No such memory change for this bot.");
        stillWritable(entry.path);
        // A file that is gone now has the hash of empty text, as readMemoryDoc reports it.
        const current = readMemoryDoc(folder(botId), entry.path);
        return saving(botId, entry.path, () => memory.restore(botId, entryId, expectedHash ?? (current.exists ? "" : current.hash), PERSON));
      });
    },
  };
}
export type MemoryPanel = ReturnType<typeof createMemoryPanel>;
