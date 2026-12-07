import { accessSync, chmodSync, constants as fsConstants, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnGuardScript } from "./spawn-guard-script";

// Host side of the spawn guard: the `bb` wrapper bot threads run (lib/spawn-guard-script.ts),
// written to <host data>/bot-bin/bb on each host a bot runs on.

export interface PrepareSpawnGuardFsInput {
  /** The plugin's host data folder. */
  baseDir: string;
  /** The host worker's environment: its BB_CLI is the daemon's real `bb`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to this process's platform. */
  platform?: string;
}

export interface SpawnGuardFsResult {
  wrapper: string;
  /** The daemon's real `bb`; null when unknown, and the wrapper then finds `bb` on PATH. */
  realCli: string | null;
}

let tempCounter = 0;

function sameFile(a: string, b: string) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function isExecutableFile(file: string) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isCurrent(file: string, content: string) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || readFileSync(file, "utf8") !== content) return false;
    if ((stat.mode & 0o777) !== 0o755) chmodSync(file, 0o755);
    return true;
  } catch {
    return false;
  }
}

/** Write `content` to `file` with mode 755: a running `bb` sees the old script or the new one, never half of one. */
function writeAtomic(file: string, content: string) {
  const temp = `${file}.tmp-${process.pid}-${tempCounter += 1}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(temp, content, { mode: 0o755, flag: "wx" });
    chmodSync(temp, 0o755);
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw error;
  }
}

/** The real `bb` the wrapper hands every command to. Never the wrapper itself. */
export function realCliFrom(env: Readonly<Record<string, string | undefined>>, wrapper: string): string | null {
  const value = env.BB_CLI?.trim();
  if (!value || !path.isAbsolute(value) || sameFile(value, wrapper) || !isExecutableFile(value)) return null;
  return value;
}

/** Ensure the wrapper exists, current and executable. Null on Windows, where `bb` is a .cmd launcher. */
export function prepareSpawnGuardFs(input: PrepareSpawnGuardFsInput): SpawnGuardFsResult | null {
  if ((input.platform ?? process.platform) === "win32") return null;
  const dir = path.join(path.resolve(input.baseDir), "bot-bin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const wrapper = path.join(dir, "bb");
  const content = spawnGuardScript({ selfDir: dir });
  if (!isCurrent(wrapper, content)) writeAtomic(wrapper, content);
  return { wrapper, realCli: realCliFrom(input.env ?? {}, wrapper) };
}
