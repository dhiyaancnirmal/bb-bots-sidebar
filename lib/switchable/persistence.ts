// Bridge state on disk, in the plugin's data dir: one file per BB thread under threads/, plus
// model-names.json. BB runs one bridge per workspace and they all share this dir, so state is
// never kept as one file a second bridge could overwrite with its own stale copy. Every write is
// atomic (O_EXCL temp file, fsync, rename) with 0600, so a crash mid-write never truncates a file.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../memory/atomic";
import type { BridgePersistence, ThreadState } from "./bridge";

export const STATE_MODE = 0o600;
/** Thread files kept on disk; the least recently written go first. */
export const MAX_THREAD_FILES = 500;
const PRUNE_EVERY = 50;

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** A thread id as a file name: BB's ids pass through; anything else becomes its digest. */
export function threadFileName(threadId: string): string {
  const safe = /^[A-Za-z0-9_-]{1,128}$/.test(threadId) && !/^\.+$/.test(threadId);
  return `${safe ? threadId : `h-${createHash("sha256").update(threadId).digest("hex").slice(0, 32)}`}.json`;
}

export function filePersistence(dir: string): BridgePersistence {
  const threadsDir = join(dir, "threads");
  /** Written by builds before per-thread files; read only, as a fallback. */
  const legacyPath = join(dir, "threads.json");
  const namesPath = join(dir, "model-names.json");
  let saves = 0;
  const write = (path: string, value: unknown) => {
    writeFileAtomic(path, JSON.stringify(value), { mode: STATE_MODE });
    // A file an older build wrote with looser permissions is tightened on the next save.
    try { chmodSync(path, STATE_MODE); } catch {}
  };
  function prune() {
    let names: string[];
    try { names = readdirSync(threadsDir).filter((name) => name.endsWith(".json")); } catch { return; }
    if (names.length <= MAX_THREAD_FILES) return;
    const aged = names.map((name) => {
      try { return { name, at: statSync(join(threadsDir, name)).mtimeMs }; } catch { return { name, at: 0 }; }
    }).sort((a, b) => a.at - b.at);
    for (const { name } of aged.slice(0, names.length - MAX_THREAD_FILES)) {
      try { unlinkSync(join(threadsDir, name)); } catch {}
    }
  }
  return {
    loadThread(threadId) {
      return readJson<ThreadState>(join(threadsDir, threadFileName(threadId)))
        ?? readJson<Record<string, ThreadState>>(legacyPath)?.[threadId]
        ?? null;
    },
    saveThread(threadId, state) {
      mkdirSync(threadsDir, { recursive: true, mode: 0o700 });
      write(join(threadsDir, threadFileName(threadId)), state);
      if (++saves % PRUNE_EVERY === 0) prune();
    },
    loadModelNames: () => readJson(namesPath) ?? {},
    saveModelNames(names) {
      // Another workspace's bridge may have learned names this one has not: merge, newest wins.
      write(namesPath, { ...(readJson<Record<string, string>>(namesPath) ?? {}), ...names });
    },
  };
}
