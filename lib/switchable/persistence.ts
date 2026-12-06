// Bridge state on disk, in the plugin's data dir: one file per BB thread under threads/, plus
// model-names.json. BB runs one bridge per workspace and they all share this dir, so state is
// never kept as one file a second bridge could overwrite with its own stale copy. Every write is
// atomic (O_EXCL temp file, fsync, rename) with 0600, so a crash mid-write never truncates a file.
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { safeJson, sha256 } from "../kernel";
import { writeFileAtomic } from "../memory/atomic";
import type { BridgePersistence } from "./bridge";

export const STATE_MODE = 0o600;
/** Thread files kept on disk; the least recently written go first. */
export const MAX_THREAD_FILES = 500;
const PRUNE_EVERY = 50;
const jsonObject = z.record(z.string(), z.unknown());

function readJson(path: string): unknown {
  try { return safeJson(readFileSync(path, "utf8")); } catch { return undefined; }
}

/** A thread id as a file name: BB's ids pass through; anything else becomes its digest. */
export function threadFileName(threadId: string): string {
  const safe = /^[A-Za-z0-9_-]{1,128}$/.test(threadId) && !/^\.+$/.test(threadId);
  return `${safe ? threadId : `h-${sha256(threadId).slice(0, 32)}`}.json`;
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
    try { chmodSync(path, STATE_MODE); } catch { /* the next save tries again */ }
  };
  const mtime = (name: string) => {
    try { return statSync(join(threadsDir, name)).mtimeMs; } catch { return 0; }
  };
  function prune() {
    let names: string[];
    try { names = readdirSync(threadsDir).filter((name) => name.endsWith(".json")); } catch { return; }
    if (names.length <= MAX_THREAD_FILES) return;
    const aged = names.map((name) => ({ name, at: mtime(name) })).sort((a, b) => a.at - b.at);
    for (const { name } of aged.slice(0, names.length - MAX_THREAD_FILES)) {
      try { unlinkSync(join(threadsDir, name)); } catch { /* already gone */ }
    }
  }
  return {
    loadThread: (threadId) => readJson(join(threadsDir, threadFileName(threadId))) ?? jsonObject.safeParse(readJson(legacyPath)).data?.[threadId] ?? null,
    saveThread(threadId, state) {
      mkdirSync(threadsDir, { recursive: true, mode: 0o700 });
      write(join(threadsDir, threadFileName(threadId)), state);
      if (++saves % PRUNE_EVERY === 0) prune();
    },
    loadModelNames: () => readJson(namesPath) ?? {},
    saveModelNames(names) {
      // Another workspace's bridge may have learned names this one has not: merge, newest wins.
      write(namesPath, { ...jsonObject.safeParse(readJson(namesPath)).data, ...names });
    },
  };
}
