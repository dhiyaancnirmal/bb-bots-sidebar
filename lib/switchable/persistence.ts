// Bridge state on disk: threads.json and model-names.json in the plugin's data dir, written
// atomically (O_EXCL temp file, fsync, rename) with 0600 so a crash mid-write never truncates them.
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../memory/atomic";
import type { BridgePersistence } from "./bridge";

export const STATE_MODE = 0o600;

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** Temp file (O_EXCL, 0600), fsync, rename: a crash mid-write never truncates the live file. */
export function filePersistence(dir: string): BridgePersistence {
  const threadsPath = join(dir, "threads.json");
  const namesPath = join(dir, "model-names.json");
  const write = (path: string, value: unknown) => {
    writeFileAtomic(path, JSON.stringify(value), { mode: STATE_MODE });
    // A file an older build wrote with looser permissions is tightened on the next save.
    try { chmodSync(path, STATE_MODE); } catch {}
  };
  return {
    loadThreads: () => readJson(threadsPath) ?? {},
    saveThreads: (threads) => write(threadsPath, threads),
    loadModelNames: () => readJson(namesPath) ?? {},
    saveModelNames: (names) => write(namesPath, names),
  };
}

