// The Memory panel's server side (Wave 5): browse and edit a bot's MEMORY.md, topics, archive, work logs and
// conversation notes, and walk its journal with undo and restore. Every write is a whole-file save checked against
// the hash the person read; a mismatch comes back as a conflict carrying the current text, never as a lost write.
import { join } from "node:path";
import { MEMORY_MAX_CHARS, MEMORY_MAX_LINES, THREAD_NOTE_MAX_CHARS, THREAD_NOTE_MAX_LINES } from "../memory-limit";
import type { BotMemory } from "./bot-memory";
import type { MemoryJournalEntry } from "./journal";
import { MemoryStoreError, parseMemoryPath, readMemoryDoc, type MemoryDoc, type MemoryDocKind } from "./store";
import { parseTopicHeader, readTopicHead } from "./topics";

export const MEMORY_PANEL_JOURNAL_MAX = 200;
const PERSON = { actor: "person" as const, via: "editor" };

export interface MemoryPanelDeps {
  memory: BotMemory;
  /** The bot's private folder (lib/private-state.ts). */
  folder: (botId: string) => string;
  /** Moves the bot's memory into its files if it has not yet, serialised with every other write. */
  prepare: (botId: string) => Promise<unknown>;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  publish: () => void;
  /** Whether a conversation still exists and is not deleted; a deleted one's note is never written back. */
  threadAlive?: (threadId: string) => Promise<boolean>;
  /** Synchronous: BB reported this thread deleted (checked again inside the bot's queue, just before the write). */
  threadDeleted?: (threadId: string) => boolean;
}

export interface MemoryPanelDoc { path: string; kind: MemoryDocKind; text: string; hash: string; exists: boolean; editable: boolean; maxChars: number | null; maxLines: number | null }
export type MemorySaveResult = { status: "saved"; doc: MemoryPanelDoc } | { status: "conflict"; doc: MemoryPanelDoc };

function limits(kind: MemoryDocKind) {
  if (kind === "index") return { maxChars: MEMORY_MAX_CHARS, maxLines: MEMORY_MAX_LINES };
  if (kind === "thread") return { maxChars: THREAD_NOTE_MAX_CHARS, maxLines: THREAD_NOTE_MAX_LINES };
  return { maxChars: null, maxLines: null };
}
function panelDoc(doc: MemoryDoc): MemoryPanelDoc {
  const { kind } = parseMemoryPath(doc.path);
  return { path: doc.path, kind, text: doc.text, hash: doc.hash, exists: doc.exists, editable: kind !== "log", ...limits(kind) };
}
function journalView(entry: MemoryJournalEntry, liveHash: string | null) {
  const { before: _before, after, beforeHash: _beforeHash, botId: _botId, ...rest } = entry;
  return {
    ...rest,
    // Undo needs the file to still be what this row left; restore needs the row's text kept exactly.
    current: entry.afterHash === liveHash,
    restorable: after !== null && entry.afterHash !== null && entry.kind !== "deleted" && parseMemoryPath(entry.path).kind !== "log",
  };
}

const DELETED_NOTE = "This conversation was deleted, so its note was removed and cannot be saved again.";
const noteThread = (path: string) => { const ref = parseMemoryPath(path); return ref.kind === "thread" ? ref.name.slice(0, -".md".length) : null; };

export function createMemoryPanel(deps: MemoryPanelDeps) {
  /** Before the queue: the thread must still exist. Inside it: BB must not have reported it deleted meanwhile. */
  async function noteWritable(path: string) {
    const threadId = noteThread(path);
    if (threadId && deps.threadAlive && !(await deps.threadAlive(threadId))) throw new Error(DELETED_NOTE);
  }
  function noteStillWritable(path: string) {
    const threadId = noteThread(path);
    if (threadId && deps.threadDeleted?.(threadId)) throw new Error(DELETED_NOTE);
  }
  const ready = async (botId: string) => { if (!deps.memory.migrated(botId)) await deps.prepare(botId); };
  const where = (botId: string) => ({ botId, dir: deps.folder(botId) });
  const read = (botId: string, path: string) => panelDoc(deps.memory.read(botId, path));
  /** Runs one write; a stale hash returns the file as it is now instead of throwing. */
  function saving(botId: string, path: string, write: () => unknown): MemorySaveResult {
    try {
      write();
    } catch (error) {
      if (error instanceof MemoryStoreError && error.code === "conflict") return { status: "conflict", doc: read(botId, path) };
      throw error;
    }
    deps.publish();
    return { status: "saved", doc: read(botId, path) };
  }

  return {
    async overview(botId: string) {
      await ready(botId);
      return deps.serial(botId, async () => {
        const overview = deps.memory.overview(botId);
        const folder = where(botId);
        const topics = overview.topics.map((file) => {
          let header: ReturnType<typeof parseTopicHeader> = { aliases: [] };
          try { header = parseTopicHeader(readTopicHead(join(folder.dir, file.path))); } catch { /* a topic that cannot be read shows by name */ }
          return { ...file, title: header.title ?? null, description: header.description ?? null, aliases: header.aliases.slice(0, 12) };
        });
        const threads = overview.threads.map((file) => ({ ...file, threadId: file.name.slice(0, -".md".length) }));
        // Newest day first: the panel lists recent work at the top.
        return { botId, index: overview.index, topics, logs: [...overview.logs].reverse(), threads };
      });
    },
    async read(botId: string, path: string) {
      await ready(botId);
      return deps.serial(botId, async () => read(botId, path));
    },
    async write(botId: string, path: string, text: string, expectedHash: string) {
      await ready(botId);
      await noteWritable(path);
      return deps.serial(botId, async () => { noteStillWritable(path); return saving(botId, path, () => deps.memory.writeDoc(botId, path, text, expectedHash, PERSON)); });
    },
    async remove(botId: string, path: string, expectedHash: string) {
      await ready(botId);
      return deps.serial(botId, async () => saving(botId, path, () => deps.memory.deleteDoc(botId, path, expectedHash, PERSON)));
    },
    async journal(botId: string, path: string | undefined, limit: number) {
      await ready(botId);
      return deps.serial(botId, async () => {
        const rows = deps.memory.journal(botId, Math.min(limit, MEMORY_PANEL_JOURNAL_MAX) * (path ? 4 : 1));
        const entries = (path ? rows.filter((row) => row.path === path) : rows).slice(0, limit);
        const folder = where(botId);
        const live = new Map<string, string | null>();
        for (const entry of entries) {
          if (live.has(entry.path)) continue;
          try { const doc = readMemoryDoc(folder, entry.path); live.set(entry.path, doc.exists ? doc.hash : null); } catch { live.set(entry.path, null); }
        }
        return {
          entries: entries.map((entry) => journalView(entry, live.get(entry.path) ?? null)),
          liveHashes: Object.fromEntries(live),
        };
      });
    },
    async undo(botId: string, entryId: string) {
      await ready(botId);
      const target = deps.memory.entry(botId, entryId);
      if (target) await noteWritable(target.path);
      return deps.serial(botId, async () => {
        if (target) noteStillWritable(target.path);
        const result = deps.memory.undo(botId, entryId, { actor: "person", editor: true });
        if (!result.ok) throw new Error(result.error);
        deps.publish();
        return { ok: true as const, path: result.doc.path };
      });
    },
    async restore(botId: string, entryId: string, expectedHash: string | null) {
      await ready(botId);
      const target = deps.memory.entry(botId, entryId);
      if (target) await noteWritable(target.path);
      return deps.serial(botId, async () => {
        const entry = deps.memory.entry(botId, entryId);
        if (!entry) throw new Error("No such memory change for this bot.");
        noteStillWritable(entry.path);
        // A file that is gone now has the hash of empty text, as readMemoryDoc reports it.
        const current = readMemoryDoc(where(botId), entry.path);
        return saving(botId, entry.path, () => deps.memory.restore(botId, entryId, expectedHash ?? (current.exists ? "" : current.hash), PERSON));
      });
    },
  };
}
export type MemoryPanel = ReturnType<typeof createMemoryPanel>;
