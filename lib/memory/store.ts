// Ported from OpenMausBot, server/memory-store.ts and the file helpers of server/workspace.ts at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot).
// Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0.
// Modified: a bot's folder is the plugin's private state/<bot id>/ folder, passed in rather than derived from a data
// directory; it is never created here (private-state.ts creates it with its ownership marker). Log names must be
// dates. A hard-linked file is refused as well as a symlinked one. Thread notes and the Finder/Obsidian opener are
// dropped. Sizes are characters for MEMORY.md, as BB counts them.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../memory-limit";
import { writeFileAtomic } from "./atomic";
import { redactSecretsInText } from "./redact";

export const MEMORY_INDEX = "MEMORY.md";
export const ARCHIVE_TOPIC = "archive.md";
export const MEMORY_LOG_DIR = "log";
/** Conversation-scoped notes: memory/threads/<thread id>.md, loaded only into that conversation. */
export const MEMORY_THREAD_DIR = "threads";
/** A bot's folder: the plugin's private state/<bot id>/ directory, holding bot.json, SOUL.md and the memory files. */
export interface MemoryFolder { botId: string; dir: string }

export type MemoryDocKind = "index" | "topic" | "log" | "thread";
export interface MemoryDocRef { path: string; kind: MemoryDocKind; name: string }
export type MemoryStoreErrorCode = "path" | "conflict" | "too-large" | "forbidden" | "not-ready";

export class MemoryStoreError extends Error {
  override name = "MemoryStoreError";
  readonly code: MemoryStoreErrorCode;
  readonly currentHash?: string;
  constructor(code: MemoryStoreErrorCode, message: string, conflict?: { currentHash: string }) {
    super(message);
    this.code = code;
    if (conflict) this.currentHash = conflict.currentHash;
  }
}

const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// The one gate for topic names: no slashes (no traversal), no leading dot (no dotfiles or "..").
const TOPIC_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,199}\.md$/u;
const LOG_FILE_NAME = /^\d{4}-\d{2}-\d{2}\.md$/;
// BB thread ids: no dots or slashes, so a thread note's name can never traverse.
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const THREAD_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.md$/;

export function isMemoryTopicName(name: string): boolean {
  return TOPIC_NAME.test(name) && !/ \.md$/.test(name);
}
export function isMemoryLogName(name: string): boolean {
  return LOG_FILE_NAME.test(name);
}
export function isMemoryThreadId(threadId: string): boolean {
  return THREAD_ID.test(threadId);
}
/** The note of one conversation. Throws for anything that is not a plain thread id. */
export function threadNotePath(threadId: string): string {
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new MemoryStoreError("path", `not a thread id: ${JSON.stringify(threadId)}`);
  return `memory/${MEMORY_THREAD_DIR}/${threadId}.md`;
}

function pathError(path: unknown): MemoryStoreError {
  return new MemoryStoreError("path", `not a memory file: ${JSON.stringify(path)}. Use MEMORY.md, memory/<topic>.md, memory/log/<YYYY-MM-DD>.md or memory/threads/<thread id>.md`);
}

/** An allowlist of four shapes, not a sanitiser: anything else would be an arbitrary file read. */
export function parseMemoryPath(path: string): MemoryDocRef {
  if (typeof path !== "string" || !path) throw pathError(path);
  if (path === MEMORY_INDEX) return { path, kind: "index", name: MEMORY_INDEX };
  const parts = path.split("/");
  if (parts.length === 2 && parts[0] === "memory" && isMemoryTopicName(parts[1]!)) return { path, kind: "topic", name: parts[1]! };
  if (parts.length === 3 && parts[0] === "memory" && parts[1] === MEMORY_LOG_DIR && isMemoryLogName(parts[2]!)) return { path, kind: "log", name: parts[2]! };
  if (parts.length === 3 && parts[0] === "memory" && parts[1] === MEMORY_THREAD_DIR && THREAD_FILE_NAME.test(parts[2]!)) return { path, kind: "thread", name: parts[2]! };
  throw pathError(path);
}

function assertFolder(folder: MemoryFolder): void {
  if (!BOT_ID.test(folder.botId)) throw new MemoryStoreError("path", "invalid bot id");
}

function relativeSegments(ref: MemoryDocRef): string[] {
  if (ref.kind === "index") return [MEMORY_INDEX];
  if (ref.kind === "topic") return ["memory", ref.name];
  if (ref.kind === "thread") return ["memory", MEMORY_THREAD_DIR, ref.name];
  return ["memory", MEMORY_LOG_DIR, ref.name];
}

/** A bot on the server's machine can turn memory/ or a topic file into a link to anywhere, so the real path must stay
 * inside the bot's folder, and the file itself must be neither a symlink nor a hard link. */
export function resolveMemoryPath(folder: MemoryFolder, path: string): string {
  assertFolder(folder);
  const ref = parseMemoryPath(path);
  const root = folder.dir;
  const absolute = join(root, ...relativeSegments(ref));
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return absolute;
  }
  let ancestor = dirname(absolute);
  while (!existsSync(ancestor) && ancestor !== root) ancestor = dirname(ancestor);
  const realAncestor = realpathSync(ancestor);
  if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + sep)) {
    throw new MemoryStoreError("path", `memory path escapes the bot's folder: ${JSON.stringify(path)}`);
  }
  try {
    const info = lstatSync(absolute);
    if (info.isSymbolicLink()) throw new MemoryStoreError("path", `memory file is a link, not a file: ${JSON.stringify(path)}`);
    if (!info.isFile() || info.nlink > 1) throw new MemoryStoreError("path", `memory file is not a plain file: ${JSON.stringify(path)}`);
  } catch (error) {
    if (error instanceof MemoryStoreError) throw error;
  }
  return absolute;
}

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
    const marker: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
    return typeof marker === "object" && marker !== null && (marker as { version?: unknown }).version === 3 && (marker as { id?: unknown }).id === folder.botId;
  } catch {
    return false;
  }
}

/** memory/ and memory/log/ inside a bot folder private-state.ts has already created and marked; never the folder. */
export function ensureMemoryFolder(folder: MemoryFolder): void {
  assertFolder(folder);
  if (!ownedFolder(folder)) throw new MemoryStoreError("not-ready", "this bot's private folder is not ready or not safe to write; memory was not changed");
  for (const dir of [join(folder.dir, "memory"), join(folder.dir, "memory", MEMORY_LOG_DIR)]) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!lstatSync(dir).isDirectory()) throw new MemoryStoreError("path", "memory folder is a link, not a folder");
  }
}

function ensureSubfolder(dir: string): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!lstatSync(dir).isDirectory()) throw new MemoryStoreError("path", "memory folder is a link, not a folder");
}

export function hashMemoryText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function memoryLineCount(text: string): number {
  return text ? text.replace(/\n$/, "").split("\n").length : 0;
}

export function memoryOverBudget(text: string): boolean {
  return memoryLineCount(text) > MEMORY_MAX_LINES || text.length > MEMORY_MAX_CHARS;
}

export interface MemoryCapacity {
  lines: number; chars: number; maxLines: number; maxChars: number;
  loadedLines: number; loadedChars: number; truncated: boolean; hash: string;
}

/** Cuts exactly as loadMemory() does: MEMORY_MAX_LINES lines, then MEMORY_MAX_CHARS characters. */
export function cutToBudget(raw: string): { text: string; truncated: boolean } {
  let text = raw;
  let truncated = false;
  if (memoryLineCount(text) > MEMORY_MAX_LINES) {
    text = text.split("\n").slice(0, MEMORY_MAX_LINES).join("\n");
    truncated = true;
  }
  if (text.length > MEMORY_MAX_CHARS) {
    // A surrogate pair sliced in half would leave a lone surrogate: drop it.
    text = text.slice(0, MEMORY_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "");
    truncated = true;
  }
  return { text, truncated };
}

export function memoryCapacity(raw: string): MemoryCapacity {
  const loaded = cutToBudget(raw);
  return {
    lines: memoryLineCount(raw), chars: raw.length, maxLines: MEMORY_MAX_LINES, maxChars: MEMORY_MAX_CHARS,
    loadedLines: memoryLineCount(loaded.text), loadedChars: loaded.text.length, truncated: loaded.truncated, hash: hashMemoryText(raw),
  };
}

export interface MemoryFileInfo { path: string; name: string; bytes: number; modifiedAt: number }

function listMarkdown(dir: string, prefix: string, accept: (name: string) => boolean): MemoryFileInfo[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const files: MemoryFileInfo[] = [];
  for (const name of names) {
    if (!accept(name)) continue;
    try {
      // lstat, not stat: a symlinked topic is not a memory file.
      const info = lstatSync(join(dir, name));
      if (!info.isFile() || info.nlink > 1) continue;
      files.push({ path: `${prefix}/${name}`, name, bytes: info.size, modifiedAt: Math.round(info.mtimeMs) });
    } catch { /* gone between the listing and the stat */ }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

function insideFolder(folder: MemoryFolder, dir: string): boolean {
  try {
    const real = realpathSync(dir), root = realpathSync(folder.dir);
    return real === root || real.startsWith(root + sep);
  } catch { return false; }
}

/** Topic files, archive included, by name. */
export function listMemoryTopics(folder: MemoryFolder): MemoryFileInfo[] {
  assertFolder(folder);
  const dir = join(folder.dir, "memory");
  return insideFolder(folder, dir) ? listMarkdown(dir, "memory", isMemoryTopicName) : [];
}

/** Log days, oldest first. */
export function listMemoryLogs(folder: MemoryFolder): MemoryFileInfo[] {
  assertFolder(folder);
  const dir = join(folder.dir, "memory", MEMORY_LOG_DIR);
  return insideFolder(folder, dir) ? listMarkdown(dir, `memory/${MEMORY_LOG_DIR}`, isMemoryLogName) : [];
}

/** Conversation notes, by thread id. */
export function listMemoryThreadNotes(folder: MemoryFolder): MemoryFileInfo[] {
  assertFolder(folder);
  const dir = join(folder.dir, "memory", MEMORY_THREAD_DIR);
  return insideFolder(folder, dir) ? listMarkdown(dir, `memory/${MEMORY_THREAD_DIR}`, (name) => THREAD_FILE_NAME.test(name)) : [];
}

export interface MemoryOverview { botId: string; index: MemoryCapacity; topics: MemoryFileInfo[]; logs: MemoryFileInfo[]; threads: MemoryFileInfo[] }

export function memoryOverview(folder: MemoryFolder): MemoryOverview {
  return { botId: folder.botId, index: memoryCapacity(readMemoryDoc(folder, MEMORY_INDEX).text), topics: listMemoryTopics(folder), logs: listMemoryLogs(folder), threads: listMemoryThreadNotes(folder) };
}

export interface MemoryDoc { path: string; text: string; hash: string; exists: boolean }

export function readMemoryDoc(folder: MemoryFolder, path: string): MemoryDoc {
  const absolute = resolveMemoryPath(folder, path);
  try {
    const text = readFileSync(absolute, "utf8");
    return { path, text, hash: hashMemoryText(text), exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { path, text: "", hash: hashMemoryText(""), exists: false };
  }
}

export interface MemoryWriteResult { path: string; before: string | null; after: string; hash: string }

/** Atomic, 0600 and redacted; `expectedHash` refuses a save over a write the caller has not seen. */
export function writeMemoryDoc(folder: MemoryFolder, path: string, text: string, opts: { expectedHash?: string } = {}): MemoryWriteResult {
  const ref = parseMemoryPath(path);
  ensureMemoryFolder(folder);
  // memory/threads/ only exists once a conversation has a note.
  if (ref.kind === "thread") ensureSubfolder(join(folder.dir, "memory", MEMORY_THREAD_DIR));
  const absolute = resolveMemoryPath(folder, path);
  const after = redactSecretsInText(text);
  if (Buffer.byteLength(after, "utf8") > MEMORY_FILE_MAX_BYTES) {
    throw new MemoryStoreError("too-large", `memory files are capped at ${Math.round(MEMORY_FILE_MAX_BYTES / 1024)} KB. Move older notes into another topic, or condense this one.`);
  }
  const current = readMemoryDoc(folder, path);
  if (opts.expectedHash !== undefined && opts.expectedHash !== current.hash) {
    throw new MemoryStoreError("conflict", `${path} changed since you read it. Read it again and reapply only your change.`, { currentHash: current.hash });
  }
  writeFileAtomic(absolute, after, { mode: 0o600 });
  return { path, before: current.exists ? current.text : null, after, hash: hashMemoryText(after) };
}

export function deleteMemoryDoc(folder: MemoryFolder, path: string): { path: string; before: string | null } {
  const ref = parseMemoryPath(path);
  if (ref.kind === "index") throw new MemoryStoreError("forbidden", "MEMORY.md cannot be deleted; clear its text instead");
  const absolute = resolveMemoryPath(folder, path);
  const current = readMemoryDoc(folder, path);
  if (current.exists) unlinkSync(absolute);
  return { path, before: current.exists ? current.text : null };
}
