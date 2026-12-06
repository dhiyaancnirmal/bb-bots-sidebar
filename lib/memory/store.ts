// Ported from OpenMausBot, server/memory-store.ts and the file helpers of server/workspace.ts at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot).
// Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0.
// Modified: a bot's folder is the plugin's private state/<bot id>/ folder, passed in rather than derived from a data
// directory; it is never created here (private-state.ts creates it with its ownership marker). Log names must be
// dates. A hard-linked file is refused as well as a symlinked one. Thread notes and the Finder/Obsidian opener are
// dropped. Sizes are characters for MEMORY.md, as BB counts them.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { z } from "zod";

import { errorCode, safeJson, sha256 } from "../kernel";
import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../memory-limit";
import { writeFileAtomic } from "./atomic";
import { redactSecretsInText } from "./redact";

export const MEMORY_INDEX = "MEMORY.md";
export const ARCHIVE_PATH = "memory/archive.md";
/** A bot's folder: the plugin's private state/<bot id>/ directory, holding bot.json, SOUL.md and the memory files. */
export type MemoryFolder = { botId: string; dir: string };

export type MemoryDocKind = "index" | "topic" | "log" | "thread";
export type MemoryDocRef = { path: string; kind: MemoryDocKind; name: string };

export class MemoryStoreError extends Error {
  override name = "MemoryStoreError";
  constructor(readonly code: "path" | "conflict" | "too-large" | "forbidden" | "not-ready", message: string, readonly currentHash?: string) {
    super(message);
  }
}

/** Bot and BB thread ids: no dots or slashes, so a folder or a thread note's name can never traverse. */
export const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// The one gate for topic names: no slashes (no traversal), no leading dot (no dotfiles or "..").
const TOPIC_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,199}\.md$/u;
export const LOG_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The memory/ subfolder each kind of file lives in, and the names it accepts. MEMORY.md is the folder's own. */
const KINDS = {
  topic: { segments: ["memory"], accepts: (name: string) => TOPIC_NAME.test(name) && !name.endsWith(" .md") },
  log: { segments: ["memory", "log"], accepts: (name: string) => LOG_DAY.test(name.slice(0, -3)) && name.endsWith(".md") },
  thread: { segments: ["memory", "threads"], accepts: (name: string) => PLAIN_ID.test(name.slice(0, -3)) && name.endsWith(".md") },
} as const;

export const isMemoryTopicName = KINDS.topic.accepts;

/** The note of one conversation. Throws for anything that is not a plain thread id. */
export function threadNotePath(threadId: string): string {
  if (!PLAIN_ID.test(threadId)) throw new MemoryStoreError("path", `not a thread id: ${JSON.stringify(threadId)}`);
  return `memory/threads/${threadId}.md`;
}

/**
 * A memory path in the one spelling the journal and the prompt use. macOS (APFS) and Windows match names without
 * case, so "memory/Archive.md" and "memory/archive.md" are one file there: the archive always takes its reserved
 * name, and a topic takes the spelling of a file already on disk that differs only in case. Logs, thread notes and
 * MEMORY.md have fixed shapes and pass through.
 */
export function canonicalMemoryPath(folder: MemoryFolder, path: string): string {
  const ref = parseMemoryPath(path);
  if (ref.kind !== "topic") return ref.path;
  const lower = ref.name.toLowerCase();
  if (lower === "archive.md") return ARCHIVE_PATH;
  let names: string[] = [];
  try { names = readdirSync(join(folder.dir, "memory")); } catch { /* no memory/ yet */ }
  if (names.includes(ref.name)) return ref.path;
  const existing = names.find((name) => name.toLowerCase() === lower && isMemoryTopicName(name));
  return existing === undefined ? ref.path : `memory/${existing}`;
}

/** An allowlist of four shapes, not a sanitiser: anything else would be an arbitrary file read. */
export function parseMemoryPath(path: unknown): MemoryDocRef {
  if (path === MEMORY_INDEX) return { path, kind: "index", name: MEMORY_INDEX };
  const parts = typeof path === "string" ? path.split("/") : [];
  const name = parts.at(-1) ?? "";
  for (const kind of ["topic", "log", "thread"] as const) {
    const { segments, accepts } = KINDS[kind];
    if (typeof path === "string" && parts.slice(0, -1).join("/") === segments.join("/") && accepts(name)) return { path, kind, name };
  }
  throw new MemoryStoreError("path", `not a memory file: ${JSON.stringify(path)}. Use MEMORY.md, memory/<topic>.md, memory/log/<YYYY-MM-DD>.md or memory/threads/<thread id>.md`);
}

function assertFolder(folder: MemoryFolder): void {
  if (!PLAIN_ID.test(folder.botId)) throw new MemoryStoreError("path", "invalid bot id");
}

const lstat = (path: string) => {
  try { return lstatSync(path); } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
};
const plainFile = (info: { isFile(): boolean; nlink: number }) => info.isFile() && info.nlink <= 1;

/** A bot on the server's machine can turn memory/, memory/threads/ or a topic file into a link to anywhere. So every
 * segment below the bot's folder is walked with lstat: each folder on the way must be a real folder (never a link),
 * the file itself neither a symlink nor a hard link, and the real path of its parent must sit inside the real folder. */
export function resolveMemoryPath(folder: MemoryFolder, path: string): string {
  assertFolder(folder);
  const ref = parseMemoryPath(path);
  const segments = ref.kind === "index" ? [ref.name] : [...KINDS[ref.kind].segments, ref.name];
  const absolute = join(folder.dir, ...segments);
  try { realpathSync(folder.dir); } catch { return absolute; }
  for (const [index, segment] of segments.entries()) {
    const info = lstat(join(folder.dir, ...segments.slice(0, index), segment));
    if (!info) break;
    const last = index === segments.length - 1;
    if (info.isSymbolicLink()) throw new MemoryStoreError("path", last ? `memory file is a link, not a file: ${JSON.stringify(path)}` : `memory folder is a link, not a folder: ${JSON.stringify(segments.slice(0, index + 1).join("/"))}`);
    if (!last && !info.isDirectory()) throw new MemoryStoreError("path", `not a memory folder: ${JSON.stringify(segments.slice(0, index + 1).join("/"))}`);
    if (last && !plainFile(info)) throw new MemoryStoreError("path", `memory file is not a plain file: ${JSON.stringify(path)}`);
  }
  assertInsideFolder(folder, dirname(absolute), path);
  return absolute;
}

/** The real path of `dir` (or of its nearest existing ancestor) is the bot's real folder or inside it. */
function assertInsideFolder(folder: MemoryFolder, dir: string, path: string): void {
  const realRoot = realpathSync(folder.dir);
  let ancestor = dir;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  const realAncestor = realpathSync(ancestor);
  if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + sep)) {
    throw new MemoryStoreError("path", `memory path escapes the bot's folder: ${JSON.stringify(path)}`);
  }
}

const markerSchema = z.object({ version: z.literal(3), id: z.string() });

/** The folder is a real directory (no link anywhere above it) holding this bot's ownership marker, as private-state.ts
 * writes it: a plain bot.json naming this bot. */
function ownedFolder(folder: MemoryFolder): boolean {
  try {
    for (let dir = folder.dir; ; dir = dirname(dir)) {
      if (!lstatSync(dir).isDirectory()) return false;
      if (dirname(dir) === dir) break;
    }
    const markerPath = join(folder.dir, "bot.json");
    const info = lstatSync(markerPath);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) return false;
    return markerSchema.safeParse(safeJson(readFileSync(markerPath, "utf8"))).data?.id === folder.botId;
  } catch {
    return false;
  }
}

/** mkdir 0700 below a checked parent, then refuse anything that is not a real folder there. */
function ensureDir(dir: string): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  if (!lstatSync(dir).isDirectory()) throw new MemoryStoreError("path", "memory folder is a link, not a folder");
}

/** memory/ and memory/log/ inside a bot folder private-state.ts has already created and marked; never the folder. */
export function ensureMemoryFolder(folder: MemoryFolder): void {
  assertFolder(folder);
  if (!ownedFolder(folder)) throw new MemoryStoreError("not-ready", "this bot's private folder is not ready or not safe to write; memory was not changed");
  ensureDir(join(folder.dir, "memory"));
  ensureDir(join(folder.dir, "memory", "log"));
}

export const memoryLineCount = (text: string): number => text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;

export const memoryOverBudget = (text: string): boolean => memoryLineCount(text) > MEMORY_MAX_LINES || text.length > MEMORY_MAX_CHARS;

/** Cuts exactly as loadMemory() does: MEMORY_MAX_LINES lines, then MEMORY_MAX_CHARS characters. */
export function cutToBudget(raw: string): { text: string; truncated: boolean } {
  const lines = memoryLineCount(raw) > MEMORY_MAX_LINES ? raw.split("\n").slice(0, MEMORY_MAX_LINES).join("\n") : raw;
  // A surrogate pair sliced in half would leave a lone surrogate: drop it.
  const text = lines.length > MEMORY_MAX_CHARS ? lines.slice(0, MEMORY_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "") : lines;
  return { text, truncated: lines !== raw || text !== lines };
}

export function memoryCapacity(raw: string) {
  const loaded = cutToBudget(raw).text;
  return {
    lines: memoryLineCount(raw), chars: raw.length, maxLines: MEMORY_MAX_LINES, maxChars: MEMORY_MAX_CHARS,
    loadedLines: memoryLineCount(loaded), loadedChars: loaded.length, truncated: loaded !== raw, hash: sha256(raw),
  };
}

export type MemoryFileInfo = { path: string; name: string; bytes: number; modifiedAt: number };

/** One kind's files, by name. Every folder between them and the bot's folder must be a real folder inside it. */
export function listMemoryFiles(folder: MemoryFolder, kind: keyof typeof KINDS): MemoryFileInfo[] {
  assertFolder(folder);
  const { segments, accepts } = KINDS[kind];
  const dir = join(folder.dir, ...segments);
  let names: string[];
  try {
    for (let at = dir; at !== folder.dir; at = dirname(at)) if (!at.startsWith(folder.dir + sep) || !lstatSync(at).isDirectory()) return [];
    const real = realpathSync(dir), root = realpathSync(folder.dir);
    if (real !== root && !real.startsWith(root + sep)) return [];
    names = readdirSync(dir);
  } catch { return []; }
  const files: MemoryFileInfo[] = [];
  for (const name of names.filter(accepts)) {
    try {
      // lstat, not stat: a symlinked topic is not a memory file.
      const info = lstatSync(join(dir, name));
      if (plainFile(info)) files.push({ path: `${segments.join("/")}/${name}`, name, bytes: info.size, modifiedAt: Math.round(info.mtimeMs) });
    } catch { /* gone between the listing and the stat */ }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export function memoryOverview(folder: MemoryFolder) {
  return { botId: folder.botId, index: memoryCapacity(readMemoryDoc(folder, MEMORY_INDEX).text), topics: listMemoryFiles(folder, "topic"), logs: listMemoryFiles(folder, "log"), threads: listMemoryFiles(folder, "thread") };
}

export type MemoryDoc = { path: string; text: string; hash: string; exists: boolean };

export function readMemoryDoc(folder: MemoryFolder, path: string): MemoryDoc {
  const absolute = resolveMemoryPath(folder, path);
  let fd: number;
  try {
    // O_NOFOLLOW: a file swapped for a link after the check is refused, not followed.
    fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw new MemoryStoreError("path", `memory file is a link, not a file: ${JSON.stringify(path)}`);
    if (errorCode(error) !== "ENOENT") throw error;
    return { path, text: "", hash: sha256(""), exists: false };
  }
  try {
    if (!plainFile(fstatSync(fd))) throw new MemoryStoreError("path", `memory file is not a plain file: ${JSON.stringify(path)}`);
    const text = readFileSync(fd, "utf8");
    return { path, text, hash: sha256(text), exists: true };
  } finally { closeSync(fd); }
}

const before = (doc: MemoryDoc) => doc.exists ? doc.text : null;

/** Atomic, 0600 and redacted; `expectedHash` refuses a save over a write the caller has not seen. */
export function writeMemoryDoc(folder: MemoryFolder, path: string, text: string, expectedHash?: string): { before: string | null; after: string; hash: string } {
  const ref = parseMemoryPath(path);
  ensureMemoryFolder(folder);
  // memory/threads/ only exists once a conversation has a note; memory/ itself is checked first, never a link.
  if (ref.kind === "thread") {
    const dir = join(folder.dir, "memory", "threads");
    if (!lstatSync(join(folder.dir, "memory")).isDirectory()) throw new MemoryStoreError("path", "memory folder is a link, not a folder");
    ensureDir(dir);
    assertInsideFolder(folder, dir, "memory/threads");
  }
  const absolute = resolveMemoryPath(folder, path);
  const after = redactSecretsInText(text);
  if (Buffer.byteLength(after, "utf8") > MEMORY_FILE_MAX_BYTES) {
    throw new MemoryStoreError("too-large", `memory files are capped at ${Math.round(MEMORY_FILE_MAX_BYTES / 1024)} KB. Move older notes into another topic, or condense this one.`);
  }
  const current = readMemoryDoc(folder, path);
  if (expectedHash !== undefined && expectedHash !== current.hash) {
    throw new MemoryStoreError("conflict", `${path} changed since you read it. Read it again and reapply only your change.`, current.hash);
  }
  // Checked again immediately before the write, so a folder swapped for a link since the first check is refused.
  if (recheck(folder, path) !== absolute) throw new MemoryStoreError("path", `memory path moved: ${JSON.stringify(path)}`);
  writeFileAtomic(absolute, after, { mode: 0o600 });
  return { before: before(current), after, hash: sha256(after) };
}

function recheck(folder: MemoryFolder, path: string): string {
  const absolute = resolveMemoryPath(folder, path);
  assertInsideFolder(folder, dirname(absolute), path);
  return absolute;
}

export function deleteMemoryDoc(folder: MemoryFolder, path: string): { path: string; before: string | null } {
  if (parseMemoryPath(path).kind === "index") throw new MemoryStoreError("forbidden", "MEMORY.md cannot be deleted; clear its text instead");
  const current = readMemoryDoc(folder, path);
  if (current.exists) unlinkSync(recheck(folder, path));
  return { path, before: before(current) };
}
