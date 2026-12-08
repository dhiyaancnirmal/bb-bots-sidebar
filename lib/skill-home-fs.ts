import {
  closeSync,
  copyFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";

const NEVER_LINK = new Set([".credentials.json", "auth.json", ".env", "credentials.json"]);
const HARNESS_SKILL_DIRS = new Set([".claude", ".codex", ".cursor", ".windsurf", ".gemini", ".opencode"]);
// Mirrored in the shadow HOME without their skills/: the harness folders, and Antigravity's
// global ~/.gemini/config/skills.
const MIRRORED_DIRS = [...HARNESS_SKILL_DIRS, path.join(".gemini", "config")];

// A bot's skill views. Every one shares the provider's real sign-in and session
// stores by symlink and differs from the normal setup only in its skill folders:
//
// - home/: a shadow HOME for Devin, Codex and Antigravity. ~/.agents/skills holds
//   only the bot's skills, plus every user-only slash skill (see isUserOnlySkill);
//   each harness folder (~/.claude, ~/.codex, ~/.gemini, ...)
//   is mirrored without its skills/ child; ordinary HOME entries are linked.
//   Codex keeps its real CODEX_HOME (auth.json, sessions/, config.toml), set
//   explicitly by the resolver.
// - claude-config/: a CLAUDE_CONFIG_DIR for Claude Code. skills/ holds the same
//   skills as home/; every other entry of the real config folder (projects/, settings,
//   plugins, ...) and the global .claude.json are linked. Claude Code finds its
//   sign-in through CLAUDE_SECURESTORAGE_CONFIG_DIR, which the resolver sets to the
//   default store, so no credential file is linked or copied and the macOS
//   Keychain entry it reads is the one it always reads.
//
// A refresh never removes a link it keeps: it replaces a link whose target moved
// by an atomic rename, so a running harness never sees projects/ (or any other
// store) disappear and create a private copy in its place. Real files and folders
// a harness wrote into a view are left alone. Older versions built claude/ and
// codex/ folders with their own session stores; those stay on disk, and
// adoptProviderSessionsFs below copies their transcripts back to the real stores.

export interface PrepareSkillHomeFsInput {
  baseDir: string;
  realHome: string;
  botId: string;
  skillNames: readonly string[];
  /** The host's own provider environment, for where the real Claude Code and Codex stores are. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to this process's platform. */
  platform?: string;
}

export interface ClaudeSkillView {
  configDir: string;
  /** CLAUDE_SECURESTORAGE_CONFIG_DIR: empty means the default (~/.claude) store and Keychain entry. */
  secureStorageDir: string;
}

export interface PrepareSkillHomeFsResult {
  root: string;
  home: string;
  linkedSkills: string[];
  codexHome: string;
  /** Null when Claude Code is not set up on this host or its stores cannot be shared safely. */
  claude: ClaudeSkillView | null;
}

function code(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function assertSegment(value: string, label: string) {
  if (!value.trim() || value.includes("/") || value.includes("\\") || value.includes("\0") || value === "." || value === "..") {
    throw new Error(`${label} must be a single path segment`);
  }
}

function mkdir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function removeSymlink(file: string) {
  try {
    unlinkSync(file);
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

function readLink(file: string) {
  try {
    return readlinkSync(file);
  } catch {
    return null;
  }
}

let swapCounter = 0;

/** Point `file` at `target`. Never replaces a real file or folder; swaps a stale link atomically. */
function link(target: string, file: string, existing?: Dirent, dirReady = false) {
  if (NEVER_LINK.has(path.basename(target))) return false;
  try {
    if (!dirReady) mkdir(path.dirname(file));
    if (existing) {
      if (!existing.isSymbolicLink()) return false;
      if (readLink(file) === target) return true;
    } else if (dirReady) {
      try {
        symlinkSync(target, file);
        return true;
      } catch (error) {
        if (code(error) !== "EEXIST") throw error;
      }
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink()) return false;
      if (stat && readLink(file) === target) return true;
    } else {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink()) return false;
      if (stat && readLink(file) === target) return true;
      if (!stat) {
        try {
          symlinkSync(target, file);
          return true;
        } catch (error) {
          if (code(error) !== "EEXIST") throw error;
        }
      }
    }
    const swap = `${file}.bots-swap-${process.pid}-${swapCounter += 1}`;
    symlinkSync(target, swap);
    try {
      renameSync(swap, file);
    } catch (error) {
      removeSymlink(swap);
      throw error;
    }
    return true;
  } catch (error) {
    // The real home can change while it is mirrored. A missing source or a
    // competing creation simply leaves that entry out of this refresh.
    if (code(error) === "ENOENT" || code(error) === "EEXIST" || code(error) === "EISDIR" || code(error) === "ENOTDIR") return false;
    throw error;
  }
}

function readEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return [];
    throw error;
  }
}

function readNames(dir: string) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return [];
    throw error;
  }
}

/** Make `dir`'s links exactly `desired`: drop links no longer wanted, add or retarget the rest. */
function syncLinks(dir: string, desired: ReadonlyMap<string, string>) {
  mkdir(dir);
  const existing = new Map<string, Dirent>();
  for (const entry of readEntries(dir)) {
    if (entry.isSymbolicLink() && !desired.has(entry.name)) removeSymlink(path.join(dir, entry.name));
    else existing.set(entry.name, entry);
  }
  const linked: string[] = [];
  for (const [name, target] of desired) if (link(target, path.join(dir, name), existing.get(name), true)) linked.push(name);
  return linked;
}

function childLinks(source: string, skip: (name: string) => boolean) {
  const desired = new Map<string, string>();
  for (const name of readNames(source)) if (!skip(name) && !NEVER_LINK.has(name)) desired.set(name, path.join(source, name));
  return desired;
}

function isLinkTo(file: string, target: string) {
  return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true && readLink(file) === target;
}

function skillRoots(realHome: string) {
  return [".agents", ".claude", ".codex", path.join(".gemini", "config"), ".gemini"].map((dir) => path.join(realHome, dir, "skills"));
}

function readHead(file: string, bytes: number) {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(bytes);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, bytes, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const userOnlyCache = new Map<string, { mtimeNs: bigint; size: bigint; ino: bigint; value: boolean }>();
const USER_ONLY_CACHE_LIMIT = 2_000;

/**
 * A user-only slash skill: its SKILL.md frontmatter sets `disable-model-invocation: true`.
 * The harness lists it in the `/` menu but never in the model's skill list, so it is
 * linked into every bot view without adding prompt context.
 */
function isUserOnlySkill(skillFile: string, stat?: { mtimeNs: bigint; size: bigint; ino: bigint }) {
  if (stat) {
    const cached = userOnlyCache.get(skillFile);
    if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size && cached.ino === stat.ino) {
      return cached.value;
    }
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?$/m.exec(readHead(skillFile, 8192));
  const value = Boolean(match && match.index === 0 && /^disable-model-invocation:[ \t]*true[ \t]*(?:#.*)?$/m.test(match[1]!));
  if (stat) {
    if (userOnlyCache.size >= USER_ONLY_CACHE_LIMIT) userOnlyCache.delete(userOnlyCache.keys().next().value!);
    userOnlyCache.set(skillFile, { mtimeNs: stat.mtimeNs, size: stat.size, ino: stat.ino, value });
  }
  return value;
}

function discoverSkills(realHome: string, skillNames: readonly string[]) {
  const roots = skillRoots(realHome);
  const found = new Map<string, string>();
  for (const name of new Set(skillNames)) {
    assertSegment(name, "Skill name");
    for (const root of roots) {
      const candidate = path.join(root, name);
      if (existsSync(path.join(candidate, "SKILL.md"))) {
        found.set(name, candidate);
        break;
      }
    }
  }
  // Selection scopes what the model sees; user-only slash skills add nothing to it,
  // so every bot keeps them in its `/` menu. The first root that has a name wins,
  // as for selected skills.
  const shadowed = new Set(found.keys());
  for (const root of roots) {
    for (const entry of readEntries(root)) {
      if (shadowed.has(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const candidate = path.join(root, entry.name);
      const skillFile = path.join(candidate, "SKILL.md");
      const info = lstatSync(skillFile, { throwIfNoEntry: false, bigint: true });
      if (!info) continue;
      // Only trust mtime/size cache when SKILL.md is a regular file (a symlink's target can change without changing the link stat).
      const cacheKey = info.isFile() ? { mtimeNs: info.mtimeNs, size: info.size, ino: info.ino } : undefined;
      if (!info.isFile() && !existsSync(skillFile)) continue;
      shadowed.add(entry.name);
      if (isUserOnlySkill(skillFile, cacheKey)) found.set(entry.name, candidate);
    }
  }
  return found;
}

function expandHome(value: string, realHome: string) {
  return value === "~" ? realHome : value.startsWith("~/") ? path.join(realHome, value.slice(2)) : path.resolve(value);
}

function prepareShadowHome(home: string, realHome: string, baseDir: string, selected: ReadonlyMap<string, string>) {
  mkdir(home);
  const top = new Map<string, string>();
  for (const entry of readNames(realHome)) {
    if (entry === ".agents" || HARNESS_SKILL_DIRS.has(entry) || NEVER_LINK.has(entry)) continue;
    // Agent Reach rejects symlinked state directories and keeps browser login state there.
    if (entry === ".agent-reach") continue;
    const source = path.join(realHome, entry);
    if (path.resolve(source) !== baseDir) top.set(entry, source);
  }
  syncLinks(home, top);
  // agy-pool would create its shared store here under the shadow HOME, where a refresh
  // could never replace it; make the real one first so the view links it.
  mkdir(path.join(realHome, ".gemini", "antigravity-cli"));
  for (const entry of MIRRORED_DIRS) {
    const source = path.join(realHome, entry);
    const mirror = path.join(home, entry);
    if (!existsSync(source) && !existsSync(mirror)) continue;
    syncLinks(mirror, childLinks(source, (name) => name === "skills" || MIRRORED_DIRS.includes(path.join(entry, name))));
  }
  syncLinks(path.join(home, ".agents"), childLinks(path.join(realHome, ".agents"), (name) => name === "skills"));
  return syncLinks(path.join(home, ".agents", "skills"), selected);
}

/**
 * Claude Code's view: the real config folder with only skills/ replaced. Returns
 * null, and the resolver leaves Claude Code alone, when this host has no Claude
 * Code setup, names its own config folder (whose Keychain entry this cannot name
 * exactly), or a session store in the view is not a link to the real one.
 */
function prepareClaudeView(view: string, realHome: string, env: Readonly<Record<string, string | undefined>>, selected: ReadonlyMap<string, string>): ClaudeSkillView | null {
  if (env.CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined) return null;
  const realDir = path.join(realHome, ".claude");
  if (!lstatSync(realDir, { throwIfNoEntry: false })?.isDirectory()) return null;
  // Claude Code would create projects/ inside the view if the real one were missing.
  const projects = path.join(realDir, "projects");
  mkdir(projects);
  const desired = childLinks(realDir, (name) => name === "skills");
  const globalConfig = path.join(realHome, ".claude.json");
  if (existsSync(globalConfig)) desired.set(".claude.json", globalConfig);
  syncLinks(view, desired);
  syncLinks(path.join(view, "skills"), selected);
  if (!isLinkTo(path.join(view, "projects"), projects)) return null;
  return { configDir: view, secureStorageDir: "" };
}

function prepareSkillHomeFsUnsafe(input: PrepareSkillHomeFsInput): PrepareSkillHomeFsResult {
  assertSegment(input.botId, "Bot ID");
  const baseDir = path.resolve(input.baseDir);
  const realHome = path.resolve(input.realHome);
  const env = input.env ?? {};
  const root = path.join(baseDir, input.botId);
  mkdir(root);
  const selected = discoverSkills(realHome, input.skillNames);
  const home = path.join(root, "home");
  const linkedSkills = prepareShadowHome(home, realHome, baseDir, selected);
  // macOS opens the login Keychain at $HOME/Library/Keychains. Through this link that
  // resolves to the real, already unlocked keychain; without it a harness would look
  // signed out and the Keychain would prompt.
  const library = path.join(realHome, "Library");
  if ((input.platform ?? process.platform) === "darwin" && existsSync(library) && !isLinkTo(path.join(home, "Library"), library)) {
    throw new Error("The skill home does not link the real Library folder");
  }
  const claude = prepareClaudeView(path.join(root, "claude-config"), realHome, env, selected);
  const codexHome = env.CODEX_HOME?.trim() ? expandHome(env.CODEX_HOME.trim(), realHome) : path.join(realHome, ".codex");
  return { root, home, linkedSkills, codexHome, claude };
}

const queues = new Map<string, Promise<unknown>>();

/** Prepare a bot home, serializing same-bot writes inside this host worker. */
export async function prepareSkillHomeFs(input: PrepareSkillHomeFsInput): Promise<PrepareSkillHomeFsResult> {
  const key = input.botId;
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => prepareSkillHomeFsUnsafe(input));
  queues.set(key, run);
  void run.finally(() => {
    if (queues.get(key) === run) queues.delete(key);
  }).catch(() => {});
  return run;
}

export interface AdoptProviderSessionsInput {
  baseDir: string;
  realHome: string;
  providerId: "claude-code" | "codex";
  homePath: string;
}

export interface AdoptProviderSessionsResult {
  copied: number;
  skipped: number;
}

function copyTreeNoOverwrite(source: string, destination: string, tally: AdoptProviderSessionsResult) {
  for (const entry of readEntries(source)) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    // Skip links and special files; a session store holds plain files and directories.
    if (entry.isDirectory()) {
      copyTreeNoOverwrite(from, to, tally);
    } else if (entry.isFile() && !NEVER_LINK.has(entry.name)) {
      mkdir(path.dirname(to));
      try {
        copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
        tally.copied += 1;
      } catch (error) {
        if (code(error) === "EEXIST") {
          // A transcript only grows. A copy taken while a sibling thread was
          // mid-turn is shorter than its source, so refresh it; never replace a
          // file that is as long or longer.
          if (lstatSync(from).size > lstatSync(to).size) {
            copyFileSync(from, to);
            tally.copied += 1;
          } else tally.skipped += 1;
        } else if (code(error) !== "ENOENT") throw error;
      }
    }
  }
}

/**
 * Copy session transcripts from a pinned per-bot Claude/Codex home into the
 * real stores, never overwriting and never touching credential files, so a
 * thread whose pin is now ignored can still resume its session. Claude keeps
 * transcripts in projects/, Codex in sessions/ and archived_sessions/. The pinned
 * path must sit inside the plugin's own skill-homes directory.
 */
export function adoptProviderSessionsFs(input: AdoptProviderSessionsInput): AdoptProviderSessionsResult {
  const baseDir = realpathOrResolve(input.baseDir);
  const homePath = realpathOrResolve(input.homePath);
  const leaf = input.providerId === "claude-code" ? "claude" : "codex";
  const relative = path.relative(baseDir, homePath);
  const segments = relative.split(path.sep);
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length !== 2 || segments[1] !== leaf) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const tally: AdoptProviderSessionsResult = { copied: 0, skipped: 0 };
  const real = path.join(path.resolve(input.realHome), input.providerId === "claude-code" ? ".claude" : ".codex");
  const stores = input.providerId === "claude-code" ? ["projects"] : ["sessions", "archived_sessions"];
  for (const store of stores) copyTreeNoOverwrite(path.join(homePath, store), path.join(real, store), tally);
  return tally;
}

function realpathOrResolve(file: string) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}
