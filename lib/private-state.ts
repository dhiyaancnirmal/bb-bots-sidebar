import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse } from "node:path";
import { z } from "zod";
import { stateFileSchema, type BotMetadata, type BotStateFile } from "../contract";
import { errorCode, safeJson, sha256 } from "./kernel";
import { SOUL_MAX_CHARS, validateMemory } from "./memory-limit";
import { nextTimestamp, type BotStore, type LegacyBotStateSource } from "./bot-store";
import { createBotMemory, MemoryStoreError, type MemoryWho } from "./memory/bot-memory";

export class BotStateConflictError extends Error {
  override name = "BotStateConflictError";
}

export const stateFiles = stateFileSchema.options;
/** The files the row exports. MEMORY.md is not one: its file is the source of truth (lib/memory/), never rewritten from
 * the row's frozen copy. */
export const exportedStateFiles = ["SOUL.md", "settings.json"] as const;
export const legacyStateFiles = ["SOUL.md", "AGENTS.md", "MEMORY.md", "settings.json"] as const;
type StoredStateFile = typeof legacyStateFiles[number];
const settingsSchema = z.record(z.string(), z.json());
export function stateContent(bot: BotMetadata, file: StoredStateFile): string {
  switch (file) {
    case "SOUL.md": return bot.soul;
    case "AGENTS.md": return bot.agents;
    case "MEMORY.md": return bot.memory;
    case "settings.json": return `${JSON.stringify(bot.settings, null, 2)}\n`;
  }
}
export function applyState(bot: BotMetadata, file: StoredStateFile, content: string, legacyImport = false): BotMetadata {
  if (file === "MEMORY.md" && !legacyImport) validateMemory(content);
  if (content.length > (file === "SOUL.md" ? SOUL_MAX_CHARS : file === "AGENTS.md" ? 4096 : 16384)) throw new Error(`${file} is too large`);
  switch (file) {
    case "SOUL.md": return { ...bot, soul: content };
    case "AGENTS.md": return { ...bot, agents: content };
    case "MEMORY.md": return { ...bot, memory: content };
    case "settings.json": {
      const next = { ...bot, settings: settingsSchema.parse(JSON.parse(content)) };
      if (stateContent(next, file).length > 16384) throw new Error(`${file} is too large`);
      return next;
    }
  }
}

function assertId(id: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error("Invalid bot ID");
}
function withHashes(bot: BotMetadata): BotMetadata {
  return { ...bot, stateHashes: { ...bot.stateHashes, "SOUL.md": sha256(stateContent(bot, "SOUL.md")), "settings.json": sha256(stateContent(bot, "settings.json")) } };
}
function document(bot: BotMetadata, file: Exclude<BotStateFile, "MEMORY.md">) {
  const content = stateContent(bot, file);
  return { botId: bot.id, file, content, sha256: sha256(content) };
}
function stat(path: string) {
  try { return lstatSync(path); } catch (error) { if (errorCode(error) === "ENOENT") return null; throw error; }
}
function assertDirectory(path: string) {
  // Check ancestors as well: a safe-looking leaf below a symlink is not confined.
  if (path !== parse(path).root) assertDirectory(dirname(path));
  if (!lstatSync(path).isDirectory()) throw new Error("Private state root must be a real directory, not a symlink");
}
function ensureDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  assertDirectory(path);
}
function privateMode(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { if ((fstatSync(fd).mode & 0o777) !== 0o700) fchmodSync(fd, 0o700); } finally { closeSync(fd); }
}
function assertExport(path: string) {
  const info = stat(path);
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Private state export must be an unlinked regular file, not a symlink");
  return info;
}
function atomicExport(directory: string, file: string, content: string) {
  const destination = join(directory, file);
  const existing = assertExport(destination);
  if (existing?.size === Buffer.byteLength(content) && (existing.mode & 0o777) === 0o600) {
    const current = openSync(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(current);
      if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe state export");
      if (readFileSync(current, "utf8") === content) return;
    } finally { closeSync(current); }
  }
  const temporary = join(directory, `.export-${randomUUID()}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { fchmodSync(fd, 0o600); writeFileSync(fd, content, "utf8"); } finally { closeSync(fd); }
    renameSync(temporary, join(directory, file));
  } finally {
    removeLeftover(temporary);
  }
}
function removeLeftover(path: string) {
  try { unlinkSync(path); } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
}
/** An ownership marker naming this bot, at the given version (2: a legacy source; 3: the private folder). */
const ownedBy = (text: string, version: number, id: string) => z.object({ version: z.literal(version), id: z.literal(id) }).safeParse(safeJson(text)).success;

/** Each kind ("source", "export", "memory") with its current warning. */
const stateWarningsSchema = z.record(z.string(), z.string());
type StateWarnings = z.infer<typeof stateWarningsSchema>;
export function createPrivateBotState(bb: BbPluginApi, store: BotStore, publish: () => void) {
  const preparing = new Map<string, Promise<BotMetadata>>();
  const localWarnings = new Map<string, StateWarnings>();
  const storedWarnings = (botId: string) => stateWarningsSchema.nullable().catch(null).parse(store.state<unknown>(`private-state-warning:${botId}`));
  function directory(botId: string) {
    assertId(botId);
    if (!isAbsolute(store.databasePath)) throw new Error("Private state requires an absolute SDK storage database path");
    return join(dirname(store.databasePath), "state", botId);
  }
  const memory = createBotMemory({
    folder: directory, rows: store.memoryJournal, state: store.state, setState: store.setState,
    log: (line) => { try { bb.log.warn(line); } catch { /* logging never fails a write */ } },
  });
  function warning(botId: string, kind: "source" | "export" | "memory", message?: string) {
    // Warning persistence/logging is itself best-effort, never a failed state write.
    const key = `private-state-warning:${botId}`;
    let previous = localWarnings.get(botId);
    try { previous ??= storedWarnings(botId) ?? {}; } catch { /* Retain the in-memory warning if storage is unavailable. */ }
    const next: StateWarnings = message === undefined ? Object.fromEntries(Object.entries(previous ?? {}).filter(([key]) => key !== kind)) : { ...previous, [kind]: message };
    localWarnings.set(botId, next);
    try { store.setState(key, next); } catch { /* The canonical write has already committed. */ }
    if (message !== undefined && previous?.[kind] !== message) {
      try { bb.log.warn(message); } catch { /* Logging cannot invalidate a committed write. */ }
    }
  }
  function warnings(): string[] {
    return store.list().flatMap((bot) => Object.values(localWarnings.get(bot.id) ?? storedWarnings(bot.id) ?? {}));
  }
  /** Async for its callers; every step is synchronous, so nothing yields between the ownership checks and renames. */
  const mirror = (input: BotMetadata) => { mirrorNow(input); return Promise.resolve(); };
  function mirrorNow(input: BotMetadata) {
    try {
      // A caller's stale snapshot must never replace newer committed exports.
      const bot = store.require(input.id);
      const path = directory(bot.id);
      const root = dirname(path);
      assertDirectory(dirname(root));
      ensureDirectory(root);
      ensureDirectory(path);
      const markerPath = join(path, "bot.json");
      if (assertExport(markerPath)) {
        const fd = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          if (fstatSync(fd).size > 1024 * 1024) throw new Error("Private state ownership marker is too large");
          if (!ownedBy(readFileSync(fd, "utf8"), 3, bot.id)) throw new Error("Private state ownership marker does not match this bot");
        } finally { closeSync(fd); }
      } else if (readdirSync(path).length > 0) {
        throw new Error("Private state directory has no ownership marker; refusing to adopt existing files");
      }
      // Preflight every destination before writing any exports. These bounded,
      // synchronous operations never yield between ownership checks and renames.
      for (const file of exportedStateFiles) assertExport(join(path, file));
      privateMode(root);
      privateMode(path);
      const metadata: Partial<BotMetadata> = { ...bot };
      delete metadata.soul;
      delete metadata.agents;
      delete metadata.memory;
      delete metadata.settings;
      delete metadata.stateHashes;
      atomicExport(path, "bot.json", `${JSON.stringify({ version: 3, ...metadata }, null, 2)}\n`);
      for (const file of exportedStateFiles) atomicExport(path, file, stateContent(bot, file));
      warning(bot.id, "export");
    } catch {
      // Do not leak filesystem paths through warnings shown in bot/agent UIs.
      warning(input.id, "export", `Bot ${input.id}: private state exports could not be refreshed (storage unavailable or ownership unsafe). State remains saved in SQLite.`);
    }
  }
  async function importSource(bot: BotMetadata, source: LegacyBotStateSource) {
    const root = source.path.replace(/\/+$/, "");
    if ((!root.startsWith("/") && !root.startsWith("~/")) || root.split("/").includes("..") || root.includes("\0")) throw new Error("Invalid legacy source");
    const readSource = async (file: string) => {
      const result = await bb.sdk.files.read({ hostId: source.hostId, rootPath: root, path: `${root}/${file}` });
      return result.contentEncoding === "utf8" ? result.content : Buffer.from(result.content, "base64").toString("utf8");
    };
    const checkOwner = async () => {
      if (!ownedBy(await readSource("bot.json"), 2, bot.id)) throw new Error("Legacy ownership mismatch");
    };
    // Never fetch any state document before proving that the source is this bot's.
    await checkOwner();
    const contents: { file: StoredStateFile; content: string }[] = [];
    for (const file of legacyStateFiles) {
      const content = await readSource(file);
      applyState(bot, file, content, true);
      contents.push({ file, content });
    }
    await checkOwner(); // Discard the whole import if ownership changed mid-read.
    return contents;
  }
  async function initialize(botId: string) {
    const initial = store.require(botId);
    let imported: Awaited<ReturnType<typeof importSource>> | null = null;
    if (!initial.stateReady) {
      try {
        const source = store.legacySource(botId);
        if (source) imported = await importSource(initial, source);
      } catch { /* the fallback below */ }
    }
    const outcome = { changed: false, usedFallback: false };
    const bot = store.mutate(botId, (current) => {
      let next = current;
      if (!current.stateReady) {
        for (const state of imported ?? []) next = applyState(next, state.file, state.content, true);
        outcome.usedFallback = !initial.stateReady && imported === null;
        next = { ...next, stateReady: true };
      }
      next = withHashes(next);
      outcome.changed = !current.stateReady || exportedStateFiles.some((file) => current.stateHashes[file] !== next.stateHashes[file]);
      return outcome.changed ? { ...next, updatedAt: nextTimestamp(current.updatedAt) } : current;
    });
    if (outcome.usedFallback) warning(botId, "source", `Bot ${botId}: legacy state was missing, offline, corrupt, or not owned by this bot. Kept this bot's cached SQLite state; legacy import will not be retried.`);
    await mirror(bot);
    // After the mirror: the folder and its ownership marker exist before any memory file does.
    try {
      if (memory.migrate(store.require(botId))) outcome.changed = true;
      warning(botId, "memory");
    } catch {
      warning(botId, "memory", `Bot ${botId}: memory could not be moved into its files yet. Sessions keep loading the database copy; the move is retried.`);
    }
    if (outcome.changed) publish();
    return store.require(botId);
  }
  function prepare(botId: string) {
    assertId(botId);
    const current = preparing.get(botId);
    if (current) return current;
    const promise = initialize(botId).finally(() => preparing.delete(botId));
    preparing.set(botId, promise);
    return promise;
  }
  async function read(bot: BotMetadata, file: BotStateFile) {
    assertId(bot.id);
    stateFileSchema.parse(file);
    if (!store.require(bot.id).stateReady || (file === "MEMORY.md" && !memory.migrated(bot.id))) await prepare(bot.id);
    if (file === "MEMORY.md") {
      const doc = memory.read(bot.id, "MEMORY.md");
      return { botId: bot.id, file, content: doc.text, sha256: doc.hash };
    }
    return document(store.require(bot.id), file);
  }
  async function update(botId: string, file: BotStateFile, content: string, expectedSha256: string, who: MemoryWho = { actor: "person", via: "state_update" }) {
    assertId(botId);
    stateFileSchema.parse(file);
    if (file === "MEMORY.md") {
      store.require(botId);
      if (!memory.migrated(botId)) await prepare(botId);
      try {
        const written = memory.overwrite(botId, content, expectedSha256, who);
        publish();
        return { botId, file, content: written.doc.text, sha256: written.doc.hash };
      } catch (error) {
        if (error instanceof MemoryStoreError && error.code === "conflict") throw new BotStateConflictError(`${file} changed. Read it again and merge your update.`);
        throw error;
      }
    }
    const initial = store.require(botId);
    applyState(initial, file, content);
    if (!initial.stateReady) await prepare(botId);
    const bot = store.mutate(botId, (current) => {
      if (sha256(stateContent(current, file)) !== expectedSha256) throw new BotStateConflictError(`${file} changed. Read it again and merge your update.`);
      return withHashes({ ...applyState(current, file, content), updatedAt: nextTimestamp(current.updatedAt) });
    });
    await mirror(bot);
    publish();
    return document(bot, file);
  }
  /** Removes a deleted bot's private exports. The database row is already gone. */
  function remove(botId: string) {
    const path = directory(botId);
    localWarnings.delete(botId);
    const info = stat(path);
    if (!info) return;
    // A symlink here would point outside the plugin's data directory: unlink the link only.
    if (info.isSymbolicLink()) unlinkSync(path); else rmSync(path, { recursive: true, force: true });
  }
  return { prepare, read, update, mirror, warnings, directory, remove, memory };
}
export type PrivateBotState = ReturnType<typeof createPrivateBotState>;
