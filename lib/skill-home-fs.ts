import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { isMap, isPair, isScalar, isSeq, parseAllDocuments } from "yaml";
import { isSafeSkillName, WORKER_SKILL_HOME_MAX_SKILLS } from "../host-contract";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// Characters outside YAML 1.1/1.2 c-printable: libyaml rejects these everywhere (including comments),
// whereas `yaml` v2 accepts several without emitting errors.
const NON_PRINTABLE_YAML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/;
const LONE_SURROGATE = /(?<![\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])/;
const YAML_LINE_BREAK_G = /\r\n|\r|\u0085|\u2028|\u2029/g;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_PRESET_BYTES = 256 * 1024;
const MAX_PRESET_DEPTH = 16;
const MAX_READY_MARKER_BYTES = 4 * 1024;
const WORKER_HOMES_SUBDIR = "workers";
const WORKER_HOME_PREFIX = "w_";
const WORKER_HASH_RE = /^[0-9a-f]{32}$/;
const WORKER_HOME_DIR_RE = /^w_[0-9a-f]{32}$/;
const WORKER_TMP_PREFIX = ".tmp-";
const WORKER_READY_MARKER = ".ready";
const PRESET_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const DEFAULT_WORKER_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_WORKER_CACHE_FRESH_MS = 10 * 60 * 1000;
export const DEFAULT_WORKER_CACHE_MIN_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_WORKER_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_WORKER_TMP_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_YAML_DEPTH = 128;
const FRONTMATTER_OPEN = /^---\r?\n/;
const FRONTMATTER_CLOSE = /(?:^|\n)---\r?(?:\n|$)/;
const YAML_BOOL_TRUE = new Set(["true", "True", "TRUE"]);
const YAML_BOOL_TAGS = new Set([undefined, "tag:yaml.org,2002:bool", "!!bool"]);
const YAML_STR_TAGS = new Set([undefined, "tag:yaml.org,2002:str", "!!str"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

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

export interface PrepareWorkerSkillHomeFsInput {
  baseDir: string;
  realHome: string;
  skillNames: readonly string[];
  /** Optional preset name in `<realHome>/.agents/worker-presets.json`, used when `skillNames` is empty. */
  presetName?: string;
  /** When true, return null without creating a cache directory if zero requested skills exist on disk. */
  requireMatch?: boolean;
  /** Content hashes currently pinned by active/unarchived worker threads; never evicted by pruning. */
  keepHashes?: readonly string[];
  /** The host's own provider environment, for where the real Claude Code and Codex stores are. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to this process's platform. */
  platform?: string;
  /** Optional cache-pruning controls applied when publishing a new worker shadow home. */
  cache?: WorkerSkillHomeCacheOptions;
}

export interface WorkerSkillHomeCacheOptions {
  maxEntries?: number;
  /** Minimum age before even `hardMaxEntries` burst eviction may remove an unprotected home. */
  freshMs?: number;
  minAgeMs?: number;
  maxAgeMs?: number;
  tmpMaxAgeMs?: number;
  nowMs?: number;
}

export interface PrepareWorkerSkillHomeFsResult extends PrepareSkillHomeFsResult {
  /** 32-char lowercase hex SHA-256 digest of the resolved `name -> target` skill symlink map. */
  contentHash: string;
  /** Exact on-disk directory names of requested skills found in the host's skill roots. */
  matchedRequested: string[];
  /** Additional user-only (`disable-model-invocation: true`) skills linked beyond `matchedRequested`. */
  userOnlySkills: string[];
  /** True when the content-hashed worker shadow home already existed with a valid `.ready` marker. */
  cacheHit: boolean;
  /** 32-char content hashes deleted from `<baseDir>/workers` during this publish's prune pass. */
  evictedHashes: string[];
}

export interface PruneWorkerSkillHomesInput extends WorkerSkillHomeCacheOptions {
  baseDir: string;
  /** Directory basename inside `<baseDir>/workers` to protect from eviction (e.g. `w_<hash>`). */
  keep?: string;
  /** Additional 32-char content hashes currently in use; never evicted even past `maxAgeMs` or `hardMaxEntries`. */
  keepHashes?: readonly string[];
}

export interface PruneWorkerSkillHomesResult {
  removed: string[];
  kept: number;
}

function code(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";
}

function assertSegment(value: string, label: string) {
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS.test(value) || value.includes("/") || value.includes("\\") || trimmed === "." || trimmed === "..") {
    throw new Error(`${label} must be a single path segment`);
  }
}

function mkdir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Ensure `dir` exists as a real directory, checking every segment strictly below `root` is never a symlink. */
function ensureRealDir(dir: string, root: string) {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  mkdir(resolvedRoot);
  const rootStat = lstatSync(resolvedRoot);
  if (!rootStat.isDirectory()) throw new Error(`Skill home root must be a real directory, not a symlink: ${resolvedRoot}`);
  const rel = path.relative(resolvedRoot, resolvedDir);
  if (rel === "") return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Directory escapes skill home root: ${resolvedDir}`);
  }
  let current = resolvedRoot;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory()) {
      throw new Error(`Skill home path must be a real directory, not a symlink: ${current}`);
    }
  }
}

type EntryKind = "symlink" | "dir" | "file" | "other" | "missing";

/** Classify a directory entry safely, falling back to `lstatSync` when filesystems (e.g. NFS) report `DT_UNKNOWN`. */
function direntKind(dir: string, entry: Dirent): EntryKind {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) return "other";
  const stat = lstatSync(path.join(dir, entry.name), { throwIfNoEntry: false });
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "dir";
  if (stat.isFile()) return "file";
  return "other";
}

function isNeverLink(target: string): boolean {
  if (NEVER_LINK.has(path.basename(target))) return true;
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink()) return false;
  const raw = readLink(target);
  if (raw && NEVER_LINK.has(path.basename(raw))) return true;
  try {
    return NEVER_LINK.has(path.basename(realpathSync(target)));
  } catch {
    return false;
  }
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
function link(target: string, file: string, existingKind?: EntryKind, dirReady = false) {
  if (isNeverLink(target)) return false;
  try {
    if (!dirReady) mkdir(path.dirname(file));
    if (existingKind !== undefined && existingKind !== "missing") {
      if (existingKind !== "symlink") return false;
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
    const swap = `${file}.bots-swap-${process.pid}-${swapCounter += 1}-${randomBytes(4).toString("hex")}`;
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
function syncLinks(dir: string, desired: ReadonlyMap<string, string>, root: string) {
  ensureRealDir(dir, root);
  const existing = new Map<string, EntryKind>();
  for (const entry of readEntries(dir)) {
    const kind = direntKind(dir, entry);
    if (kind === "symlink" && !desired.has(entry.name)) removeSymlink(path.join(dir, entry.name));
    else if (kind !== "missing") existing.set(entry.name, kind);
  }
  const linked: string[] = [];
  for (const [name, target] of desired) if (link(target, path.join(dir, name), existing.get(name), true)) linked.push(name);
  return linked;
}

function childLinks(source: string, skip: (name: string) => boolean) {
  const desired = new Map<string, string>();
  for (const name of readNames(source)) {
    if (skip(name)) continue;
    const target = path.join(source, name);
    if (!isNeverLink(target)) desired.set(name, target);
  }
  return desired;
}

function isLinkTo(file: string, target: string) {
  return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true && readLink(file) === target;
}

function skillRoots(realHome: string) {
  return [".agents", ".claude", ".codex", path.join(".gemini", "config"), ".gemini"].map((dir) => path.join(realHome, dir, "skills"));
}

/**
 * Open `dir/fileName` strictly confined to `dir` without blocking on FIFOs.
 * Allows a symlink only when its resolved target stays strictly inside `realpath(dir)`.
 */
function openConfinedFile(dir: string, fileName: string): number | null {
  const filePath = path.join(dir, fileName);
  const flags = fsConstants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    if (code(error) !== "ELOOP") return null;
    let jail: string;
    let target: string;
    try {
      jail = realpathSync(dir);
      target = realpathSync(filePath);
    } catch {
      return null;
    }
    const prefix = jail.endsWith(path.sep) ? jail : jail + path.sep;
    if (!target.startsWith(prefix)) return null;
    try {
      fd = openSync(target, flags);
    } catch {
      return null;
    }
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return null;
    }
    return fd;
  } catch {
    closeSync(fd);
    return null;
  }
}

/**
 * Open `skillDir/SKILL.md` strictly confined to `skillDir` without blocking on FIFOs.
 * Allows a `SKILL.md` symlink only when its resolved target stays strictly inside `realpath(skillDir)`.
 */
function openConfinedSkillMd(skillDir: string): number | null {
  return openConfinedFile(skillDir, "SKILL.md");
}

function hasConfinedSkillMd(skillDir: string): boolean {
  const fd = openConfinedSkillMd(skillDir);
  if (fd === null) return false;
  closeSync(fd);
  return true;
}

function readRegularUtf8(fd: number, maxBytes = MAX_METADATA_BYTES): string | null {
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(65_536, Math.max(1024, stat.size + 1)));
    while (total <= maxBytes) {
      const limit = Math.min(scratch.length, maxBytes + 1 - total);
      const n = readSync(fd, scratch, 0, limit, null);
      if (n === 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) return null;
    const raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return UTF8_FATAL.decode(raw);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Return raw YAML frontmatter between strict `---` lines, matching `config/agents/bin/sync-skills`, or null. */
export function extractSkillFrontmatter(text: string): string | null {
  const opened = FRONTMATTER_OPEN.exec(text);
  if (!opened) return null;
  const rest = text.slice(opened[0].length);
  const closed = FRONTMATTER_CLOSE.exec(rest);
  if (!closed) return null;
  const closeStart = closed.index + (closed[0].startsWith("\n") ? 1 : 0);
  return rest.slice(0, closeStart);
}

function exceedsYamlDepth(root: unknown, maxDepth: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) return true;
    if (isMap(node)) {
      for (const item of node.items) {
        if (isPair(item)) {
          stack.push({ node: item.key, depth: depth + 1 });
          stack.push({ node: item.value, depth: depth + 1 });
        }
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        stack.push({ node: item, depth: depth + 1 });
      }
    }
  }
  return false;
}

const TAG_DIRECTIVE_RE = /^%TAG[ \t]+(![0-9A-Za-z_-]*!|!)[ \t]+((?:%[0-9A-Fa-f]{2}|[0-9A-Za-z;/?:@&=+$,_.!~*'()[\]-])+)(?:[ \t]+(?:#.*)?)?$/;

function isValidTagPrefix(prefix: string): boolean {
  if (!prefix.includes("%")) return true;
  try {
    decodeURIComponent(prefix);
    return true;
  } catch {
    return false;
  }
}

function hasInvalidDirectives(fm: string): boolean {
  let seenYaml = false;
  const tagHandles = new Set<string>();
  for (const line of fm.split("\n")) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    if (/^\.\.\.(?:[ \t]+(?:#.*)?|[ \t]*)$/.test(line)) {
      if (seenYaml || tagHandles.size > 0) return true;
      continue;
    }
    if (!line.startsWith("%")) break;
    if (line.startsWith("%YAML") && (line.length === 5 || /[ \t]/.test(line[5]!))) {
      const match = /^%YAML[ \t]+(\d+)\.(\d+)(?:[ \t]+(?:#.*)?)?$/.exec(line);
      if (seenYaml || !match || match[1] !== "1" || (match[2] !== "1" && match[2] !== "2")) return true;
      seenYaml = true;
      continue;
    }
    if (line.startsWith("%TAG") && (line.length === 4 || /[ \t]/.test(line[4]!))) {
      const match = TAG_DIRECTIVE_RE.exec(line);
      if (!match || tagHandles.has(match[1]!) || !isValidTagPrefix(match[2]!)) return true;
      tagHandles.add(match[1]!);
      continue;
    }
    return true;
  }
  return false;
}

function hasTrailingDirective(fm: string, docEnd: number): boolean {
  if (docEnd >= fm.length) return false;
  let pos = docEnd;
  if (pos > 0 && fm[pos - 1] !== "\n") {
    const nl = fm.indexOf("\n", pos);
    if (nl === -1) return false;
    pos = nl + 1;
  }
  while (pos < fm.length) {
    if (fm[pos] === "%") return true;
    const nl = fm.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return false;
}

function hasDoubleQuotedSurrogateEscape(raw: string): boolean {
  if (!raw.includes("\\")) return false;
  const esc = /\\(?:u[dD][89a-fA-F][0-9a-fA-F]{2}|U0000[dD][89a-fA-F][0-9a-fA-F]{2})/g;
  for (let match = esc.exec(raw); match; match = esc.exec(raw)) {
    let backslashes = 0;
    for (let i = match.index - 1; i >= 0 && raw[i] === "\\"; i--) backslashes++;
    // Match includes one backslash; even preceding count means odd total backslashes (active escape).
    if (backslashes % 2 === 0) return true;
  }
  return false;
}

/**
 * Reject AST/line patterns that PyYAML's libyaml (`CSafeLoader`, used by `sync-skills`) rejects
 * while `yaml` v2 accepts:
 * - double-quoted YAML surrogate escapes (`\uD800`–`\uDFFF`, `\U0000D800`–`\U0000DFFF`)
 * - block-context tab indentation (`/^ *\t/`, failing closed on blank/comment lines too)
 * - tabs after block indicators (`-`, `?`, `:`)
 * - leading tabs on the first non-empty line of an auto-indented block scalar
 * Flow collections, quoted scalars, and block-scalar bodies are exempted from line tab checks.
 */
function hasLibyamlAstViolation(fm: string, root: unknown): boolean {
  const hasTab = fm.includes("\t");
  const hasBackslash = fm.includes("\\");
  if (!hasTab && !hasBackslash) return false;
  const exemptRanges: Array<[number, number]> = [];
  const stack: Array<{ node: unknown; inFlow: boolean }> = [{ node: root, inFlow: false }];
  while (stack.length > 0) {
    const { node, inFlow } = stack.pop()!;
    if (isMap(node)) {
      const nextInFlow = inFlow || Boolean(node.flow);
      if (node.flow && !inFlow && node.range) {
        if (hasTab) exemptRanges.push([node.range[0], node.range[1]]);
        if (!hasBackslash) continue;
      }
      for (const item of node.items) {
        if (isPair(item)) {
          stack.push({ node: item.key, inFlow: nextInFlow });
          stack.push({ node: item.value, inFlow: nextInFlow });
        }
      }
    } else if (isSeq(node)) {
      const nextInFlow = inFlow || Boolean(node.flow);
      if (node.flow && !inFlow && node.range) {
        if (hasTab) exemptRanges.push([node.range[0], node.range[1]]);
        if (!hasBackslash) continue;
      }
      for (const item of node.items) stack.push({ node: item, inFlow: nextInFlow });
    } else if (isScalar(node) && node.range) {
      const [start, end] = node.range;
      if (node.type === "QUOTE_DOUBLE") {
        if (hasBackslash && hasDoubleQuotedSurrogateEscape(fm.slice(start, end))) return true;
        if (hasTab && !inFlow) exemptRanges.push([start, end]);
      } else if (node.type === "QUOTE_SINGLE") {
        if (hasTab && !inFlow) exemptRanges.push([start, end]);
      } else if (hasTab && !inFlow && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED")) {
        const raw = fm.slice(start, end);
        const firstBreak = raw.indexOf("\n");
        if (firstBreak !== -1) {
          const header = raw.slice(0, firstBreak);
          if (!/^[|>][+-]?[1-9]/.test(header)) {
            for (const bodyLine of raw.slice(firstBreak + 1).split("\n")) {
              if (/^ *$/.test(bodyLine)) continue;
              if (/^ *\t/.test(bodyLine)) return true;
              break;
            }
          }
        }
        exemptRanges.push([start, end]);
      }
    }
  }
  if (!hasTab) return false;
  exemptRanges.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  let rangeIdx = 0;
  while (pos <= fm.length) {
    const next = fm.indexOf("\n", pos);
    const lineEnd = next === -1 ? fm.length : next;
    const line = fm.slice(pos, lineEnd);
    const lineStart = pos;
    pos = next === -1 ? fm.length + 1 : lineEnd + 1;
    if (!line.includes("\t")) continue;
    while (rangeIdx < exemptRanges.length && exemptRanges[rangeIdx]![1] <= lineStart) rangeIdx++;
    const range = exemptRanges[rangeIdx];
    if (range && lineStart > range[0] && lineStart < range[1]) continue;
    if (/^ *\t/.test(line)) return true;
    if (/^ *(?:[-?:] +)*[-?:][ \t]*\t/.test(line)) return true;
  }
  return false;
}

/**
 * Parse SKILL.md frontmatter via YAML 1.2 Core Schema for `disable-model-invocation: true`,
 * matching `config/agents/bin/sync-skills` (`is_user_only_text`):
 * - strict `---` opening/closing lines (no trailing chars, handles empty frontmatter)
 * - single YAML document, root mapping, nesting depth <= 128, non-expanding AST (aliases ignored)
 * - c-printable chars only, YAML 1.1 line-break normalization, strict directive/tab parity with PyYAML/libyaml
 * - last duplicate top-level key wins; plain `true`/`True`/`TRUE` scalar with untagged or `!!bool` tag only
 */
export function isUserOnlySkillText(text: string): boolean {
  const rawFm = extractSkillFrontmatter(text);
  if (!rawFm || !rawFm.trim()) return false;
  if (NON_PRINTABLE_YAML.test(rawFm) || LONE_SURROGATE.test(rawFm)) return false;
  // PyYAML/libyaml treats bare CR, NEL (U+0085), LS (U+2028), and PS (U+2029) as line breaks even
  // under `%YAML 1.2`, whereas `yaml` v2 treats them as content characters inside scalars/comments.
  const fm = rawFm.replace(YAML_LINE_BREAK_G, "\n");
  if (hasInvalidDirectives(fm)) return false;
  let docs;
  try {
    docs = parseAllDocuments(fm, {
      schema: "core",
      merge: false,
      uniqueKeys: false,
      strict: true,
      logLevel: "silent",
    });
  } catch {
    return false;
  }
  if (docs.length !== 1) return false;
  const doc = docs[0]!;
  if (doc.errors.length > 0 || doc.warnings.some((warning) => warning.code === "BAD_DIRECTIVE") || !isMap(doc.contents)) return false;
  if (exceedsYamlDepth(doc.contents, MAX_YAML_DEPTH)) return false;
  if (hasTrailingDirective(fm, doc.range?.[1] ?? doc.contents.range?.[1] ?? fm.length)) return false;
  if (hasLibyamlAstViolation(fm, doc.contents)) return false;
  let lastValue: unknown;
  let found = false;
  for (const item of doc.contents.items) {
    if (!isPair(item) || !isScalar(item.key)) continue;
    if (!YAML_STR_TAGS.has(item.key.tag)) continue;
    if (typeof item.key.value !== "string" || item.key.value !== "disable-model-invocation") continue;
    lastValue = item.value;
    found = true;
  }
  if (!found || !isScalar(lastValue)) return false;
  if (lastValue.type !== "PLAIN" || !YAML_BOOL_TAGS.has(lastValue.tag)) return false;
  return lastValue.value === true && (lastValue.source === undefined || YAML_BOOL_TRUE.has(lastValue.source));
}

type UserOnlyCacheKey = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
const userOnlyCache = new Map<string, UserOnlyCacheKey & { value: boolean }>();
const USER_ONLY_CACHE_LIMIT = 2_000;

/**
 * A user-only slash skill: its SKILL.md frontmatter sets `disable-model-invocation: true`.
 * The harness lists it in the `/` menu but never in the model's skill list, so it is
 * linked into every bot view without adding prompt context.
 */
function isUserOnlySkill(skillDir: string, skillFile: string, stat?: UserOnlyCacheKey) {
  if (stat) {
    const cached = userOnlyCache.get(skillFile);
    if (
      cached
      && cached.dev === stat.dev
      && cached.ino === stat.ino
      && cached.size === stat.size
      && cached.mtimeNs === stat.mtimeNs
      && cached.ctimeNs === stat.ctimeNs
    ) {
      return cached.value;
    }
  }
  const fd = openConfinedSkillMd(skillDir);
  const text = fd === null ? null : readRegularUtf8(fd);
  const value = text !== null && isUserOnlySkillText(text);
  if (stat) {
    if (userOnlyCache.size >= USER_ONLY_CACHE_LIMIT) userOnlyCache.delete(userOnlyCache.keys().next().value!);
    userOnlyCache.set(skillFile, { ...stat, value });
  }
  return value;
}

function byteCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function discoverSkillSelection(realHome: string, skillNames: readonly string[], options: { caseInsensitive?: boolean } = {}) {
  const roots = skillRoots(realHome);
  const found = new Map<string, string>();
  const matchedRequested: string[] = [];
  const rootEntries = new Map<string, Dirent[]>();
  const entriesFor = (root: string) => {
    let entries = rootEntries.get(root);
    if (!entries) {
      entries = readEntries(root);
      rootEntries.set(root, entries);
    }
    return entries;
  };
  let lowerIndex: Map<string, { name: string; candidate: string }> | null = null;
  const resolveCaseInsensitive = (needle: string) => {
    if (!lowerIndex) {
      lowerIndex = new Map();
      for (const root of roots) {
        const sorted = [...entriesFor(root)].sort((a, b) => byteCompare(a.name, b.name));
        for (const entry of sorted) {
          if (entry.name.startsWith(".") || !isSafeSkillName(entry.name)) continue;
          const lowered = asciiLower(entry.name);
          if (lowerIndex.has(lowered)) continue;
          const kind = direntKind(root, entry);
          if (kind !== "dir" && kind !== "symlink") continue;
          const candidate = path.join(root, entry.name);
          if (hasConfinedSkillMd(candidate)) lowerIndex.set(lowered, { name: entry.name, candidate });
        }
      }
    }
    return lowerIndex.get(asciiLower(needle)) ?? null;
  };
  for (const name of new Set(skillNames)) {
    assertSegment(name, "Skill name");
    if (!isSafeSkillName(name)) throw new Error("Skill name must be a safe non-hidden path segment");
    let matchedName: string | null = null;
    let matchedPath: string | null = null;
    for (const root of roots) {
      const candidate = path.join(root, name);
      if (hasConfinedSkillMd(candidate)) {
        matchedName = name;
        matchedPath = candidate;
        break;
      }
    }
    if (!matchedName && options.caseInsensitive) {
      const ci = resolveCaseInsensitive(name);
      if (ci) {
        matchedName = ci.name;
        matchedPath = ci.candidate;
      }
    }
    if (matchedName && matchedPath && !found.has(matchedName)) {
      found.set(matchedName, matchedPath);
      matchedRequested.push(matchedName);
    }
  }
  // Selection scopes what the model sees; user-only slash skills add nothing to it,
  // so every bot and worker view keeps them in its `/` menu. The first root that has a
  // name wins, as for selected skills.
  const shadowed = new Set(found.keys());
  const userOnlySkills: string[] = [];
  for (const root of roots) {
    for (const entry of entriesFor(root)) {
      if (entry.name.startsWith(".") || shadowed.has(entry.name)) continue;
      const kind = direntKind(root, entry);
      if (kind !== "dir" && kind !== "symlink") continue;
      const candidate = path.join(root, entry.name);
      const skillFile = path.join(candidate, "SKILL.md");
      const info = lstatSync(skillFile, { throwIfNoEntry: false, bigint: true });
      if (!info) continue;
      // Only trust metadata cache when SKILL.md is a regular file (a symlink's target can change without changing the link stat).
      if (info.isFile()) {
        const cacheKey: UserOnlyCacheKey = {
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          mtimeNs: info.mtimeNs,
          ctimeNs: info.ctimeNs,
        };
        shadowed.add(entry.name);
        if (isUserOnlySkill(candidate, skillFile, cacheKey)) {
          found.set(entry.name, candidate);
          userOnlySkills.push(entry.name);
        }
      } else if (info.isSymbolicLink() && hasConfinedSkillMd(candidate)) {
        shadowed.add(entry.name);
        if (isUserOnlySkill(candidate, skillFile)) {
          found.set(entry.name, candidate);
          userOnlySkills.push(entry.name);
        }
      }
    }
  }
  matchedRequested.sort(byteCompare);
  userOnlySkills.sort(byteCompare);
  return { selected: found, matchedRequested, userOnlySkills };
}

function discoverSkills(realHome: string, skillNames: readonly string[]) {
  return discoverSkillSelection(realHome, skillNames).selected;
}

/** Deterministic 128-bit (32 hex char) content hash over a resolved `skillName -> targetPath` map. */
export function computeSkillSetHash(selected: ReadonlyMap<string, string>): string {
  const digest = createHash("sha256");
  digest.update("bots-worker-skill-home:v1\0");
  const entries = [...selected.entries()].sort(([a], [b]) => byteCompare(a, b));
  for (const [name, target] of entries) {
    digest.update(name);
    digest.update("\0");
    digest.update(target);
    digest.update("\0");
  }
  return digest.digest("hex").slice(0, 32);
}

/**
 * Resolve a named preset from `<realHome>/.agents/worker-presets.json` (version 1, following `extends`
 * with cycle detection), returning deduplicated safe skill names or null when absent/invalid.
 */
export function resolveWorkerPresetSkillsFs(realHome: string, presetName: string): string[] | null {
  if (!PRESET_NAME_RE.test(presetName)) return null;
  let agentsDir: string;
  try {
    agentsDir = realpathSync(path.join(path.resolve(realHome), ".agents"));
  } catch {
    return null;
  }
  const fd = openConfinedFile(agentsDir, "worker-presets.json");
  if (fd === null) return null;
  const text = readRegularUtf8(fd, MAX_PRESET_BYTES);
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1) return null;
  const presets = root.presets;
  if (!presets || typeof presets !== "object" || Array.isArray(presets)) return null;
  const table = presets as Record<string, unknown>;
  if (!Object.hasOwn(table, presetName)) return null;

  const collected: string[] = [];
  const seenSkills = new Set<string>();
  const visited = new Set<string>();
  const walk = (name: string, depth: number): boolean => {
    if (depth > MAX_PRESET_DEPTH || visited.has(name) || !Object.hasOwn(table, name)) return false;
    const entry = table[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    visited.add(name);
    const record = entry as Record<string, unknown>;
    if (record.extends !== undefined && record.extends !== null) {
      if (typeof record.extends !== "string" || !walk(record.extends, depth + 1)) return false;
    }
    if (record.skills !== undefined) {
      if (!Array.isArray(record.skills)) return false;
      for (const raw of record.skills) {
        if (typeof raw !== "string") return false;
        const cleaned = raw.trim();
        if (!isSafeSkillName(cleaned)) return false;
        const key = asciiLower(cleaned);
        if (!seenSkills.has(key)) {
          seenSkills.add(key);
          collected.push(cleaned);
        }
      }
    }
    return true;
  };
  if (!walk(presetName, 0) || collected.length === 0 || collected.length > WORKER_SKILL_HOME_MAX_SKILLS) return null;
  return collected;
}

function expandHome(value: string, realHome: string) {
  if (value.includes("\0")) return path.join(realHome, ".codex");
  return value === "~" ? realHome : value.startsWith("~/") ? path.join(realHome, value.slice(2)) : path.resolve(value);
}

function prepareShadowHome(home: string, realHome: string, baseDir: string, selected: ReadonlyMap<string, string>) {
  ensureRealDir(home, baseDir);
  const realBaseDir = realpathOrResolve(baseDir);
  const realBasePrefix = realBaseDir.endsWith(path.sep) ? realBaseDir : realBaseDir + path.sep;
  const top = new Map<string, string>();
  for (const entry of readNames(realHome)) {
    if (entry === ".agents" || HARNESS_SKILL_DIRS.has(entry) || NEVER_LINK.has(entry)) continue;
    // Agent Reach rejects symlinked state directories and keeps browser login state there.
    if (entry === ".agent-reach") continue;
    const source = path.join(realHome, entry);
    if (isNeverLink(source)) continue;
    const sourceReal = realpathOrResolve(source);
    if (path.resolve(source) !== baseDir && sourceReal !== realBaseDir && !sourceReal.startsWith(realBasePrefix)) top.set(entry, source);
  }
  syncLinks(home, top, baseDir);
  // agy-pool would create its shared store here under the shadow HOME, where a refresh
  // could never replace it; make the real one first so the view links it.
  mkdir(path.join(realHome, ".gemini", "antigravity-cli"));
  for (const entry of MIRRORED_DIRS) {
    const source = path.join(realHome, entry);
    const mirror = path.join(home, entry);
    if (!existsSync(source) && !lstatSync(mirror, { throwIfNoEntry: false })) continue;
    syncLinks(mirror, childLinks(source, (name) => name === "skills" || MIRRORED_DIRS.includes(path.join(entry, name))), baseDir);
  }
  syncLinks(path.join(home, ".agents"), childLinks(path.join(realHome, ".agents"), (name) => name === "skills"), baseDir);
  return syncLinks(path.join(home, ".agents", "skills"), selected, baseDir);
}

/**
 * Claude Code's view: the real config folder with only skills/ replaced. Returns
 * null, and the resolver leaves Claude Code alone, when this host has no Claude
 * Code setup, names its own config folder (whose Keychain entry this cannot name
 * exactly), or a session store in the view is not a link to the real one.
 */
function prepareClaudeView(view: string, baseDir: string, realHome: string, env: Readonly<Record<string, string | undefined>>, selected: ReadonlyMap<string, string>): ClaudeSkillView | null {
  if (env.CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined) return null;
  const realDir = path.join(realHome, ".claude");
  if (!lstatSync(realDir, { throwIfNoEntry: false })?.isDirectory()) return null;
  // Claude Code would create projects/ inside the view if the real one were missing.
  const projects = path.join(realDir, "projects");
  mkdir(projects);
  const desired = childLinks(realDir, (name) => name === "skills");
  const globalConfig = path.join(realHome, ".claude.json");
  if (existsSync(globalConfig) && !isNeverLink(globalConfig)) desired.set(".claude.json", globalConfig);
  syncLinks(view, desired, baseDir);
  syncLinks(path.join(view, "skills"), selected, baseDir);
  if (!isLinkTo(path.join(view, "projects"), projects)) return null;
  return { configDir: view, secureStorageDir: "" };
}

function assertDarwinLibraryLink(home: string, realHome: string, platform?: string) {
  // macOS opens the login Keychain at $HOME/Library/Keychains. Through this link that
  // resolves to the real, already unlocked keychain; without it a harness would look
  // signed out and the Keychain would prompt.
  const library = path.join(realHome, "Library");
  if ((platform ?? process.platform) === "darwin" && existsSync(library) && !isLinkTo(path.join(home, "Library"), library)) {
    throw new Error("The skill home does not link the real Library folder");
  }
}

function resolveCodexHome(realHome: string, env: Readonly<Record<string, string | undefined>>): string {
  return env.CODEX_HOME?.trim() ? expandHome(env.CODEX_HOME.trim(), realHome) : path.join(realHome, ".codex");
}

function hasValidReadyMarker(root: string, contentHash: string): boolean {
  let fd: number;
  try {
    fd = openSync(path.join(root, WORKER_READY_MARKER), fsConstants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch {
    return false;
  }
  const text = readRegularUtf8(fd, MAX_READY_MARKER_BYTES);
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { version?: unknown; hash?: unknown };
    return parsed?.version === 1 && parsed?.hash === contentHash;
  } catch {
    return false;
  }
}

function writeReadyMarkerAtomic(root: string, contentHash: string, exclusive: boolean) {
  const payload = Buffer.from(`${JSON.stringify({ version: 1, hash: contentHash })}\n`, "utf8");
  const destination = path.join(root, WORKER_READY_MARKER);
  const target = exclusive
    ? destination
    : path.join(root, `${WORKER_READY_MARKER}.tmp-${process.pid}-${swapCounter += 1}-${randomBytes(4).toString("hex")}`);
  const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
  let closed = false;
  try {
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    closeSync(fd);
    closed = true;
    if (!exclusive) {
      const existing = lstatSync(destination, { throwIfNoEntry: false });
      if (existing?.isDirectory()) {
        unlinkSync(target);
        return;
      }
      renameSync(target, destination);
    }
  } catch (error) {
    if (!closed) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { unlinkSync(target); } catch { /* already gone */ }
    throw error;
  }
}

function touchMtimeBestEffort(dir: string, nowMs: number) {
  const stamp = new Date(nowMs);
  try {
    utimesSync(dir, stamp, stamp);
  } catch {
    // Non-fatal: pruning still works using creation/previous mtime.
  }
}

function finiteNonNeg(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

/**
 * Bound cached worker shadow skill homes under `<baseDir>/workers` without ever touching per-bot
 * homes, following symlinks, or removing protected (`keep` / `keepHashes`) live worker homes.
 * Deletes orphaned `.tmp-*` staging directories older than `tmpMaxAgeMs`, expired `w_*` homes
 * older than `maxAgeMs`, LRU entries beyond `maxEntries` older than `minAgeMs`, and entries beyond
 * a hard ceiling (`maxEntries * 4`) only once older than `freshMs`.
 */
export function pruneWorkerSkillHomesFs(input: PruneWorkerSkillHomesInput): PruneWorkerSkillHomesResult {
  const baseDir = path.resolve(input.baseDir);
  const workersDir = path.join(baseDir, WORKER_HOMES_SUBDIR);
  const workersStat = lstatSync(workersDir, { throwIfNoEntry: false });
  if (!workersStat || !workersStat.isDirectory()) return { removed: [], kept: 0 };
  let realWorkersDir: string;
  try {
    realWorkersDir = realpathSync(workersDir);
  } catch {
    return { removed: [], kept: 0 };
  }
  const realPrefix = realWorkersDir.endsWith(path.sep) ? realWorkersDir : realWorkersDir + path.sep;
  const rawMaxEntries = input.maxEntries !== undefined && Number.isFinite(input.maxEntries)
    ? input.maxEntries
    : DEFAULT_WORKER_CACHE_MAX_ENTRIES;
  const maxEntries = Math.max(1, Math.floor(rawMaxEntries));
  const hardMaxEntries = Math.max(maxEntries * 4, maxEntries);
  const minAgeMs = finiteNonNeg(input.minAgeMs, DEFAULT_WORKER_CACHE_MIN_AGE_MS);
  const freshMs = input.freshMs !== undefined
    ? finiteNonNeg(input.freshMs, DEFAULT_WORKER_CACHE_FRESH_MS)
    : Math.min(DEFAULT_WORKER_CACHE_FRESH_MS, minAgeMs);
  const maxAgeMs = Math.max(minAgeMs, finiteNonNeg(input.maxAgeMs, DEFAULT_WORKER_CACHE_MAX_AGE_MS));
  const tmpMaxAgeMs = finiteNonNeg(input.tmpMaxAgeMs, DEFAULT_WORKER_TMP_MAX_AGE_MS);
  const nowMs = input.nowMs !== undefined && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const protectedDirs = new Set<string>();
  if (input.keep !== undefined) protectedDirs.add(input.keep);
  for (const hash of input.keepHashes ?? []) {
    if (WORKER_HASH_RE.test(hash)) protectedDirs.add(`${WORKER_HOME_PREFIX}${hash}`);
  }
  const removed: string[] = [];
  const cached: Array<{ name: string; full: string; mtimeMs: number }> = [];

  const removeConfinedDir = (name: string, full: string) => {
    try {
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory()) return;
      const realChild = realpathSync(full);
      if (!realChild.startsWith(realPrefix)) return;
      rmSync(full, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      const errCode = code(error);
      if (errCode !== "ENOENT" && errCode !== "EBUSY" && errCode !== "ENOTEMPTY") throw error;
    }
  };

  for (const entry of readEntries(workersDir)) {
    if (direntKind(workersDir, entry) !== "dir") continue;
    const full = path.join(workersDir, entry.name);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) continue;
    if (entry.name.startsWith(WORKER_TMP_PREFIX)) {
      if (nowMs - stat.mtimeMs >= tmpMaxAgeMs) removeConfinedDir(entry.name, full);
      continue;
    }
    if (!WORKER_HOME_DIR_RE.test(entry.name)) continue;
    cached.push({ name: entry.name, full, mtimeMs: stat.mtimeMs });
  }

  cached.sort((a, b) => b.mtimeMs - a.mtimeMs || byteCompare(a.name, b.name));
  const protectedCount = cached.reduce((count, item) => count + (protectedDirs.has(item.name) ? 1 : 0), 0);
  const nonProtectedMax = Math.max(0, maxEntries - protectedCount);
  const nonProtectedHardMax = Math.max(0, hardMaxEntries - protectedCount);
  let keptNonProtected = 0;
  for (const item of cached) {
    if (protectedDirs.has(item.name)) continue;
    const ageMs = nowMs - item.mtimeMs;
    const shouldRemove = ageMs >= maxAgeMs
      || (keptNonProtected >= nonProtectedMax && ageMs >= minAgeMs)
      || (keptNonProtected >= nonProtectedHardMax && ageMs >= freshMs);
    if (shouldRemove) removeConfinedDir(item.name, item.full);
    else keptNonProtected += 1;
  }
  return { removed, kept: keptNonProtected + protectedCount };
}

function populateExistingWorkerHome(
  finalRoot: string,
  baseDir: string,
  realHome: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: string | undefined,
  selected: ReadonlyMap<string, string>,
  contentHash: string,
  matchedRequested: string[],
  userOnlySkills: string[],
  nowMs: number,
  cacheHit: boolean,
): PrepareWorkerSkillHomeFsResult {
  const stat = lstatSync(finalRoot);
  if (!stat.isDirectory()) {
    throw new Error(`Skill home path must be a real directory, not a symlink: ${finalRoot}`);
  }
  const home = path.join(finalRoot, "home");
  const linkedSkills = prepareShadowHome(home, realHome, baseDir, selected);
  assertDarwinLibraryLink(home, realHome, platform);
  const claude = prepareClaudeView(path.join(finalRoot, "claude-config"), baseDir, realHome, env, selected);
  if (!hasValidReadyMarker(finalRoot, contentHash)) {
    writeReadyMarkerAtomic(finalRoot, contentHash, false);
  }
  touchMtimeBestEffort(finalRoot, nowMs);
  return {
    root: finalRoot,
    home,
    linkedSkills,
    codexHome: resolveCodexHome(realHome, env),
    claude,
    contentHash,
    matchedRequested,
    userOnlySkills,
    cacheHit,
    evictedHashes: [],
  };
}

function prepareWorkerSkillHomeFsUnsafe(
  input: PrepareWorkerSkillHomeFsInput,
  selected: ReadonlyMap<string, string>,
  matchedRequested: string[],
  userOnlySkills: string[],
  contentHash: string,
): PrepareWorkerSkillHomeFsResult {
  const baseDir = path.resolve(input.baseDir);
  const realHome = path.resolve(input.realHome);
  const env = input.env ?? {};
  const nowMs = input.cache?.nowMs ?? Date.now();
  const workersDir = path.join(baseDir, WORKER_HOMES_SUBDIR);
  ensureRealDir(workersDir, baseDir);
  const dirName = `${WORKER_HOME_PREFIX}${contentHash}`;
  const finalRoot = path.join(workersDir, dirName);

  const existingStat = lstatSync(finalRoot, { throwIfNoEntry: false });
  if (existingStat) {
    if (!existingStat.isDirectory()) {
      throw new Error(`Skill home path must be a real directory, not a symlink: ${finalRoot}`);
    }
    const wasReady = hasValidReadyMarker(finalRoot, contentHash);
    return populateExistingWorkerHome(
      finalRoot, baseDir, realHome, env, input.platform, selected, contentHash, matchedRequested, userOnlySkills, nowMs, wasReady,
    );
  }

  const stageRoot = path.join(
    workersDir,
    `${WORKER_TMP_PREFIX}${contentHash}-${process.pid}-${swapCounter += 1}-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(stageRoot, { mode: 0o700 });
  let published = false;
  try {
    const stageHome = path.join(stageRoot, "home");
    const linkedSkills = prepareShadowHome(stageHome, realHome, baseDir, selected);
    assertDarwinLibraryLink(stageHome, realHome, input.platform);
    const stageClaude = prepareClaudeView(path.join(stageRoot, "claude-config"), baseDir, realHome, env, selected);
    writeReadyMarkerAtomic(stageRoot, contentHash, true);
    touchMtimeBestEffort(stageRoot, nowMs);
    try {
      renameSync(stageRoot, finalRoot);
      published = true;
    } catch (error) {
      const errCode = code(error);
      if (errCode === "EEXIST" || errCode === "ENOTEMPTY" || errCode === "EISDIR" || errCode === "EPERM" || errCode === "EACCES") {
        const winnerStat = lstatSync(finalRoot, { throwIfNoEntry: false });
        if (winnerStat?.isDirectory()) {
          const wasReady = hasValidReadyMarker(finalRoot, contentHash);
          return populateExistingWorkerHome(
            finalRoot, baseDir, realHome, env, input.platform, selected, contentHash, matchedRequested, userOnlySkills, nowMs, wasReady,
          );
        }
      }
      if (errCode === "ENOTDIR") {
        throw new Error(`Skill home path must be a real directory, not a symlink: ${finalRoot}`);
      }
      throw error;
    }
    let evictedHashes: string[] = [];
    try {
      const pruned = pruneWorkerSkillHomesFs({
        ...input.cache,
        baseDir,
        keep: dirName,
        keepHashes: input.keepHashes,
        nowMs,
      });
      evictedHashes = pruned.removed
        .filter((name) => WORKER_HOME_DIR_RE.test(name))
        .map((name) => name.slice(WORKER_HOME_PREFIX.length));
    } catch {
      // Cache pruning is best-effort and must never fail a worker launch.
    }
    return {
      root: finalRoot,
      home: path.join(finalRoot, "home"),
      linkedSkills,
      codexHome: resolveCodexHome(realHome, env),
      claude: stageClaude ? { configDir: path.join(finalRoot, "claude-config"), secureStorageDir: stageClaude.secureStorageDir } : null,
      contentHash,
      matchedRequested,
      userOnlySkills,
      cacheHit: false,
      evictedHashes,
    };
  } finally {
    if (!published) {
      try { rmSync(stageRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

function prepareSkillHomeFsUnsafe(input: PrepareSkillHomeFsInput): PrepareSkillHomeFsResult {
  assertSegment(input.botId, "Bot ID");
  if (input.botId === WORKER_HOMES_SUBDIR) {
    throw new Error("Bot ID 'workers' is reserved");
  }
  const baseDir = path.resolve(input.baseDir);
  const realHome = path.resolve(input.realHome);
  const env = input.env ?? {};
  const root = path.join(baseDir, input.botId);
  ensureRealDir(root, baseDir);
  const selected = discoverSkills(realHome, input.skillNames);
  const home = path.join(root, "home");
  const linkedSkills = prepareShadowHome(home, realHome, baseDir, selected);
  assertDarwinLibraryLink(home, realHome, input.platform);
  const claude = prepareClaudeView(path.join(root, "claude-config"), baseDir, realHome, env, selected);
  return { root, home, linkedSkills, codexHome: resolveCodexHome(realHome, env), claude };
}

const queues = new Map<string, Promise<unknown>>();

function enqueueKey<T>(key: string, work: () => T): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(key, run);
  void run.finally(() => {
    if (queues.get(key) === run) queues.delete(key);
  }).catch(() => {});
  return run;
}

/** Prepare a bot home, serializing same-bot writes inside this host worker. */
export async function prepareSkillHomeFs(input: PrepareSkillHomeFsInput): Promise<PrepareSkillHomeFsResult> {
  return enqueueKey(`bot:${path.resolve(input.baseDir)}\0${input.botId}`, () => prepareSkillHomeFsUnsafe(input));
}

/**
 * Prepare a cached, content-hashed worker shadow skill home under `<baseDir>/workers/w_<sha256>`,
 * exposing ONLY the worker's named skills (from its `Skills:` line or `worker-presets.json` preset)
 * plus every user-only (`disable-model-invocation: true`) `/` skill.
 *
 * Uses atomic staging + rename publication and serializes concurrent writes per content hash so
 * simultaneous worker launches converge without races or partial directories. Returns null when
 * a requested preset is unknown/invalid or when `requireMatch` is true and zero requested skills exist.
 */
export async function prepareWorkerSkillHomeFs(input: PrepareWorkerSkillHomeFsInput): Promise<PrepareWorkerSkillHomeFsResult | null> {
  if (input.skillNames.length > WORKER_SKILL_HOME_MAX_SKILLS) {
    throw new Error(`Worker skill count exceeds maximum of ${WORKER_SKILL_HOME_MAX_SKILLS}`);
  }
  const realHome = path.resolve(input.realHome);
  let effectiveSkillNames = input.skillNames;
  if (effectiveSkillNames.length === 0 && input.presetName !== undefined) {
    const resolved = resolveWorkerPresetSkillsFs(realHome, input.presetName);
    if (!resolved) return null;
    effectiveSkillNames = resolved;
  } else if (effectiveSkillNames.length === 0 && input.requireMatch !== false) {
    return null;
  }
  const { selected, matchedRequested, userOnlySkills } = discoverSkillSelection(realHome, effectiveSkillNames, { caseInsensitive: true });
  if (input.requireMatch && matchedRequested.length === 0) return null;
  const contentHash = computeSkillSetHash(selected);
  const key = `worker:${path.resolve(input.baseDir)}\0${contentHash}`;
  return enqueueKey(key, () => prepareWorkerSkillHomeFsUnsafe(input, selected, matchedRequested, userOnlySkills, contentHash));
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

function copyFdAtomic(srcFd: number, destination: string, mode: number) {
  const dir = path.dirname(destination);
  const tmp = path.join(dir, `.${path.basename(destination)}.bots-adopt-${process.pid}-${randomBytes(4).toString("hex")}`);
  const dstFd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, mode);
  let closed = false;
  try {
    const buf = Buffer.allocUnsafe(65_536);
    for (;;) {
      const read = readSync(srcFd, buf, 0, buf.length, null);
      if (read === 0) break;
      let offset = 0;
      while (offset < read) {
        offset += writeSync(dstFd, buf, offset, read - offset);
      }
    }
    closeSync(dstFd);
    closed = true;
    const latest = lstatSync(destination, { throwIfNoEntry: false });
    if (latest && (!latest.isFile() || latest.nlink !== 1)) {
      unlinkSync(tmp);
      return false;
    }
    renameSync(tmp, destination);
    return true;
  } catch (error) {
    if (!closed) {
      try { closeSync(dstFd); } catch { /* already closed */ }
    }
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
}

function copyTreeNoOverwrite(source: string, destination: string, destRoot: string, tally: AdoptProviderSessionsResult) {
  const srcDirStat = lstatSync(source, { throwIfNoEntry: false });
  if (!srcDirStat || srcDirStat.isSymbolicLink() || !srcDirStat.isDirectory()) return;
  for (const entry of readEntries(source)) {
    const kind = direntKind(source, entry);
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    // Skip links and special files; a session store holds plain files and directories.
    if (kind === "dir") {
      copyTreeNoOverwrite(from, to, destRoot, tally);
    } else if (kind === "file" && !NEVER_LINK.has(entry.name)) {
      let srcFd: number;
      try {
        srcFd = openSync(from, fsConstants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
      } catch (error) {
        if (code(error) === "ENOENT" || code(error) === "ELOOP") continue;
        throw error;
      }
      try {
        const fromStat = fstatSync(srcFd);
        if (!fromStat.isFile()) continue;
        ensureRealDir(destination, destRoot);
        const toStat = lstatSync(to, { throwIfNoEntry: false });
        if (toStat) {
          // Never follow or replace a symlink, hard link, or non-regular file in the real store.
          if (!toStat.isFile() || toStat.nlink !== 1) {
            tally.skipped += 1;
            continue;
          }
          // A transcript only grows. A copy taken while a sibling thread was
          // mid-turn is shorter than its source, so refresh it atomically; never
          // replace a file that is as long or longer.
          if (fromStat.size > toStat.size) {
            if (copyFdAtomic(srcFd, to, (toStat.mode & 0o777) || 0o600)) tally.copied += 1;
            else tally.skipped += 1;
          } else {
            tally.skipped += 1;
          }
        } else {
          if (copyFdAtomic(srcFd, to, (fromStat.mode & 0o777) || 0o600)) tally.copied += 1;
          else tally.skipped += 1;
        }
      } catch (error) {
        if (code(error) !== "ENOENT") throw error;
      } finally {
        closeSync(srcFd);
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
  if (!input.homePath.trim() || input.homePath.includes("\0")) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const baseDir = realpathOrResolve(input.baseDir);
  const resolvedInput = path.resolve(input.homePath);
  const homePath = realpathOrResolve(input.homePath);
  const leaf = input.providerId === "claude-code" ? "claude" : "codex";
  const relative = path.relative(baseDir, homePath);
  const segments = relative.split(path.sep);
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length !== 2 || segments[1] !== leaf) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  assertSegment(segments[0]!, "Bot ID");
  // Reject symlinks on the bot or provider leaf segments even if they target another dir inside baseDir.
  const botDir = path.join(baseDir, segments[0]!);
  const botStat = lstatSync(botDir, { throwIfNoEntry: false });
  if (botStat && (!botStat.isDirectory() || botStat.isSymbolicLink())) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const leafStat = lstatSync(homePath, { throwIfNoEntry: false });
  if (leafStat && (!leafStat.isDirectory() || leafStat.isSymbolicLink())) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const rawParentStat = lstatSync(path.dirname(resolvedInput), { throwIfNoEntry: false });
  if (rawParentStat?.isSymbolicLink()) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const rawInputStat = lstatSync(resolvedInput, { throwIfNoEntry: false });
  if (rawInputStat?.isSymbolicLink()) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const tally: AdoptProviderSessionsResult = { copied: 0, skipped: 0 };
  const real = path.join(path.resolve(input.realHome), input.providerId === "claude-code" ? ".claude" : ".codex");
  const realStat = lstatSync(real, { throwIfNoEntry: false });
  if (realStat?.isSymbolicLink()) {
    throw new Error("Real provider store is a symlink; refusing to copy sessions");
  }
  const stores = input.providerId === "claude-code" ? ["projects"] : ["sessions", "archived_sessions"];
  for (const store of stores) copyTreeNoOverwrite(path.join(homePath, store), path.join(real, store), real, tally);
  return tally;
}

function realpathOrResolve(file: string) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}
