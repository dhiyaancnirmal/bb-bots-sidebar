import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract, type LibraryBot, type LibraryFile, type LibraryIndex, type LibraryThread } from "./contract";
import { fileName } from "./lib/classify";
import { encodePath, filesByThread, groupByParent, mapLimit, threadDirectories, type ThreadRoot } from "./lib/scan";
import { createLibraryStore } from "./lib/store";
export { rpcContract } from "./contract";

const CHANGED = "library-changed";
const STALE_MS = 60_000;
const ROOT_TTL_MS = 24 * 3_600_000;
const MISSING_TTL_MS = 10 * 60_000;
const DETAIL_BATCH = 4000;
const PER_THREAD_LIMIT = "2000";

/** The part of the bots plugin's `bots_list` answer that Library needs. */
const botsAnswerSchema = z.object({
  bots: z.array(z.object({ id: z.string(), name: z.string(), role: z.string().optional(), avatar: z.object({ color: z.string() }).passthrough() }).passthrough()),
  threadBindings: z.array(z.object({ threadId: z.string(), botId: z.string() }).passthrough()),
  detachedThreadIds: z.array(z.string()).optional(),
}).passthrough();

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Agent notes and tool caches start with a dot; they are not something an agent produced for the user. */
const visiblePath = (path: string) => !path.split("/").some((segment) => segment.startsWith("."));

export default async function plugin(bb: BbPluginApi) {
  const store = createLibraryStore(bb);
  const settings = bb.settings.define({
    botsPluginId: {
      type: "string",
      label: "Bots plugin id",
      default: "bots-sidebar",
    },
  });

  let scanning = false;
  let scanPromise: Promise<void> | null = null;
  let pendingDetails = 0;
  let warnings: string[] = [];
  let threadInfo = new Map<string, { title: string; projectId: string | null; hostId: string; archived: boolean; updatedAt: number }>();
  let projects: { id: string; name: string }[] = [];
  let bots: LibraryBot[] = [];
  let botOf = new Map<string, string>();
  let hosts: { id: string; name: string; connected: boolean }[] = [];
  const previews = new Map<string, { baseUrl: string; expiresAt: number }>();

  async function listThreads() {
    const out: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
    for (let offset = 0; ; offset += 500) {
      const page = await bb.sdk.threads.list({ includeHidden: true, limit: 500, offset });
      out.push(...page);
      if (page.length < 500) return out;
    }
  }

  async function loadBots() {
    bots = [];
    botOf = new Map();
    const { botsPluginId } = await settings.get();
    if (!botsPluginId) return;
    try {
      const answer = await bb.sdk.plugins.callRpc({ pluginId: botsPluginId, method: "bots_list", input: null, outputSchema: botsAnswerSchema });
      bots = answer.bots.map((bot) => ({ id: bot.id, name: bot.name, role: bot.role ?? "", color: bot.avatar.color }));
      const detached = new Set(answer.detachedThreadIds ?? []);
      for (const { threadId, botId } of answer.threadBindings) if (!detached.has(threadId)) botOf.set(threadId, botId);
    } catch (error) {
      // The bots plugin is optional: without it, files group by project and thread only.
      bb.log.info(`bots plugin "${botsPluginId}" unavailable: ${message(error)}`);
    }
  }

  async function resolveRoots(threadIds: readonly string[]): Promise<ThreadRoot[]> {
    const now = Date.now();
    const stale: string[] = [];
    const roots: ThreadRoot[] = [];
    for (const threadId of threadIds) {
      const saved = store.location(threadId);
      const fresh = saved && now - saved.checkedAt < (saved.root === null ? MISSING_TTL_MS : ROOT_TTL_MS);
      if (!fresh) stale.push(threadId);
      else if (saved.root !== null) roots.push({ threadId, hostId: saved.hostId, root: saved.root });
    }
    await mapLimit(stale, 12, async (threadId) => {
      try {
        const location = await bb.sdk.threads.storageLocation({ threadId });
        store.saveLocation(threadId, location.hostId, location.storageRootPath, now);
        roots.push({ threadId, hostId: location.hostId, root: location.storageRootPath });
      } catch {
        // A thread that never attached an environment has no storage to show.
        store.saveLocation(threadId, "", null, now);
      }
    });
    return roots;
  }

  async function scanOnce() {
    const listed = await listThreads();
    hosts = (await bb.sdk.hosts.list()).map((host) => ({ id: host.id, name: host.name, connected: host.status === "connected" }));
    const hostName = (id: string) => hosts.find((host) => host.id === id)?.name ?? id;
    projects = (await bb.sdk.projects.list({ includePersonal: true })).map((project) => ({ id: project.id, name: project.name }));
    await loadBots();
    threadInfo = new Map(listed.map((thread) => [thread.id, {
      title: thread.title || thread.titleFallback || "Untitled thread",
      projectId: thread.projectId ?? null,
      hostId: thread.environmentHostId ?? "",
      archived: thread.archivedAt != null,
      updatedAt: Number(thread.updatedAt) || 0,
    }]));

    const roots = await resolveRoots(listed.map((thread) => thread.id));
    const { parents, loose } = groupByParent(roots);

    const saveThread = (threadId: string, paths: readonly string[]) => {
      store.replaceFiles(threadId, paths.filter(visiblePath).map((path) => ({ path, name: fileName(path) })));
    };
    const readPerThread = async (threadIds: readonly string[], onHost: string) => {
      await mapLimit(threadIds, 8, async (threadId) => {
        try {
          const result = await bb.sdk.threads.storageFiles({ threadId, limit: PER_THREAD_LIMIT });
          saveThread(threadId, result.files.map((file) => file.path));
        } catch (error) {
          warnings.push(`${hostName(onHost)}: could not read the files of one thread (${message(error)})`);
        }
      });
    };

    await mapLimit(parents, 3, async (group) => {
      const connected = hosts.find((host) => host.id === group.hostId)?.connected;
      if (!connected) {
        warnings.push(`${hostName(group.hostId)} is offline, so its files may be out of date.`);
        return;
      }
      try {
        const listing = await bb.sdk.files.listPaths({ hostId: group.hostId, path: group.parent, includeFiles: true, includeDirectories: false, limit: 10_000 });
        if (!listing.truncated) {
          const byThread = filesByThread(listing.paths.map((entry) => entry.path), group.threadIds);
          for (const threadId of group.threadIds) saveThread(threadId, byThread.get(threadId) ?? []);
          return;
        }
        // The machine holds more than one listing can carry: find which threads have a directory, then read each.
        const directories = await bb.sdk.files.listPaths({ hostId: group.hostId, path: group.parent, includeFiles: false, includeDirectories: true, limit: 10_000 });
        const withDirectory = threadDirectories(directories.paths.map((entry) => entry.path), group.threadIds);
        for (const threadId of group.threadIds) if (!withDirectory.includes(threadId)) saveThread(threadId, []);
        await readPerThread(withDirectory, group.hostId);
      } catch (error) {
        warnings.push(`${hostName(group.hostId)}: could not read thread storage (${message(error)})`);
      }
    });
    await readPerThread(loose.map((entry) => entry.threadId), loose[0]?.hostId ?? "");
  }

  function baseOf(threadId: string, path: string) {
    return `${bb.server.loopbackBaseUrl}/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/${encodePath(path)}`;
  }

  /** Size, date and type come from a HEAD request: the server answers it from the file's metadata without reading its bytes. */
  async function readDetails() {
    const needed = store.files()
      .filter((file) => file.statAt === null || file.statAt < (threadInfo.get(file.threadId)?.updatedAt ?? 0))
      .sort((a, b) => (threadInfo.get(b.threadId)?.updatedAt ?? 0) - (threadInfo.get(a.threadId)?.updatedAt ?? 0))
      .slice(0, DETAIL_BATCH);
    pendingDetails = needed.length;
    await mapLimit(needed, 8, async (file) => {
      try {
        const response = await fetch(baseOf(file.threadId, file.path), { method: "HEAD", signal: AbortSignal.timeout(15_000) });
        if (response.ok) {
          const length = Number(response.headers.get("content-length"));
          const modified = Date.parse(response.headers.get("last-modified") ?? "");
          store.saveStat(file.threadId, file.path, Number.isFinite(length) ? length : null, Number.isNaN(modified) ? null : modified, response.headers.get("content-type"), Date.now());
        }
      } catch {
        // Left unread; the next scan tries again.
      }
      pendingDetails = Math.max(0, pendingDetails - 1);
    });
    pendingDetails = 0;
  }

  function startScan() {
    if (scanPromise) return scanPromise;
    scanning = true;
    warnings = [];
    scanPromise = (async () => {
      try {
        await scanOnce();
        store.setMeta("scannedAt", String(Date.now()));
        bb.realtime.publish(CHANGED, { scannedAt: Date.now() });
        await readDetails();
      } catch (error) {
        warnings.push(`The scan stopped: ${message(error)}`);
        bb.log.warn(`scan failed: ${message(error)}`);
      } finally {
        scanning = false;
        scanPromise = null;
        bb.realtime.publish(CHANGED, { scannedAt: Date.now() });
      }
    })();
    return scanPromise;
  }

  function buildIndex(): LibraryIndex {
    const files: LibraryFile[] = [];
    const counts = new Map<string, number>();
    for (const row of store.files()) {
      if (!threadInfo.has(row.threadId)) continue;
      counts.set(row.threadId, (counts.get(row.threadId) ?? 0) + 1);
      files.push({ id: `${row.threadId}/${row.path}`, threadId: row.threadId, path: row.path, name: row.name, size: row.size, modifiedAt: row.modifiedAt, mimeType: row.mimeType });
    }
    const threads: LibraryThread[] = [];
    for (const [threadId, count] of counts) {
      const info = threadInfo.get(threadId);
      if (!info) continue;
      threads.push({ id: threadId, title: info.title, projectId: info.projectId, botId: botOf.get(threadId) ?? null, hostId: store.location(threadId)?.hostId || info.hostId, archived: info.archived, updatedAt: info.updatedAt, fileCount: count });
    }
    const usedProjects = new Set(threads.map((thread) => thread.projectId));
    const usedBots = new Set(threads.map((thread) => thread.botId));
    const scannedAt = Number(store.meta("scannedAt")) || null;
    return {
      files, threads,
      projects: projects.filter((project) => usedProjects.has(project.id)),
      bots: bots.filter((bot) => usedBots.has(bot.id)),
      hosts, scanning, pendingDetails, scannedAt, warnings: [...new Set(warnings)].slice(0, 12),
    };
  }

  bb.rpc.register(rpcContract, {
    // Never waits for a scan: the page polls this while `scanning` is true. File rows survive a reload in SQLite,
    // thread titles and projects are read again by the first scan.
    library_index: ({ refresh }) => {
      const scannedAt = Number(store.meta("scannedAt")) || 0;
      if (threadInfo.size === 0 || refresh || Date.now() - scannedAt > STALE_MS) void startScan();
      return buildIndex();
    },
    library_preview: async ({ threadId }) => {
      const saved = store.location(threadId);
      if (!saved?.root) return { baseUrl: null };
      const cached = previews.get(threadId);
      if (cached && cached.expiresAt - Date.now() > 60_000) return { baseUrl: cached.baseUrl };
      try {
        const ttlMs = 15 * 60_000;
        const preview = await bb.sdk.files.createPreview({ hostId: saved.hostId, rootPath: saved.root, ttlMs });
        previews.set(threadId, { baseUrl: preview.baseUrl, expiresAt: preview.expiresAtMs });
        return { baseUrl: preview.baseUrl };
      } catch {
        return { baseUrl: null };
      }
    },
    library_path: ({ threadId, path }) => {
      const saved = store.location(threadId);
      if (!saved?.root || path.split("/").includes("..")) throw new experimental_PluginRpcRefusal({ code: "not_found", message: "That file is no longer in the library." });
      return { path: `${saved.root}/${path}`, hostId: saved.hostId };
    },
  });
}
