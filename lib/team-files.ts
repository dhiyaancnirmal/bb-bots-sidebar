// Shared team files (Wave 5): one folder beside the plugin's database, team-files/, browsed and edited from the Team
// panel. Every path is relative to that root and checked segment by segment: no "..", no dot-files, no NUL or
// backslash, and no symlink or hard link anywhere on the way, so nothing outside the root is ever read or written.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

export const TEAM_FILES_DIR = "team-files";
export const TEAM_FILE_MAX_BYTES = 256 * 1024;
export const TEAM_LIST_MAX = 500;
const MAX_DEPTH = 12;
const SEGMENT = /^[^/\\\u0000-\u001f.][^/\\\u0000-\u001f]{0,199}$/;

export class TeamFilesError extends Error {
  override name = "TeamFilesError";
  constructor(readonly code: "path" | "missing" | "conflict" | "too-large" | "not-empty" | "exists", message: string, readonly currentHash?: string | null) { super(message); }
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/**
 * A file's revision: the hash of its text, or for a binary or oversized file (no text to show) a hash of its bytes
 * when they were read, else of its identity on disk (device, inode, size, change time). Never empty, so a delete is
 * always checked against the exact file the person saw.
 */
function revision(file: { text: string; binary: boolean; bytes: Buffer | null; info: Stats }) {
  if (!file.binary) return sha256(file.text);
  if (file.bytes) return createHash("sha256").update("binary\0").update(file.bytes).digest("hex");
  return sha256(`stat\0${file.info.dev}:${file.info.ino}:${file.info.size}:${file.info.mtimeMs}:${file.info.ctimeMs}`);
}

/** "" is the root. Anything else: up to MAX_DEPTH plain names joined by "/". */
export function teamPathSegments(path: string): string[] {
  if (typeof path !== "string") throw new TeamFilesError("path", "Not a team file path.");
  if (path === "") return [];
  const segments = path.split("/");
  if (segments.length > MAX_DEPTH || segments.some((segment) => !SEGMENT.test(segment) || segment.trim() !== segment)) {
    throw new TeamFilesError("path", `Not a team file path: ${JSON.stringify(path)}. Use names without slashes at either end, "..", a leading dot or control characters.`);
  }
  return segments;
}

export interface TeamEntry { name: string; path: string; kind: "file" | "folder"; bytes: number; modifiedAt: number }
export interface TeamFile { path: string; text: string; hash: string; bytes: number; modifiedAt: number; binary: boolean }

export function createTeamFiles(databasePath: string) {
  if (!isAbsolute(databasePath)) throw new Error("Team files need an absolute plugin storage path");
  const root = join(dirname(databasePath), TEAM_FILES_DIR);

  function ensureRoot() {
    try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!lstatSync(root).isDirectory()) throw new TeamFilesError("path", "The team files folder is a link, not a folder.");
    return realpathSync(root);
  }
  const stat = (path: string): Stats | null => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } };

  /**
   * The absolute path for `path`, after walking it from the root: every existing segment must be a real folder
   * (or, for the last one, a plain file with one link). A missing tail is allowed; its parent must exist.
   */
  function resolve(path: string): { absolute: string; info: Stats | null; segments: string[] } {
    const segments = teamPathSegments(path);
    const realRoot = ensureRoot();
    let current = realRoot;
    let info: Stats | null = lstatSync(realRoot);
    for (const [index, segment] of segments.entries()) {
      const next = join(current, segment);
      const last = index === segments.length - 1;
      info = stat(next);
      if (!info) {
        if (!last) throw new TeamFilesError("missing", `No folder ${JSON.stringify(segments.slice(0, index + 1).join("/"))}.`);
      } else if (info.isSymbolicLink()) {
        throw new TeamFilesError("path", "Team files cannot be links.");
      } else if (!last && !info.isDirectory()) {
        throw new TeamFilesError("path", `${JSON.stringify(segments.slice(0, index + 1).join("/"))} is not a folder.`);
      } else if (info.isFile() && info.nlink > 1) {
        throw new TeamFilesError("path", "Team files cannot be hard links.");
      } else if (!info.isFile() && !info.isDirectory()) {
        throw new TeamFilesError("path", "Not a plain file or folder.");
      }
      current = next;
    }
    // Belt and braces: the walk above refuses links, and the real parent must still sit inside the real root.
    const parent = realpathSync(segments.length ? dirname(current) : realRoot);
    if (parent !== realRoot && !parent.startsWith(realRoot + sep)) throw new TeamFilesError("path", "That path leaves the team files folder.");
    return { absolute: current, info, segments };
  }

  /** Walks `path` again immediately before a write, rename or delete, and checks the parent's real path, so a folder
   * swapped for a link since the first walk is refused. */
  function recheck(path: string, absolute: string) {
    const again = resolve(path);
    if (again.absolute !== absolute) throw new TeamFilesError("path", "That path moved.");
    const parent = realpathSync(dirname(absolute));
    const realRoot = realpathSync(root);
    if (parent !== realRoot && !parent.startsWith(realRoot + sep)) throw new TeamFilesError("path", "That path leaves the team files folder.");
    return again.info;
  }

  function readText(absolute: string): { text: string; bytes: number; modifiedAt: number; binary: boolean; hash: string; ino: number } {
    let fd: number;
    try { fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new TeamFilesError("path", "Team files cannot be links.");
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) throw new TeamFilesError("path", "Not a plain file.");
      if (info.size > TEAM_FILE_MAX_BYTES) return { text: "", bytes: info.size, modifiedAt: Math.round(info.mtimeMs), binary: true, hash: revision({ text: "", binary: true, bytes: null, info }), ino: info.ino };
      const buffer = readFileSync(fd);
      const binary = buffer.includes(0);
      const text = binary ? "" : buffer.toString("utf8");
      return { text, bytes: info.size, modifiedAt: Math.round(info.mtimeMs), binary, hash: revision({ text, binary, bytes: binary ? buffer : null, info }), ino: info.ino };
    } finally { closeSync(fd); }
  }

  return {
    root: () => root,
    list(path: string): { path: string; entries: TeamEntry[]; truncated: boolean } {
      const { absolute, info, segments } = resolve(path);
      if (!info || !info.isDirectory()) throw new TeamFilesError("missing", "No such folder.");
      const entries: TeamEntry[] = [];
      for (const name of readdirSync(absolute).sort((a, b) => a.localeCompare(b))) {
        if (!SEGMENT.test(name)) continue;
        const entry = stat(join(absolute, name));
        if (!entry || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) entries.push({ name, path: [...segments, name].join("/"), kind: "folder", bytes: 0, modifiedAt: Math.round(entry.mtimeMs) });
        else if (entry.isFile() && entry.nlink === 1) entries.push({ name, path: [...segments, name].join("/"), kind: "file", bytes: entry.size, modifiedAt: Math.round(entry.mtimeMs) });
      }
      entries.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1) || a.name.localeCompare(b.name));
      return { path: segments.join("/"), entries: entries.slice(0, TEAM_LIST_MAX), truncated: entries.length > TEAM_LIST_MAX };
    },
    read(path: string): TeamFile {
      const { absolute, info } = resolve(path);
      if (!info || !info.isFile()) throw new TeamFilesError("missing", "No such file.");
      const { ino: _ino, ...file } = readText(absolute);
      // A binary or oversized file has no text to edit; its hash is still a revision a delete is checked against.
      return { path, ...file };
    },
    /** Creates or replaces a text file. `expectedHash` null means "create only"; a string must match the file now. */
    write(path: string, text: string, expectedHash: string | null): TeamFile {
      if (Buffer.byteLength(text, "utf8") > TEAM_FILE_MAX_BYTES) throw new TeamFilesError("too-large", `Team files are capped at ${TEAM_FILE_MAX_BYTES / 1024} KB.`);
      const { absolute, info, segments } = resolve(path);
      if (!segments.length) throw new TeamFilesError("path", "Name the file.");
      if (info && !info.isFile()) throw new TeamFilesError("exists", "A folder already has that name.");
      if (info) {
        const current = readText(absolute);
        if (expectedHash === null) throw new TeamFilesError("exists", "A file already has that name.", current.hash);
        if (current.binary || current.hash !== expectedHash) throw new TeamFilesError("conflict", "This file changed since you opened it.", current.hash);
      } else if (expectedHash !== null) {
        throw new TeamFilesError("conflict", "This file was deleted since you opened it.", null);
      }
      recheck(path, absolute);
      const temporary = join(dirname(absolute), `.team-${randomUUID()}.tmp`);
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try { writeFileSync(fd, text, "utf8"); } finally { closeSync(fd); }
        // The target as checked: still missing (create) or still the same file (replace), parents still real folders.
        const now = recheck(path, absolute);
        if (Boolean(now) !== Boolean(info) || (now && info && now.ino !== info.ino)) throw new TeamFilesError("conflict", "This file changed since you opened it.");
        renameSync(temporary, absolute);
      } finally {
        try { unlinkSync(temporary); } catch { /* renamed */ }
      }
      return this.read(path);
    },
    mkdir(path: string): TeamEntry {
      const { absolute, info, segments } = resolve(path);
      if (!segments.length) throw new TeamFilesError("path", "Name the folder.");
      if (info) throw new TeamFilesError("exists", "Something already has that name.");
      recheck(path, absolute);
      mkdirSync(absolute, { mode: 0o700 });
      const made = lstatSync(absolute);
      return { name: segments.at(-1)!, path: segments.join("/"), kind: "folder", bytes: 0, modifiedAt: Math.round(made.mtimeMs) };
    },
    /**
     * Deletes the file or empty folder the person saw: `expectedKind` must match what is there now, and a file must
     * still have the revision (hash) they read, binary files included. Never recursive.
     */
    remove(path: string, expectedKind: "file" | "folder", expectedHash: string | null) {
      const { absolute, info, segments } = resolve(path);
      if (!segments.length) throw new TeamFilesError("path", "The team files folder itself cannot be deleted.");
      if (!info) return { removed: false };
      const kind = info.isDirectory() ? "folder" : "file";
      if (kind !== expectedKind) throw new TeamFilesError("conflict", kind === "folder" ? "A folder now has that name; nothing was deleted." : "A file now has that name; nothing was deleted.");
      if (kind === "folder") {
        if (readdirSync(absolute).length) throw new TeamFilesError("not-empty", "Empty the folder before deleting it.");
        const now = recheck(path, absolute);
        if (!now?.isDirectory() || now.ino !== info.ino) throw new TeamFilesError("conflict", "That folder changed; nothing was deleted.");
        rmdirSync(absolute);
        return { removed: true };
      }
      if (!expectedHash) throw new TeamFilesError("conflict", "Open the file again before deleting it.");
      const current = readText(absolute);
      if (expectedHash !== current.hash) throw new TeamFilesError("conflict", "This file changed since you opened it.", current.hash);
      const now = recheck(path, absolute);
      if (!now?.isFile() || now.ino !== current.ino) throw new TeamFilesError("conflict", "This file changed since you opened it.", current.hash);
      unlinkSync(absolute);
      return { removed: true };
    },
  };
}
export type TeamFiles = ReturnType<typeof createTeamFiles>;
