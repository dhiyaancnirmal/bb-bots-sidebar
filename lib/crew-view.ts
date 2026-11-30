import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotStore } from "./bot-store";

const id = z.string().min(1);
export const crewStatusSchema = z.enum(["working", "waiting", "error", "idle"]);
export type CrewStatus = z.infer<typeof crewStatusSchema>;
export const crewPullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  state: z.string().nullable(),
}).strict();
export type CrewPullRequest = z.infer<typeof crewPullRequestSchema>;

export type CrewThread = {
  threadId: string;
  parentThreadId: string | null;
  title: string;
  status: CrewStatus;
  runtimeStatus: string;
  createdAt: number;
  updatedAt: number;
  elapsedMs: number;
  hostId: string | null;
  hostName: string | null;
  projectId: string;
  projectName: string | null;
  providerId: string;
  model: string | null;
  environmentId: string | null;
  pullRequest: CrewPullRequest | null;
  children: CrewThread[];
};
export const crewThreadSchema: z.ZodType<CrewThread> = z.lazy(() => z.object({
  threadId: id,
  parentThreadId: id.nullable(),
  title: z.string(),
  status: crewStatusSchema,
  runtimeStatus: z.string(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  hostId: id.nullable(),
  hostName: z.string().nullable(),
  projectId: id,
  projectName: z.string().nullable(),
  providerId: id,
  model: z.string().nullable(),
  environmentId: id.nullable(),
  pullRequest: crewPullRequestSchema.nullable(),
  children: z.array(crewThreadSchema),
}).strict()) as z.ZodType<CrewThread>;

export const crewBotSchema = z.object({
  botId: id,
  name: z.string(),
  role: z.string(),
  status: crewStatusSchema,
  primaryThreadId: id.nullable(),
  crewCount: z.number().int().nonnegative(),
  workingCount: z.number().int().nonnegative(),
  waitingCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  roots: z.array(crewThreadSchema),
}).strict();
export const crewViewOutputSchema = z.object({
  generatedAt: z.number().int().nonnegative(),
  bots: z.array(crewBotSchema),
  threadCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
}).strict();
export type CrewView = z.infer<typeof crewViewOutputSchema>;

type Sdk = BbPluginApi["sdk"];
type ListedThread = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];

function status(thread: ListedThread): CrewStatus {
  const runtime = thread.runtime.displayStatus;
  if (thread.hasPendingInteraction || runtime === "waiting-for-host") return "waiting";
  if (runtime === "error" || thread.status === "error" || thread.queuedWork === "failed") return "error";
  if (["active", "pending", "provisioning", "starting", "stopping"].includes(runtime)
    || ["active", "pending", "starting", "stopping"].includes(thread.status)
    || Object.values(thread.activity ?? {}).some((count) => count > 0)) return "working";
  return "idle";
}
const rank: Record<CrewStatus, number> = { idle: 0, working: 1, error: 2, waiting: 3 };
const title = (thread: ListedThread) => thread.title || thread.titleFallback || "Untitled conversation";

function pullRequest(value: unknown): CrewPullRequest | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const candidate = (row.pullRequest && typeof row.pullRequest === "object" ? row.pullRequest : row.number ? row : null) as Record<string, unknown> | null;
  const number = candidate?.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return null;
  if (!candidate) return null;
  const text = (key: string) => typeof candidate[key] === "string" && candidate[key] ? candidate[key] as string : null;
  return { number, title: text("title"), url: text("url"), state: text("state") };
}

async function pullRequestsByEnvironment(sdk: Sdk, environmentIds: string[]) {
  const result = new Map<string, CrewPullRequest>();
  for (let offset = 0; offset < environmentIds.length; offset += 200) {
    const keys = environmentIds.slice(offset, offset + 200);
    if (!keys.length) continue;
    try {
      const rows = await sdk.plugins.callRpc({
        pluginId: "bb--github-pr-status",
        method: "pullRequests",
        input: { keys },
        outputSchema: z.record(z.string(), z.unknown()),
      });
      for (const [environmentId, row] of Object.entries(rows)) {
        const found = pullRequest(row);
        if (found) result.set(environmentId, found);
      }
    } catch {
      // PR badges are optional enrichment; topology must remain available when
      // bb--github-pr-status is absent, offline, or running an older schema.
    }
  }
  return result;
}

/**
 * Compute the live bot/captain crew tree without mutating routing state.
 * Ownership resolution mirrors the sidebar contract: explicit bindings win,
 * detachments stop inheritance, then parent/fork ancestry within the live
 * thread set, with a read-only server fallback for ancestors outside the page.
 */
export async function computeCrewView(input: {
  sdk: Sdk;
  store: BotStore;
  resolveOwner: (threadId: string, persist?: boolean) => Promise<string | null>;
  now?: () => number;
  maxThreads?: number;
  signal?: AbortSignal;
}): Promise<CrewView> {
  const at = (input.now ?? (() => Date.now()))();
  const maxThreads = input.maxThreads ?? 500;
  const threads: ListedThread[] = [];
  for (let offset = 0; ; offset += 100) {
    input.signal?.throwIfAborted();
    const page = await input.sdk.threads.list({ archived: false, includeHidden: true, offset, limit: 100, signal: input.signal });
    threads.push(...page);
    if (page.length < 100) break;
  }
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const direct = new Map(input.store.bindings().map((binding) => [binding.threadId, binding.botId]));
  const owners = new Map<string, string>();
  async function ownerFor(thread: ListedThread) {
    const visited = new Set<string>();
    let current: ListedThread | undefined = thread;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      const explicit = direct.get(current.id);
      if (explicit) return explicit;
      if (input.store.detached(current.id)) return null;
      const parentId: string | null = current.parentThreadId ?? current.sourceThreadId;
      current = parentId ? byId.get(parentId) : undefined;
      if (!current && parentId) {
        const inherited = await input.resolveOwner(parentId, false);
        if (inherited) return inherited;
      }
    }
    return null;
  }
  for (const thread of threads) {
    const owner = await ownerFor(thread);
    if (owner) owners.set(thread.id, owner);
  }

  const [hosts, projects] = await Promise.all([
    input.sdk.hosts.list().catch(() => []),
    input.sdk.projects.list({ includePersonal: true }).catch(() => []),
  ]);
  const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const environmentIds = [...new Set(threads.filter((thread) => owners.has(thread.id) && thread.environmentId).map((thread) => thread.environmentId!))];
  const pullRequests = await pullRequestsByEnvironment(input.sdk, environmentIds);
  const models = new Map<string, string | null>();
  await Promise.all([...owners.keys()].map(async (threadId) => {
    try {
      const options = await input.sdk.threads.defaultExecutionOptions({ threadId });
      models.set(threadId, options?.model ?? null);
    } catch {
      models.set(threadId, null);
    }
  }));

  let used = 0;
  let truncated = false;
  function node(thread: ListedThread): CrewThread | null {
    if (used >= maxThreads) { truncated = true; return null; }
    used += 1;
    const hostId = thread.environmentHostId ?? null;
    return {
      threadId: thread.id,
      parentThreadId: thread.parentThreadId,
      title: title(thread),
      status: status(thread),
      runtimeStatus: thread.runtime.displayStatus,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      elapsedMs: Math.max(0, at - thread.createdAt),
      hostId,
      hostName: hostId ? hostNames.get(hostId) ?? null : null,
      projectId: thread.projectId,
      projectName: projectNames.get(thread.projectId) ?? null,
      providerId: thread.providerId,
      model: models.get(thread.id) ?? null,
      environmentId: thread.environmentId,
      pullRequest: thread.environmentId ? pullRequests.get(thread.environmentId) ?? null : null,
      children: [],
    };
  }

  const bots = [];
  for (const bot of input.store.list()) {
    const owned = threads.filter((thread) => owners.get(thread.id) === bot.id && !thread.deletedAt);
    const ownedIds = new Set(owned.map((thread) => thread.id));
    const parentFor = (thread: ListedThread) => {
      if (thread.parentThreadId && ownedIds.has(thread.parentThreadId)) return thread.parentThreadId;
      if (thread.sourceThreadId && ownedIds.has(thread.sourceThreadId)) return thread.sourceThreadId;
      return null;
    };
    const children = new Map<string | null, ListedThread[]>();
    for (const thread of owned) {
      const parent = parentFor(thread);
      const rows = children.get(parent) ?? [];
      rows.push(thread);
      children.set(parent, rows);
    }
    const manual = new Map((bot.threadOrder ?? []).map((threadId, index) => [threadId, index] as const));
    const sortThreads = (rows: ListedThread[], root = false) => [...rows].sort((a, b) => {
      if (root) {
        const manualA = manual.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const manualB = manual.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (manualA !== manualB) return manualA - manualB;
      }
      return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
    });
    const build = (thread: ListedThread, ancestry: Set<string>): CrewThread | null => {
      if (ancestry.has(thread.id)) return null;
      const current = node(thread);
      if (!current) return null;
      const nextAncestry = new Set(ancestry).add(thread.id);
      current.children = sortThreads(children.get(thread.id) ?? [])
        .map((child) => build(child, nextAncestry))
        .filter((child): child is CrewThread => child !== null);
      return current;
    };
    const roots = sortThreads(children.get(null) ?? [], true)
      .map((thread) => build(thread, new Set()))
      .filter((thread): thread is CrewThread => thread !== null);

    const counts = { working: 0, waiting: 0, error: 0, idle: 0, crew: 0 };
    const visit = (thread: CrewThread, root: boolean) => {
      counts[thread.status] += 1;
      if (!root) counts.crew += 1;
      thread.children.forEach((child) => visit(child, false));
    };
    roots.forEach((root) => visit(root, true));
    const aggregate = (Object.keys(rank) as CrewStatus[]).reduce<CrewStatus>((best, value) => {
      const present = counts[value === "working" ? "working" : value] > 0;
      return present && rank[value] > rank[best] ? value : best;
    }, "idle");
    bots.push({
      botId: bot.id,
      name: bot.name,
      role: bot.role,
      status: aggregate,
      primaryThreadId: roots[0]?.threadId ?? null,
      crewCount: counts.crew,
      workingCount: counts.working,
      waitingCount: counts.waiting,
      errorCount: counts.error,
      roots,
    });
  }
  return { generatedAt: at, bots, threadCount: used, truncated };
}
