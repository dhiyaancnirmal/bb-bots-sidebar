import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { BbPluginApi, NewThreadRequest } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse, type CreateFakePluginHostOptions } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createBotStore } from "../lib/bot-store";
import type { BotMetadata } from "../contract";

type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;
export const PERSONAL_ID = "personal";
export const avatar = { color: "#168b75", shape: "round", expression: "curious", motion: "still" } as const;
export const hash = (content: string) => createHash("sha256").update(content).digest("hex");
export function project(id = "project", hostId = "host-project", path = `/projects/${id}`): Project {
  return { id, name: `Project ${id}`, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: [{ id: `source-${id}`, projectId: id, hostId, path, type: "local_path", isDefault: true, createdAt: 1, updatedAt: 1 }] };
}
export function request(projectId = "project"): NewThreadRequest {
  return { projectId, providerId: "pi", model: "test", reasoningLevel: "high", permissionMode: "accept-edits", executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit" }, environment: projectId === PERSONAL_ID ? { type: "host", hostId: "host-home", workspace: { type: "personal" } } : { type: "project-default" }, input: [{ type: "text", text: "Review @Main", mentions: [{ start: 7, end: 12, resource: { kind: "thread", label: "Main", threadId: "main" } }] }, { type: "localFile", path: "attachments/spec.md", name: "spec.md" }] };
}

type QueueRow = { id: string; groupWithNext: boolean; senderThreadId: string | null; model: string; reasoningLevel: string; permissionMode: string; serviceTier: string };
const GROUP_ENVELOPE = ["senderThreadId", "model", "reasoningLevel", "permissionMode", "serviceTier"] as const;

export async function backend(initialProjects: Project[] = [project()], fakeOptions: Omit<CreateFakePluginHostOptions, "pluginId" | "agentSkillIds" | "sdk"> = {}) {
  const projects = [...initialProjects];
  const personal = { ...project(PERSONAL_ID), kind: "personal" as const, sources: [] };
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const timelines = new Map<string, unknown[]>();
  // Thread extension states as the provider bridge left them (bots-switchable's switch records).
  const extensionStates = new Map<string, Record<string, unknown>>();
  const turnEvents = new Map<string, unknown[]>();
  const queuedMessages = new Map<string, unknown[]>();
  const executionOptions = new Map<string, unknown>();
  const updates: { threadId: string; model?: string | undefined; reasoningLevel?: string | undefined }[] = [];
  const contexts = new Map<string, { usedTokens: number; capturedAt: number }>();
  const compactions: string[] = [];
  const installedPlugins: unknown[] = [];
  const pluginRpcHandlers = new Map<string, (input: unknown) => unknown>();
  const files = new Map<string, string>();
  const offline = new Set<string>();
  const initialConfigurations: { threadId: string; instructions: string | null; tools: string[] }[] = [];
  const forks: { threadId: string; sourceThreadId: string; environment: unknown; input: unknown }[] = [];
  const spawnInputs: { threadId: string; input: unknown[]; permissionMode?: string | undefined; providerId?: string | undefined; model?: string | undefined; reasoningLevel?: string | undefined; serviceTier?: string | undefined }[] = [];
  const key = (hostId: string | undefined, path: string) => `${hostId}:${path}`;
  const put = (hostId: string, path: string, content: string) => files.set(key(hostId, path), content);
  const get = (hostId: string, path: string) => files.get(key(hostId, path));
  let sequence = 0;
  const createdEvents: Promise<void>[] = [];
  let failSpawn = false;
  let host = createFakePluginHost({ ...fakeOptions, pluginId: "bots-sidebar", agentSkillIds: ["bots-sidebar"], sdk: {
    projects: {
      list: async (args) => args?.includePersonal ? [...projects, personal] : projects,
      get: async ({ projectId }) => { const found = [...projects, personal].find((p) => p.id === projectId); if (!found) throw new Error("Project missing"); return found; },
      create: async () => { throw new Error("Private bot state must never create backing projects"); },
      update: async () => { throw new Error("The bot must not rename projects"); },
    },
    hosts: {
      list: async () => [{ id: "host-home", name: "Execution machine", status: offline.has("host-home") ? "disconnected" : "connected" }],
      directory: async () => { throw new Error("Bot state must not depend on an execution directory"); },
    },
    files: {
      mkdir: async () => { throw new Error("Never create state directories on execution hosts"); },
      read: async ({ hostId, path }) => {
        if (hostId && offline.has(hostId)) throw new Error("Host offline");
        const content = files.get(key(hostId, path)); if (content === undefined) throw new Error(`ENOENT: ${path}`);
        return { content, contentEncoding: "utf8", sha256: hash(content), sizeBytes: Buffer.byteLength(content) };
      },
      write: async () => { throw new Error("Never write bot state to project/execution-host files"); },
    },
    plugins: {
      list: async () => ({ plugins: installedPlugins }),
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input?: unknown }) => {
        const handler = pluginRpcHandlers.get(`${pluginId}/${method}`);
        if (!handler) throw new Error(`No plugin RPC ${pluginId}/${method}`);
        return handler(input);
      },
    },
    threads: {
      list: async ({ projectId, parentThreadId, threadIds, archived = false, includeHidden = false, offset = 0, limit = 100 }) => [...threads.values()].filter((t) =>
        (!projectId || t.projectId === projectId)
        && (!parentThreadId || t.parentThreadId === parentThreadId)
        && (!threadIds || threadIds.includes(t.id))
        && Boolean(t.archivedAt) === archived
        && (includeHidden || t.visibility !== "hidden")
      ).slice(offset, offset + limit),
      conversationOutline: async ({ threadId, role }: { threadId: string; role?: string | undefined }) => ({ items: ((timelines.get(threadId) ?? []) as { id: string; role: string; text?: string }[]).filter((row) => !role || row.role === role).map((row) => ({ id: row.id, role: row.role, preview: row.text ?? "" })) }),
      update: async ({ threadId, model, reasoningLevel }: { threadId: string; model?: string | null | undefined; reasoningLevel?: string | null | undefined }) => { updates.push({ threadId, model: model ?? undefined, reasoningLevel: reasoningLevel ?? undefined }); executionOptions.set(threadId, { ...(executionOptions.get(threadId) as object ?? {}), model, reasoningLevel }); return threads.get(threadId); },
      context: async ({ threadId }: { threadId: string }) => { const usage = contexts.get(threadId); return { usage: usage ? { usedTokens: usage.usedTokens, snapshot: { capturedAt: new Date(usage.capturedAt).toISOString() } } : null }; },
      compact: async ({ threadId }: { threadId: string }) => { compactions.push(threadId); const usage = contexts.get(threadId); if (usage) contexts.set(threadId, { ...usage, usedTokens: 20_000 }); return { ok: true }; },
      timeline: async ({ threadId }: { threadId: string }) => ({ rows: timelines.get(threadId) ?? [] }),
      experimental_headState: async ({ threadId }: { threadId: string }) => ({ extensionStates: extensionStates.get(threadId) ?? {} }) as never,
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => executionOptions.get(threadId) ?? { model: "source-model", permissionMode: "accept-edits", reasoningLevel: "medium", serviceTier: "standard" },
      events: {
        list: async ({ threadId, types, afterSeq, order = "asc", limit = "100" }: { threadId: string; types?: readonly string[]; afterSeq?: string; order?: "asc" | "desc"; limit?: string }) => {
          if (Number(limit) > 100) throw new Error("Thread event limit cannot exceed 100");
          const rows = (turnEvents.get(threadId) ?? []) as { type: string; seq: number }[];
          return rows.filter((row) => (!types || types.includes(row.type)) && (afterSeq === undefined || row.seq > Number(afterSeq))).sort((a, b) => order === "desc" ? b.seq - a.seq : a.seq - b.seq).slice(0, Number(limit));
        },
      },
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => queuedMessages.get(threadId) ?? [],
        delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
          queuedMessages.set(threadId, (queuedMessages.get(threadId) as { id: string }[] ?? []).filter((row) => row.id !== queuedMessageId)); return { ok: true };
        },
        // BB 0.50.1's queue order (applyQueuedThreadMessageGroupBoundary, reorder), applied to the stored rows in
        // place: a move is checked against its neighbours and clears every group; a boundary needs the expected
        // prefix, groups only one sender with the same options, and a boundary at the head ungroups all.
        reorder: async ({ threadId, queuedMessageId, previousQueuedMessageId, nextQueuedMessageId }: { threadId: string; queuedMessageId: string; previousQueuedMessageId: string | null; nextQueuedMessageId: string | null }) => {
          const rows = queuedMessages.get(threadId) as QueueRow[] ?? [];
          const from = rows.findIndex((row) => row.id === queuedMessageId);
          if (from < 0) throw new Error("HTTP 404: Queued message not found");
          const [row] = rows.splice(from, 1);
          const at = nextQueuedMessageId === null ? rows.length : rows.findIndex((entry) => entry.id === nextQueuedMessageId);
          if (at < 0 || (rows[at - 1]?.id ?? null) !== previousQueuedMessageId) { rows.splice(from, 0, row!); throw new Error("HTTP 409: Queued message order changed"); }
          rows.splice(at, 0, row!);
          for (const entry of rows) entry.groupWithNext = false;
          return rows;
        },
        setGroupBoundary: async ({ threadId, groupBoundaryQueuedMessageId, expectedGroupedPrefixQueuedMessageIds }: { threadId: string; groupBoundaryQueuedMessageId: string; expectedGroupedPrefixQueuedMessageIds: string[] }) => {
          const rows = queuedMessages.get(threadId) as QueueRow[] ?? [];
          const end = rows.findIndex((row) => row.id === groupBoundaryQueuedMessageId);
          if (end < 0) throw new Error("HTTP 404: Queued message not found");
          if (rows.slice(0, end + 1).map((row) => row.id).join() !== expectedGroupedPrefixQueuedMessageIds.join()) throw new Error("HTTP 409: Queued message order changed");
          if (rows.slice(0, end + 1).some((row) => GROUP_ENVELOPE.some((key) => row[key] !== rows[0]![key]))) throw new Error("HTTP 409: Queued messages from different senders cannot be grouped");
          rows.forEach((row, index) => { row.groupWithNext = index < end; });
          return rows;
        },
      },
      archive: async ({ threadId }: { threadId: string }) => { const found = threads.get(threadId)!; const archived = { ...found, archivedAt: Date.now() }; threads.set(threadId, archived); return archived; },
      get: async ({ threadId }) => { const found = threads.get(threadId); if (!found) throw new Error("HTTP 404: Thread not found"); return found; },
      // A native fork: same project, provider and environment; with no input, no turn runs.
      fork: async (args) => {
        const source = threads.get(args.sourceThreadId);
        if (!source) throw new Error("HTTP 404: Thread not found");
        const value = makeThreadResponse({ id: `thread-${++sequence}`, projectId: source.projectId, providerId: source.providerId, environmentId: source.environmentId, sourceThreadId: source.id, title: source.title, createdAt: Date.now() });
        threads.set(value.id, value);
        forks.push({ threadId: value.id, sourceThreadId: source.id, environment: args.environment, input: "input" in args ? args.input : undefined });
        return value as never;
      },
      spawn: async (args) => {
        if (failSpawn) throw new Error("Spawn failed");
        const value = makeThreadResponse({
          id: `thread-${++sequence}`, projectId: args.projectId, ...(args.providerId !== undefined ? { providerId: args.providerId } : {}), title: args.title ?? "",
          originPluginId: host.bb.pluginId, parentThreadId: args.parentThreadId ?? null, createdAt: Date.now(),
          ...(args.visibility ? { visibility: args.visibility } : {}),
        });
        if (args.sendAt) queuedMessages.set(value.id, [{ id: `queued-${value.id}`, sendAt: args.sendAt }]);
        threads.set(value.id, value);
        // BB holds a thread's events until the call that created it returns, as the fake host's gate does.
        createdEvents.push(host.harness.behavior.emitThreadEvent("thread.created", { thread: value }).then(({ errors }) => { if (errors.length) throw errors[0]; }));
        if (!args.sendAt) {
          const blocks = "input" in args ? args.input! : [];
          spawnInputs.push({ threadId: value.id, input: [...blocks], permissionMode: args.permissionMode, providerId: args.providerId, model: args.model, reasoningLevel: args.reasoningLevel, serviceTier: args.serviceTier });
          await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: value, project: { id: args.projectId }, input: { blocks, text: "" }, originPluginId: host.bb.pluginId, origin: "plugin" }));
          const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: value.id }, project: { id: args.projectId, kind: args.projectId === PERSONAL_ID ? "personal" : "standard" } }));
          initialConfigurations.push({ threadId: value.id, instructions: config.instructions, tools: config.tools.map((tool) => tool.name) });
        }
        return value;
      },
    },
  } });
  // Late thread.created deliveries finish before the host closes its database.
  const settleBeforeDispose = () => {
    const dispose = host.harness.lifecycle.dispose.bind(host.harness.lifecycle);
    host.harness.lifecycle.dispose = async () => {
      const failed = (await Promise.allSettled(createdEvents.splice(0))).find((result) => result.status === "rejected");
      await dispose();
      if (failed) throw failed.reason;
    };
  };
  await plugin(host.bb);
  settleBeforeDispose();
  let store = createBotStore(host.bb);
  // Bindings a test makes stand for history from before one-conversation-per-bot: the cutover is in the
  // future unless a test sets segments_since itself (the post-cutover tests do).
  store.setState("segments_since", Number.MAX_SAFE_INTEGER);
  return {
    projects, threads, files, offline, put, get, initialConfigurations, spawnInputs, forks,
    timelines, extensionStates, turnEvents, queuedMessages, executionOptions, installedPlugins, pluginRpcHandlers, updates, contexts, compactions,
    get bb() { return host.bb; }, get harness() { return host.harness; }, get store() { return store; },
    stateDirectory(botId: string) { return join(dirname(store.databasePath), "state", botId); },
    seedLegacy(value: unknown) { const parsed = value as { id: string }; host.bb.storage.database().prepare("INSERT OR REPLACE INTO bots(id,data) VALUES (?,?)").run(parsed.id, JSON.stringify(value)); },
    setFailSpawn(value: boolean) { failSpawn = value; },
    /** One user turn as BB runs it: the dispatch hook, then the agent configuration. */
    async turn(threadId: string, projectOverride?: { id: string; name?: string; kind?: "personal" | "standard" }) {
      const thread = threads.get(threadId);
      if (!thread) throw new Error(`Add thread ${threadId} before its turn`);
      await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, project: { id: thread.projectId }, input: { blocks: [{ type: "text", text: "Go", mentions: [] }], text: "Go" } }));
      return await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
        thread: { id: thread.id, parentThreadId: thread.parentThreadId, sourceThreadId: thread.sourceThreadId },
        project: projectOverride ?? { id: thread.projectId, kind: thread.projectId === PERSONAL_ID ? "personal" : "standard" },
      }));
    },
    async reload() { await Promise.allSettled(createdEvents.splice(0)); host = await host.harness.lifecycle.reload(plugin); settleBeforeDispose(); store = createBotStore(host.bb); },
    async create(name = "Atlas", linkedProjectIds = ["project"]) {
      return await host.harness.behavior.callRpc("bot_create", { name, role: "Research", hostId: "host-home", avatar, sectionId: null, linkedProjectIds, soul: `You are ${name}.` }) as BotMetadata;
    },
  };
}
