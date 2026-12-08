import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants as fsConstants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REAL_CLI_ENV, spawnGuardScript } from "./spawn-guard-script";

// Host side of the spawn guard: the `bb` wrapper bot threads run (lib/spawn-guard-script.ts),
// written to <host data>/bot-bin/bb on each host a bot runs on.

export interface PrepareSpawnGuardFsInput {
  /** The plugin's host data folder. */
  baseDir: string;
  /** The host worker's environment: its BB_CLI is the daemon's real `bb`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to this process's platform. */
  platform?: string;
  /** Whether the wrapper actually runs here. Defaults to running it once (see canRun). */
  canRun?: (wrapper: string) => boolean;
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
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(file, "utf8") !== content) return false;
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

const runnable = new Set<string>();

/**
 * Run the wrapper once, with /bin/sh standing in for the real CLI (never process.execPath: under
 * Electron that would open the desktop app). BB's launcher fails every `bb` call when $BB_CLI cannot
 * be executed (a noexec mount, no /bin/sh), so such a host gets no guard instead.
 */
export function canRun(wrapper: string): boolean {
  const result = spawnSync(wrapper, ["-c", "exit 0"], {
    env: { PATH: "/usr/bin:/bin", [REAL_CLI_ENV]: "/bin/sh" },
    stdio: "ignore",
    timeout: 5_000,
  });
  return result.error === undefined && result.status === 0;
}

/**
 * Ensure the wrapper exists, current and executable. Null on Windows, where `bb` is a .cmd
 * launcher, and where the wrapper cannot run.
 */
export function prepareSpawnGuardFs(input: PrepareSpawnGuardFsInput): SpawnGuardFsResult | null {
  if ((input.platform ?? process.platform) === "win32") return null;
  const dir = path.join(path.resolve(input.baseDir), "bot-bin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) return null;
  const wrapper = path.join(dir, "bb");
  const content = spawnGuardScript({ selfDir: dir });
  if (!isCurrent(wrapper, content)) {
    writeAtomic(wrapper, content);
    runnable.delete(wrapper);
  }
  // Checked once per wrapper and worker; a failed check is retried on the next call.
  if (!runnable.has(wrapper)) {
    if (!(input.canRun ?? canRun)(wrapper)) return null;
    runnable.add(wrapper);
  }
  return { wrapper, realCli: realCliFrom(input.env ?? {}, wrapper) };
}
