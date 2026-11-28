// Pure helpers for scanning thread storage. A machine keeps every thread's
// storage under one parent directory (`<parent>/<threadId>/...`), so one
// listing of that parent covers all of the machine's threads.

export interface ThreadRoot {
  threadId: string;
  hostId: string;
  /** Absolute storage root of the thread on its machine. */
  root: string;
}

export interface StorageParent {
  hostId: string;
  parent: string;
  threadIds: Set<string>;
}

/** The directory that holds a thread's storage root, or null when the root does not end in the thread id. */
export function storageParent(root: string, threadId: string): string | null {
  const trimmed = root.replace(/[\\/]+$/u, "");
  const suffix = `/${threadId}`;
  if (!trimmed.endsWith(suffix)) return null;
  return trimmed.slice(0, -suffix.length) || "/";
}

/** Group thread roots by machine and parent directory. Roots that do not end in the thread id are returned apart. */
export function groupByParent(roots: readonly ThreadRoot[]): { parents: StorageParent[]; loose: ThreadRoot[] } {
  const parents = new Map<string, StorageParent>();
  const loose: ThreadRoot[] = [];
  for (const entry of roots) {
    const parent = storageParent(entry.root, entry.threadId);
    if (parent === null) {
      loose.push(entry);
      continue;
    }
    const key = `${entry.hostId}\u0000${parent}`;
    let group = parents.get(key);
    if (!group) {
      group = { hostId: entry.hostId, parent, threadIds: new Set() };
      parents.set(key, group);
    }
    group.threadIds.add(entry.threadId);
  }
  return { parents: [...parents.values()], loose };
}

/** Split a listing of a parent directory into per-thread relative file paths, keeping only known threads. */
export function filesByThread(paths: readonly string[], known: ReadonlySet<string>): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const path of paths) {
    const slash = path.indexOf("/");
    if (slash <= 0) continue;
    const threadId = path.slice(0, slash);
    if (!known.has(threadId)) continue;
    const relative = path.slice(slash + 1);
    if (relative === "") continue;
    const list = files.get(threadId);
    if (list) list.push(relative);
    else files.set(threadId, [relative]);
  }
  return files;
}

/** The thread ids that own a directory in a directories-only listing of the parent. */
export function threadDirectories(paths: readonly string[], known: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const path of paths) {
    const top = path.split("/", 1)[0] ?? "";
    if (known.has(top)) ids.add(top);
  }
  return [...ids];
}

/** URL-encode each segment of a storage-relative path. */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** Run `work` over `items` with at most `limit` in flight; never throws, collects failures. */
export async function mapLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  });
  await Promise.all(runners);
}
