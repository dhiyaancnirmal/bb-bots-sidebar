import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface StoredLocation { threadId: string; hostId: string; root: string | null; checkedAt: number }
export interface StoredFile {
  threadId: string; path: string; name: string;
  size: number | null; modifiedAt: number | null; mimeType: string | null; statAt: number | null;
}

/** The plugin's own SQLite index: where each thread's storage lives, the files found in it, and their details. */
export function createLibraryStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS thread_location (thread_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, root TEXT, checked_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS library_file (
       thread_id TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
       size INTEGER, modified_at INTEGER, mime TEXT, stat_at INTEGER,
       PRIMARY KEY (thread_id, path))`,
    `CREATE TABLE IF NOT EXISTS library_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ]);

  const getLocation = db.prepare("SELECT thread_id AS threadId, host_id AS hostId, root, checked_at AS checkedAt FROM thread_location WHERE thread_id = ?");
  const putLocation = db.prepare("INSERT INTO thread_location (thread_id, host_id, root, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET host_id = excluded.host_id, root = excluded.root, checked_at = excluded.checked_at");
  const allFiles = db.prepare("SELECT thread_id AS threadId, path, name, size, modified_at AS modifiedAt, mime AS mimeType, stat_at AS statAt FROM library_file");
  const filesOfThread = db.prepare("SELECT path FROM library_file WHERE thread_id = ?");
  const insertFile = db.prepare("INSERT OR IGNORE INTO library_file (thread_id, path, name) VALUES (?, ?, ?)");
  const deleteFile = db.prepare("DELETE FROM library_file WHERE thread_id = ? AND path = ?");
  const putStat = db.prepare("UPDATE library_file SET size = ?, modified_at = ?, mime = ?, stat_at = ? WHERE thread_id = ? AND path = ?");
  const getMeta = db.prepare("SELECT value FROM library_meta WHERE key = ?");
  const putMeta = db.prepare("INSERT INTO library_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

  return {
    location: (threadId: string) => getLocation.get(threadId) as StoredLocation | undefined,
    saveLocation: (threadId: string, hostId: string, root: string | null, at: number) => { putLocation.run(threadId, hostId, root, at); },
    files: () => allFiles.all() as StoredFile[],
    /** Replace one thread's file list: insert new paths, drop vanished ones, keep details of paths that stay. */
    replaceFiles(threadId: string, entries: readonly { path: string; name: string }[]) {
      const keep = new Set(entries.map((entry) => entry.path));
      db.transaction(() => {
        for (const row of filesOfThread.all(threadId) as { path: string }[]) if (!keep.has(row.path)) deleteFile.run(threadId, row.path);
        for (const entry of entries) insertFile.run(threadId, entry.path, entry.name);
      })();
    },
    saveStat(threadId: string, path: string, size: number | null, modifiedAt: number | null, mimeType: string | null, at: number) {
      putStat.run(size, modifiedAt, mimeType, at, threadId, path);
    },
    meta: (key: string) => (getMeta.get(key) as { value: string } | undefined)?.value,
    setMeta: (key: string, value: string) => { putMeta.run(key, value); },
  };
}
export type LibraryStore = ReturnType<typeof createLibraryStore>;
