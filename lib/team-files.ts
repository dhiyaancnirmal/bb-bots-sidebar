// Shared team files (Wave 5): one folder beside the plugin's database, team-files/, browsed and edited from the Team
// panel. Every path is relative to that root and checked segment by segment: no "..", no dot-files, no NUL or
// backslash, and no symlink or hard link anywhere on the way, so nothing outside the root is ever read or written.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { TeamEntry, TeamFileView, TeamSave } from "../contract";
import { errorCode, sha256 } from "./kernel";

export const TEAM_FILES_DIR = "team-files";
const TEAM_FILE_MAX_BYTES = 256 * 1024;
const TEAM_LIST_MAX = 500;
const MAX_DEPTH = 12;
const SEGMENT = /^[^/\\.][^/\\]{0,199}$/;
/** A plain name: no slash or backslash, no leading dot, no control character, at most 200 characters. */
const plainName = (name: string) => SEGMENT.test(name) && !name.split("").some((character) => character < " ");

export class TeamFilesError extends Error {
  override name = "TeamFilesError";
}
/** The file or folder is not what the person saw: a save answers with the file as it is now instead of failing. */
class TeamFilesConflict extends TeamFilesError {}

/**
 * A file's revision: the hash of its text, or for a binary or oversized file (no text to show) a hash of its bytes
 * when they were read, else of its identity on disk (device, inode, size, change time). Never empty, so a delete is
 * always checked against the exact file the person saw.
 */
function revision(text: string | null, bytes: Buffer | null, info: Stats) {
  if (text !== null) return sha256(text);
  if (bytes !== null) return createHash("sha256").update("binary\0").update(bytes).digest("hex");
  return sha256(`stat\0${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
}

/** "" is the root. Anything else: up to MAX_DEPTH plain names joined by "/". */
function teamPathSegments(path: string): string[] {
  if (path === "") return [];
  const segments = path.split("/");
  if (segments.length > MAX_DEPTH || segments.some((segment) => !plainName(segment) || segment.trim() !== segment)) {
    throw new TeamFilesError(`Not a team file path: ${JSON.stringify(path)}. Use names without slashes at either end, "..", a leading dot or control characters.`);
  }
  return segments;
}

const modified = (info: Stats) => Math.round(info.mtimeMs);

export function createTeamFiles(databasePath: string) {
  if (!isAbsolute(databasePath)) throw new Error("Team files need an absolute plugin storage path");
  const root = join(dirname(databasePath), TEAM_FILES_DIR);

  function ensureRoot() {
    try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    if (!lstatSync(root).isDirectory()) throw new TeamFilesError("The team files folder is a link, not a folder.");
    return realpathSync(root);
  }
  const stat = (path: string): Stats | null => { try { return lstatSync(path); } catch (error) { if (errorCode(error) === "ENOENT") return null; throw error; } };
  const insideRoot = (absolute: string, realRoot: string) => {
    const parent = realpathSync(absolute);
    if (parent !== realRoot && !parent.startsWith(realRoot + sep)) throw new TeamFilesError("That path leaves the team files folder.");
  };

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
      current = join(current, segment);
      info = stat(current);
      const walked = JSON.stringify(segments.slice(0, index + 1).join("/"));
      const last = index === segments.length - 1;
      if (!info) {
        if (!last) throw new TeamFilesError(`No folder ${walked}.`);
      } else if (info.isSymbolicLink()) {
        throw new TeamFilesError("Team files cannot be links.");
      } else if (!last && !info.isDirectory()) {
        throw new TeamFilesError(`${walked} is not a folder.`);
      } else if (info.isFile() && info.nlink > 1) {
        throw new TeamFilesError("Team files cannot be hard links.");
      } else if (!info.isFile() && !info.isDirectory()) {
        throw new TeamFilesError("Not a plain file or folder.");
      }
    }
    // Belt and braces: the walk above refuses links, and the real parent must still sit inside the real root.
    insideRoot(segments.length > 0 ? dirname(current) : realRoot, realRoot);
    return { absolute: current, info, segments };
  }

  /** Walks `path` again immediately before a write, rename or delete, and checks the parent's real path, so a folder
   * swapped for a link since the first walk is refused. */
  function recheck(path: string, absolute: string) {
    const again = resolve(path);
    if (again.absolute !== absolute) throw new TeamFilesError("That path moved.");
    insideRoot(dirname(absolute), realpathSync(root));
    return again.info;
  }

  function readText(path: string, absolute: string): { file: TeamFileView; ino: number } {
    const fd = (() => {
      try { return openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
        if (errorCode(error) === "ELOOP") throw new TeamFilesError("Team files cannot be links.", { cause: error });
        throw error;
      }
    })();
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) throw new TeamFilesError("Not a plain file.");
      const buffer = info.size > TEAM_FILE_MAX_BYTES ? null : readFileSync(fd);
      const binary = buffer === null || buffer.includes(0);
      const text = binary ? "" : buffer.toString("utf8");
      // A binary or oversized file has no text to edit; its hash is still a revision a delete is checked against.
      return { file: { path, text, bytes: info.size, modifiedAt: modified(info), binary, hash: revision(binary ? null : text, buffer, info) }, ino: info.ino };
    } finally { closeSync(fd); }
  }

  function read(path: string): TeamFileView {
    const { absolute, info } = resolve(path);
    if (info?.isFile() !== true) throw new TeamFilesError("No such file.");
    return readText(path, absolute).file;
  }

  /** Creates or replaces a text file. `expectedHash` null means "create only"; a string must match the file now. */
  function write(path: string, text: string, expectedHash: string | null): TeamFileView {
    if (Buffer.byteLength(text, "utf8") > TEAM_FILE_MAX_BYTES) throw new TeamFilesError(`Team files are capped at ${TEAM_FILE_MAX_BYTES / 1024} KB.`);
    const { absolute, info, segments } = resolve(path);
    if (segments.length === 0) throw new TeamFilesError("Name the file.");
    if (info && !info.isFile()) throw new TeamFilesError("A folder already has that name.");
    if (info) {
      const current = readText(path, absolute).file;
      if (expectedHash === null) throw new TeamFilesError("A file already has that name.");
      if (current.binary || current.hash !== expectedHash) throw new TeamFilesConflict("This file changed since you opened it.");
    } else if (expectedHash !== null) {
      throw new TeamFilesConflict("This file was deleted since you opened it.");
    }
    recheck(path, absolute);
    const temporary = join(dirname(absolute), `.team-${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { writeFileSync(fd, text, "utf8"); } finally { closeSync(fd); }
      // The target as checked: still missing (create) or still the same file (replace), parents still real folders.
      if (recheck(path, absolute)?.ino !== info?.ino) throw new TeamFilesConflict("This file changed since you opened it.");
      renameSync(temporary, absolute);
    } finally {
      try { unlinkSync(temporary); } catch { /* renamed */ }
    }
    return read(path);
  }

  return {
    list(path: string): { path: string; entries: TeamEntry[]; truncated: boolean } {
      const { absolute, info, segments } = resolve(path);
      if (info?.isDirectory() !== true) throw new TeamFilesError("No such folder.");
      const entries = readdirSync(absolute).flatMap((name): TeamEntry[] => {
        const entry = plainName(name) ? stat(join(absolute, name)) : null;
        const entryPath = [...segments, name].join("/");
        if (!entry || entry.isSymbolicLink()) return [];
        if (entry.isDirectory()) return [{ name, path: entryPath, kind: "folder", bytes: 0, modifiedAt: modified(entry) }];
        return entry.isFile() && entry.nlink === 1 ? [{ name, path: entryPath, kind: "file", bytes: entry.size, modifiedAt: modified(entry) }] : [];
      }).sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1);
      return { path: segments.join("/"), entries: entries.slice(0, TEAM_LIST_MAX), truncated: entries.length > TEAM_LIST_MAX };
    },
    read,
    write,
    /** A write that answers a stale hash with the file as it is now (or null when it is gone) instead of failing. */
    save(path: string, text: string, expectedHash: string | null): TeamSave {
      try {
        return { status: "saved", file: write(path, text, expectedHash) };
      } catch (error) {
        if (!(error instanceof TeamFilesConflict)) throw error;
        try { return { status: "conflict", file: read(path) }; } catch { return { status: "conflict", file: null }; }
      }
    },
    mkdir(path: string): TeamEntry {
      const { absolute, info, segments } = resolve(path);
      const name = segments.at(-1);
      if (name === undefined) throw new TeamFilesError("Name the folder.");
      if (info) throw new TeamFilesError("Something already has that name.");
      recheck(path, absolute);
      mkdirSync(absolute, { mode: 0o700 });
      return { name, path: segments.join("/"), kind: "folder", bytes: 0, modifiedAt: modified(lstatSync(absolute)) };
    },
    /**
     * Deletes the file or empty folder the person saw: `expectedKind` must match what is there now, and a file must
     * still have the revision (hash) they read, binary files included. Never recursive.
     */
    remove(path: string, expectedKind: "file" | "folder", expectedHash: string | null) {
      const { absolute, info, segments } = resolve(path);
      if (segments.length === 0) throw new TeamFilesError("The team files folder itself cannot be deleted.");
      if (!info) return { removed: false };
      if (info.isDirectory()) {
        if (expectedKind !== "folder") throw new TeamFilesError("A folder now has that name; nothing was deleted.");
        if (readdirSync(absolute).length > 0) throw new TeamFilesError("Empty the folder before deleting it.");
        const now = recheck(path, absolute);
        if (!(now?.isDirectory() === true && now.ino === info.ino)) throw new TeamFilesError("That folder changed; nothing was deleted.");
        rmdirSync(absolute);
        return { removed: true };
      }
      if (expectedKind !== "file") throw new TeamFilesError("A file now has that name; nothing was deleted.");
      if ((expectedHash ?? "") === "") throw new TeamFilesError("Open the file again before deleting it.");
      const current = readText(path, absolute);
      if (expectedHash !== current.file.hash) throw new TeamFilesError("This file changed since you opened it.");
      const now = recheck(path, absolute);
      if (!(now?.isFile() === true && now.ino === current.ino)) throw new TeamFilesError("This file changed since you opened it.");
      unlinkSync(absolute);
      return { removed: true };
    },
  };
}
