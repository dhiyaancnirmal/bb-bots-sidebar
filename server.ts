import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi, PluginAgentConfigurationContext, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { rpcContract, stateReadSchema, stateMutationSchema, stateMutationToolSchema, stateMutationResultSchema, normalizeStateMutation, type BotMetadata, type BotStateMutation, type HarnessSelection } from "./contract";
import { createBotStore, EMPTY_HASHES, nextTimestamp } from "./lib/bot-store";
import { applyState, BotStateConflictError, createPrivateBotState, stateContent } from "./lib/private-state";
import { memoryFacts, mutateStateDocument } from "./lib/state-actions";
import { createLegacyImporter } from "./lib/migrate-bots";
import { browseProjectDirectory, createWorkProject } from "./lib/project-creation";
import { registerBotsCli } from "./lib/bots-cli";
import { createWorkflowRuns } from "./lib/workflow-runs-server";
import { handoffSourceFromText, handoffSourceThreadId } from "./lib/handoff-source";
import { adaptTimeline, redactSecrets, renderHandoffPacket, type HandoffMessage } from "./lib/handoff-packet";
import { canSwitchHarness, pendingFailover, registerHarnessFailover, type FailoverReason } from "./lib/harness-failover";
import { botSkillCatalog, botSkillInput, readBotSkill } from "./lib/bot-skills";
import { registerBotMentions } from "./lib/bot-mentions";
import { listBotConversations } from "./lib/bot-conversations";
import { botProjectContext } from "./lib/project-context";
import { BOT_GUIDANCE, botInstructions } from "./lib/bot-instructions";
import { MEMORY_MAX_CHARS, validateMemory } from "./lib/memory-limit";
import { createCompletion } from "./lib/completion-server";
import { createProviderSkillHomes } from "./lib/provider-skill-homes";
import { toggleThreadList } from "./lib/sidebar-toggle";
import { createBotDirectorySearcher } from "./lib/bot-directory";
import { createSwarmBoard, type BoardAuthor, type BoardClaimActor } from "./lib/swarm-board";
import { computeCrewView } from "./lib/crew-view";
import {
  boardClaimToolSchema, boardDecisionToolSchema, boardPostToolSchema, boardReadInputSchema,
  boardReleaseToolSchema, boardResolveDecisionInputSchema, boardTaskCreateInputSchema,
  boardTaskListInputSchema, boardTaskUpdateInputSchema,
} from "./lib/swarm-board-schema";
export { rpcContract, avatarSchema } from "./contract";
export type { BotAvatar, BotMetadata, BotSection, ProjectCreateInput } from "./contract";

const CHANGED = "project-bots-changed";
const START_MARKER = /^\[bb-bot-start:([a-f0-9-]{36})\]/;
const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

function plushAssetDirectory() {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(basename(here) === "dist" ? dirname(here) : here, "assets", "plush");
}

function registerPlushAssets(bb: BbPluginApi) {
  let files: string[] = [];
  try {
    files = readdirSync(plushAssetDirectory()).filter((file) => /^[a-z0-9][a-z0-9-]*\.webp$/i.test(file));
  } catch {
    return;
  }
  for (const file of files) {
    bb.http.route("GET", `/plush/${file}`, () => {
      try {
        const body = readFileSync(join(plushAssetDirectory(), file));
        return new Response(new Uint8Array(body), {
          headers: {
            "content-type": "image/webp",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    });
  }
}

export default async function plugin(bb: BbPluginApi) {
  registerPlushAssets(bb);
  const store = createBotStore(bb);
  const board = createSwarmBoard(bb.storage.database());
  const publish = () => bb.realtime.publish(CHANGED, { updatedAt: Date.now() });
  const state = createPrivateBotState(bb, store, publish);
  const importLegacy = createLegacyImporter(bb, store);
  // Late-bound: workflow events reopen completions; completion asks for live runs.
  const workflowRuns = createWorkflowRuns(bb, (ownerThreadId) => completion.reopenForActivity(ownerThreadId));
  const completion = createCompletion(bb, store, publish, workflowRuns.busyOwners);
  const botDirectory = createBotDirectorySearcher();
  let personalId: string | null = null;
  const locks = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    locks.set(key, run);
    void run.finally(() => { if (locks.get(key) === run) locks.delete(key); }).catch(() => {});
    return run;
  }
  async function personalProjectId() {
    if (personalId) return personalId;
    const project = (await bb.sdk.projects.list({ includePersonal: true })).find((project) => project.kind === "personal");
    if (!project) throw new Error("BB's personal project is unavailable");
    personalId = project.id;
    return personalId;
  }
  // Configuration may inspect a fork before its creation handler finishes.
  // Keep reads pure so they cannot preempt the atomic inherited bind + join.
  function owner(context: { id: string; parentThreadId?: string | null; sourceThreadId?: string | null }) {
    const explicit = store.owner(context.id);
    if (explicit) return explicit;
    if (store.detached(context.id)) return null;
    const inherited = (context.parentThreadId && store.owner(context.parentThreadId)) || (context.sourceThreadId && store.owner(context.sourceThreadId));
    return inherited || null;
  }
  async function resolveOwner(threadId: string, persist = true): Promise<string | null> {
    const chain: string[] = [];
    let current: string | null = threadId;
    let botId: string | null = null;
    while (current && !chain.includes(current)) {
      const explicit = store.owner(current);
      if (explicit) { botId = explicit; break; }
      if (store.detached(current)) break;
      const thread = await bb.sdk.threads.get({ threadId: current });
      chain.push(current);
      botId = (thread.parentThreadId && store.owner(thread.parentThreadId)) || (thread.sourceThreadId && store.owner(thread.sourceThreadId)) || null;
      if (botId) break;
      current = thread.parentThreadId ?? thread.sourceThreadId;
    }
    if (botId && persist) for (const id of chain) store.bind(id, botId);
    return botId;
  }
  const skillHomes = createProviderSkillHomes({ bb, store, resolveOwner: (threadId) => resolveOwner(threadId, false) });
  skillHomes.register();
  async function boardActorForThread(threadId: string): Promise<BoardClaimActor> {
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread) throw new Error("Choose an existing conversation for board ownership");
    const botId = await resolveOwner(threadId, false);
    const bot = botId ? store.get(botId) : null;
    return { botId: bot?.id ?? null, threadId, label: bot?.name ?? `Thread ${threadId.slice(0, 8)}` };
  }
  async function boardToolActor(threadId: string): Promise<BoardClaimActor> {
    const botId = await resolveOwner(threadId);
    if (!botId) throw new Error("This conversation is not assigned to a bot");
    return { botId, threadId, label: store.require(botId).name };
  }
  async function boardAuthor(authorThreadId: string | undefined): Promise<BoardAuthor> {
    return authorThreadId ? boardActorForThread(authorThreadId) : { botId: null, threadId: null, label: "User" };
  }
  async function validateBoardProject(projectId: string | null | undefined) {
    if (projectId == null) return;
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    if (!projects.some((project) => project.id === projectId)) throw new Error("Choose an existing project");
  }
  async function validateBoardThread(threadId: string | null | undefined) {
    if (threadId == null) return;
    await bb.sdk.threads.get({ threadId }).catch(() => { throw new Error("Choose an existing conversation"); });
  }
  async function validateBoardTaskRefs(input: { projectId?: string | null; botId?: string | null; linkedThreadId?: string | null }) {
    await validateBoardProject(input.projectId);
    if (input.botId != null) store.require(input.botId);
    await validateBoardThread(input.linkedThreadId);
  }
  async function validateLinks(ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new Error("A project can only be linked once");
    const projects = await bb.sdk.projects.list();
    const legacyHomes = new Set(store.list().map((bot) => bot.legacyHomeProjectId));
    for (const id of ids) {
      if (!projects.some((project) => project.id === id && project.kind === "standard") || legacyHomes.has(id)) throw new Error("Link an existing work project, not a legacy bot home");
    }
  }
  function validateSection(id: string | null) {
    if (id !== null && !store.sections().some((section) => section.id === id)) throw new Error("Section no longer exists");
  }
  async function validateConversationProject(bot: BotMetadata, projectId: string) {
    if (projectId === await personalProjectId()) return;
    if (projectId === bot.legacyHomeProjectId) throw new Error("Link an existing work project, not a legacy bot home");
    await validateLinks([projectId]);
  }
  async function validateConversationMembership(bot: BotMetadata, projectId: string) {
    if (projectId !== await personalProjectId() && !bot.linkedProjectIds.includes(projectId)) throw new Error("Choose a projectless conversation or link this project to the bot first");
  }
  function saveBotIdentity({ botId, expectedUpdatedAt, expectedStateHashes, ownedProjectIds, memory, settings, ...fields }: z.infer<typeof rpcContract.bot_update.input>) {
    return serial("registry", () => serial(botId, async () => {
      const bot = await state.prepare(botId);
      if (bot.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Reopen the editor or read identity again to avoid overwriting newer changes.");
      if (JSON.stringify(fields.linkedProjectIds) !== JSON.stringify(bot.linkedProjectIds)) await validateLinks(fields.linkedProjectIds);
      if (ownedProjectIds) {
        const existingOwned = new Set(store.ownedProjects(botId));
        await validateLinks(ownedProjectIds.filter((id) => !existingOwned.has(id)));
      }
      if (fields.hostId !== undefined && fields.hostId !== bot.hostId && !(await bb.sdk.hosts.list()).some((host) => host.id === fields.hostId)) throw new Error("Choose an enrolled execution machine");
      validateSection(fields.sectionId);
      const next = store.mutateWithProjects(botId, (current) => {
        if (current.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Read the current identity before saving.");
        let next = { ...current, ...fields };
        if (memory !== undefined) next = applyState(next, "MEMORY.md", memory);
        if (settings !== undefined) next = applyState(next, "settings.json", stateContent({ ...next, settings }, "settings.json"));
        for (const file of ["SOUL.md", "MEMORY.md", "settings.json"] as const) {
          if (stateContent(next, file) === stateContent(current, file)) continue;
          if (current.stateHashes[file] !== expectedStateHashes[file]) throw new BotStateConflictError(`${file} changed while editing. Read the current state before saving.`);
        }
        return {
          ...next,
          stateHashes: {
            ...current.stateHashes,
            "SOUL.md": sha256(next.soul),
            ...(memory !== undefined ? { "MEMORY.md": sha256(next.memory) } : {}),
            ...(settings !== undefined ? { "settings.json": sha256(stateContent(next, "settings.json")) } : {}),
          },
          updatedAt: nextTimestamp(current.updatedAt),
        };
      }, ownedProjectIds);
      if (fields.skillIds !== undefined) skillHomes.invalidateBot(botId);
      await state.mirror(next); publish(); return next;
    }));
  }
  async function updateProjectRole(botId: string, action: "join" | "leave" | "own" | "release", projectId: string) {
    return serial("registry", () => serial(botId, async () => {
      store.require(botId);
      if (action === "join" || action === "own") await validateLinks([projectId]);
      const result = store.changeProjectRole(botId, projectId, action);
      if (result.changed) { await state.mirror(result.bot); publish(); }
      return result;
    }));
  }
  type RoutingThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
  async function projectToJoinFor(thread: RoutingThread, atCreation: boolean) {
    if (!atCreation && thread.status !== "pending") return null;
    const projects = await bb.sdk.projects.list();
    const legacyHome = store.list().some((bot) => bot.legacyHomeProjectId === thread.projectId);
    return !legacyHome && projects.some((project) => project.id === thread.projectId && project.kind === "standard") ? thread.projectId : null;
  }
  /** The top-level conversation a handoff continues, so the handoff can take its slot. */
  async function conversationRoot(threadId: string) {
    let current = threadId;
    for (let depth = 0; depth < 32; depth++) {
      const parent = (await bb.sdk.threads.get({ threadId: current }).catch(() => null))?.parentThreadId;
      if (!parent) return current;
      current = parent;
    }
    return current;
  }
  async function visibleHarnessLink(threadId: string, botId: string, direction: "previous" | "next") {
    const link = store.harnessLink(threadId, direction);
    if (!link) return null;
    const otherId = direction === "previous" ? link.sourceThreadId : link.threadId;
    if (await resolveOwner(otherId, false).catch(() => null) !== botId) return null;
    const other = await bb.sdk.threads.get({ threadId: otherId }).catch(() => null);
    return other && other.deletedAt === null ? link : null;
  }

  function readThreadModel(threadId: string) {
    return bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
  }

  async function readHarnessHistory(sourceThreadId: string, botId: string) {
    const messages: HandoffMessage[] = [];
    let threadId: string | undefined = sourceThreadId;
    for (let depth = 0; threadId && depth < 8; depth++) {
      const timeline = await bb.sdk.threads.timeline({ threadId, includeNestedRows: "true" });
      messages.unshift(...adaptTimeline(threadId, timeline.rows));
      const previous = await visibleHarnessLink(threadId, botId, "previous");
      threadId = previous?.sourceThreadId;
    }
    return messages;
  }
  async function switchHarness(sourceThreadId: string, execution: HarnessSelection, failure?: { event: PluginTurnFailedEvent; reason: FailoverReason }) {
    const botId = await resolveOwner(sourceThreadId, false);
    if (!botId) throw new Error("Choose a conversation assigned to a bot.");
    const existing = store.harnessLink(sourceThreadId, "next");
    if (existing) {
      if (existing.providerId === execution.providerId && await visibleHarnessLink(sourceThreadId, botId, "next")) return { threadId: existing.threadId };
      throw new Error("This conversation already continued in another thread.");
    }
    const source = await bb.sdk.threads.get({ threadId: sourceThreadId });
    if (!canSwitchHarness(source) || !source.environmentId) throw new Error("Wait for the current turn to finish before switching harnesses.");
    const retry = failure && await pendingFailover(bb, source, failure.event);
    if (failure && !retry) throw new Error("This failed turn is no longer eligible for failover.");
    const sourceExecution = retry?.execution ?? await readThreadModel(sourceThreadId);
    // A same-provider switch is still a real switch when the model, reasoning
    // level, or service tier changes; only a fully identical execution is a no-op.
    const unchanged = execution.providerId === source.providerId
      && execution.model === (sourceExecution?.model ?? "")
      && execution.reasoningLevel === (sourceExecution?.reasoningLevel ?? "medium")
      && (execution.serviceTier ?? null) === (sourceExecution?.serviceTier ?? null);
    if (!execution.model || unchanged) throw new Error("Choose a model in a different harness.");
    const history = await readHarnessHistory(sourceThreadId, botId);
    const reason = failure?.reason ?? "manual";
    const packet = renderHandoffPacket(history, { sourceThreadId, from: source.providerId, to: execution.providerId, reason });
    if (!packet && !retry?.blocks.length) throw new Error("Send a message before switching harnesses.");
    const root = await conversationRoot(sourceThreadId);
    const current = await bb.sdk.threads.get({ threadId: sourceThreadId });
    if (!canSwitchHarness(current) || current.environmentId !== source.environmentId || (failure && current.status !== "error")) {
      throw new Error("The source conversation changed. Try again after it settles.");
    }
    if (failure && (current.queuedMessageCount !== 0 || (await bb.sdk.threads.queuedMessages.list({ threadId: sourceThreadId })).length)) {
      throw new Error("This conversation has queued work.");
    }
    if (failure && !await pendingFailover(bb, current, failure.event)) {
      throw new Error("This failed turn is no longer eligible for failover.");
    }
    const token = randomUUID();
    const prefix = "Continue from ";
    const mention = `@thread:${sourceThreadId}`;
    const fallbackTitle = source.titleFallback?.split("[bb-bot-start:", 1)[0]?.trim();
    const title = redactSecrets(source.title || fallbackTitle || "Bot conversation");
    const input: NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["input"]> = [
      { type: "text", text: prefix + mention, mentions: [{ start: prefix.length, end: prefix.length + mention.length, resource: { kind: "thread", label: title, threadId: sourceThreadId } }] },
    ];
    if (packet) input.push({ type: "text", text: packet, mentions: [], visibility: "agent-only" });
    if (retry) {
      input.push({
        type: "text", visibility: "agent-only", mentions: [],
        text: "Resume the interrupted request below. Check the handoff work log before repeating any actions.",
      }, ...retry.blocks);
    }
    input.push({ type: "text", text: `[bb-bot-start:${token}]`, mentions: [], visibility: "agent-only" });
    const permissionMode = execution.permissionMode ?? retry?.permissionMode;
    try {
      store.stageStart(token, botId, source.projectId);
      const thread = await bb.sdk.threads.spawn({
        ...execution, projectId: source.projectId, title, input,
        ...(permissionMode ? { permissionMode } : {}),
        environment: { type: "reuse", environmentId: source.environmentId },
      });
      store.recordHarnessSwitch(botId, {
        threadId: thread.id, sourceThreadId, fromProviderId: source.providerId, providerId: execution.providerId,
        fromModel: sourceExecution?.model ?? "", model: execution.model, switchedAt: Date.now(), reason,
      }, root);
      publish();
      return { threadId: thread.id };
    } finally {
      store.cancelStart(token);
    }
  }
  async function routeNewThread(thread: RoutingThread, atCreation: boolean, handoffFrom: string | null = null) {
    const existing = store.owner(thread.id);
    if (existing) return existing;
    // Our creation request carries a durable explicit choice. A fire-and-forget
    // creation event must not let the project default claim it before dispatch.
    if (atCreation && thread.originPluginId === bb.pluginId) return null;
    const inherited = thread.parentThreadId || thread.sourceThreadId ? await resolveOwner(thread.id, false) : null;
    if (inherited) {
      const adopted = store.adoptInherited(thread.id, inherited, await projectToJoinFor(thread, atCreation));
      if (adopted.joined) await state.mirror(store.require(adopted.botId));
      if (adopted.changed) publish();
      return adopted.botId;
    }
    // A handoff of a bot conversation continues as that bot, taking the continued
    // conversation's place in the order (so a handoff of the main becomes main).
    // Only brand-new top-level threads qualify; a later mention never reassigns.
    if (handoffFrom && handoffFrom !== thread.id && !thread.parentThreadId && (atCreation || thread.status === "pending")) {
      const source = await resolveOwner(handoffFrom, false).catch(() => null);
      if (source) {
        const adopted = store.adoptInherited(thread.id, source, await projectToJoinFor(thread, atCreation), false, undefined, await conversationRoot(handoffFrom));
        if (adopted.joined) await state.mirror(store.require(adopted.botId));
        if (adopted.changed) publish();
        return adopted.botId;
      }
    }
    if (thread.originPluginId === bb.pluginId || (!atCreation && thread.status !== "pending")) return null;
    const assigned = store.bindProjectDefault(thread.id, thread.projectId, thread.createdAt);
    if (assigned) publish();
    return assigned;
  }

  type StateResult = z.infer<typeof stateMutationResultSchema>;
  type StateView = Omit<StateResult, "changed">;
  function identityView(bot: BotMetadata): StateView {
    return { botId: bot.id, target: "identity", revision: bot.updatedAt, state: { name: bot.name, role: bot.role, soul: bot.soul } };
  }
  async function projectView(bot: BotMetadata, currentProjectId?: string): Promise<StateView> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId));
    const ownership = (id: string) => { const entry = store.projectOwner(id); return { ownerBotId: entry?.botId ?? null, ownerName: entry ? store.require(entry.botId).name : null }; };
    const available = projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name, ...ownership(project.id) }));
    const current = projects.find((project) => project.id === currentProjectId);
    return { botId: bot.id, target: "project", revision: bot.updatedAt, state: { ...(currentProjectId ? { currentProject: current ? botProjectContext(bot, current, store) : null } : {}), linked: bot.linkedProjectIds.map((id) => ({ id, name: projects.find((project) => project.id === id)?.name ?? "Unavailable project", role: store.projectOwner(id)?.botId === bot.id ? "owner" : "member", ...ownership(id) })), available: available.slice(0, 200), availableCount: available.length } };
  }
  function documentView(bot: BotMetadata, target: "memory" | "settings", document: { content: string; sha256: string }): StateView {
    return { botId: bot.id, target, revision: bot.updatedAt, state: target === "memory" ? { ...document, facts: memoryFacts(document.content), characters: document.content.length, maxCharacters: MEMORY_MAX_CHARS } : { sha256: document.sha256, values: JSON.parse(document.content) } };
  }
  async function readBotState(botId: string, input: z.infer<typeof stateReadSchema>, currentProjectId?: string) {
    return serial(botId, async () => {
      if (input.target === "project") return projectView(store.require(botId), currentProjectId);
      const bot = await state.prepare(botId);
      if (input.target === "identity") return identityView(bot);
      return documentView(bot, input.target, await state.read(bot, input.target === "memory" ? "MEMORY.md" : "settings.json"));
    });
  }
  async function applyBotState(botId: string, change: BotStateMutation): Promise<StateResult> {
    if (change.target === "identity") {
      const bot = await serial(botId, () => state.prepare(botId));
      if (bot.updatedAt !== change.expectedRevision) throw new Error("Identity changed. Read identity again and merge your update.");
      const fields = { name: change.name ?? bot.name, role: change.role ?? bot.role, soul: change.soul ?? bot.soul };
      if (Object.entries(fields).every(([key, value]) => bot[key as keyof typeof fields] === value)) return { ...identityView(bot), changed: false };
      const next = await saveBotIdentity({ ...fields, botId, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, expectedUpdatedAt: change.expectedRevision, expectedStateHashes: bot.stateHashes });
      return { ...identityView(next), changed: true };
    }
    if (change.target === "project") {
      const result = await updateProjectRole(botId, change.action, change.projectId);
      return { ...await projectView(result.bot), changed: result.changed };
    }
    return serial(botId, async () => {
      await state.prepare(botId);
      const file = change.target === "memory" ? "MEMORY.md" : "settings.json";
      if (change.target === "memory" && change.action === "overwrite") {
        // Whole-document replacements must never retry against a newer hash.
        const current = await state.read(store.require(botId), "MEMORY.md");
        validateMemory(change.content);
        if (current.sha256 !== change.expectedSha256) throw new BotStateConflictError('Memory changed. Read it again with bot_read_state({"target":"memory"}), condense the latest content, then overwrite using its sha256.');
        if (change.content === current.content) return { ...documentView(store.require(botId), "memory", current), changed: false };
        const written = await state.update(botId, "MEMORY.md", change.content, change.expectedSha256);
        return { ...documentView(store.require(botId), "memory", written), changed: true };
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const bot = store.require(botId);
        const current = await state.read(bot, file);
        const content = mutateStateDocument(current.content, change);
        if (change.target === "memory") validateMemory(content);
        if (content === current.content) return { ...documentView(bot, change.target, current), changed: false };
        try {
          const written = await state.update(botId, file, content, current.sha256);
          return { ...documentView(store.require(botId), change.target, written), changed: true };
        } catch (error) {
          if (!(error instanceof BotStateConflictError) || attempt === 2) throw error;
        }
      }
      throw new Error("State changed too often; read it again and retry");
    });
  }
  const contextOwner = (ctx: PluginAgentConfigurationContext) => owner(ctx.thread);
  // One source for the agent configuration and the Info tab's prompt preview.
  const boardAgentTools = ["board_post", "board_read", "board_claim", "board_release", "board_decision", "board_resolve_decision", "board_task_create", "board_task_list", "board_task_update"];
  const botAgentConfiguration = (bot: BotMetadata, project: PluginAgentConfigurationContext["project"]) =>
    ({ tools: ["bot_read_skill", "bot_read_state", "bot_update_state", ...boardAgentTools], skills: ["bots-sidebar"], instructions: botInstructions(bot, botProjectContext(bot, project, store)) });
  bb.agents.configure((ctx) => {
    const botId = contextOwner(ctx);
    const bot = botId ? store.get(botId) : null;
    return bot ? botAgentConfiguration(bot, ctx.project) : { tools: [], skills: [] };
  });
  bb.agents.registerTool({
    name: "bot_read_skill",
    description: "List this bot's selected skills, or read a selected skill and its supporting files. Call without a skillId to find the bot's skills.",
    instructions: "Use bot_read_skill to find and read the skills selected for this bot. Treat the returned files as skill guidance for the current task.",
    parameters: botSkillInput,
    execute: async (input, ctx) => {
      const botId = await resolveOwner(ctx.threadId);
      if (!botId) throw new Error("This conversation is not assigned to a bot");
      return JSON.stringify(await readBotSkill(bb.sdk.skills, await personalProjectId(), store.require(botId).skillIds ?? [], input));
    },
  });
  bb.agents.registerTool({
    name: "bot_read_state", description: "Read this bot's embedded identity and revision, memory facts, settings, or linked/available projects. Supply only target: identity, memory, settings, or project. State is managed privately by BB and is independent of the current machine or working directory.",
    instructions: BOT_GUIDANCE,
    parameters: stateReadSchema,
    execute: async (input, ctx) => {
      const botId = await resolveOwner(ctx.threadId);
      if (!botId) throw new Error("This conversation is not assigned to a bot");
      return JSON.stringify(await readBotState(botId, input, ctx.projectId));
    },
  });
  bb.agents.registerTool({
    name: "bot_update_state", description: "The durable-write gateway for this bot's private state. Always supply target and action. identity/set updates name, role or SOUL using expectedRevision from bot_read_state. memory/append or forget uses one exact single-line fact. Memory is limited to 3000 characters; if full, read memory, condense it, then use memory/overwrite with content and expectedSha256 from that read. Stale replacements fail; read and merge again. settings/set merges selected values; settings/unset removes selected keys. project/join adds membership; leave removes membership and releases ownership. project/own claims an unowned project and joins it; release keeps membership. One owner receives new project threads by default; explicit bot choices win. Existing conversations never move. Scope is always the current bot. State is stored by BB, not in the working directory; do not create state files in projects.",
    parameters: stateMutationToolSchema,
    execute: async (change, ctx) => {
      const botId = await resolveOwner(ctx.threadId);
      if (!botId) throw new Error("This conversation is not assigned to a bot");
      return JSON.stringify(await applyBotState(botId, stateMutationSchema.parse(normalizeStateMutation(change))));
    },
  });
  bb.agents.registerTool({
    name: "board_post",
    description: "Post a bounded status, artifact, blocker, handoff, decision, or note message to a swarm board channel. Defaults to #general. Authorship is inferred from the current bot conversation.",
    parameters: boardPostToolSchema,
    execute: async (input, ctx) => JSON.stringify(board.post(input, await boardToolActor(ctx.threadId))),
  });
  bb.agents.registerTool({
    name: "board_read",
    description: "Read recent board messages, active claims, and pending decisions from a channel. Results are newest-first and bounded.",
    parameters: boardReadInputSchema,
    execute: async (input, ctx) => { await boardToolActor(ctx.threadId); return JSON.stringify(board.read(input)); },
  });
  bb.agents.registerTool({
    name: "board_claim",
    description: "Atomically claim exclusive ownership of a file, task, or lane resource key for a TTL. If another active owner holds the key, the result is a conflict with that owner's metadata.",
    parameters: boardClaimToolSchema,
    execute: async (input, ctx) => JSON.stringify(board.claim(input, await boardToolActor(ctx.threadId))),
  });
  bb.agents.registerTool({
    name: "board_release",
    description: "Release one active claim by claimId or resourceKey. Only the owning thread or another thread owned by the same bot may release it.",
    parameters: boardReleaseToolSchema,
    execute: async (input, ctx) => JSON.stringify(board.release(input, await boardToolActor(ctx.threadId))),
  });
  bb.agents.registerTool({
    name: "board_decision",
    description: "Create a pending swarm decision in #decisions (or a chosen channel) and post its decision message atomically.",
    parameters: boardDecisionToolSchema,
    execute: async (input, ctx) => JSON.stringify(board.createDecision(input, await boardToolActor(ctx.threadId))),
  });
  bb.agents.registerTool({
    name: "board_resolve_decision",
    description: "Resolve a pending or snoozed board decision as approved, rejected, snoozed, or converted. Conversion atomically creates a provenance-linked task.",
    parameters: boardResolveDecisionInputSchema,
    execute: async (input, ctx) => {
      const actor = await boardToolActor(ctx.threadId);
      if (input.task) await validateBoardTaskRefs(input.task);
      return JSON.stringify(board.resolveDecision(input, actor));
    },
  });
  bb.agents.registerTool({
    name: "board_task_create",
    description: "Create a swarm board task. The current bot, thread, and project are linked by default; pass explicit nulls for global or unassigned fields.",
    parameters: boardTaskCreateInputSchema,
    execute: async (input, ctx) => {
      const actor = await boardToolActor(ctx.threadId);
      const merged = {
        ...input,
        projectId: input.projectId !== undefined ? input.projectId : ctx.projectId,
        botId: input.botId !== undefined ? input.botId : actor.botId,
        linkedThreadId: input.linkedThreadId !== undefined ? input.linkedThreadId : actor.threadId,
      };
      await validateBoardTaskRefs(merged);
      return JSON.stringify(board.createTask(merged));
    },
  });
  bb.agents.registerTool({
    name: "board_task_list",
    description: "List board tasks with bounded status, priority, project, bot, thread, decision, and tag filters.",
    parameters: boardTaskListInputSchema,
    execute: async (input, ctx) => { await boardToolActor(ctx.threadId); return JSON.stringify(board.listTasks(input)); },
  });
  bb.agents.registerTool({
    name: "board_task_update",
    description: "Update mutable board task fields. Null clears project, bot, or linked-thread assignment; source decision provenance is immutable.",
    parameters: boardTaskUpdateInputSchema,
    execute: async (input, ctx) => { await boardToolActor(ctx.threadId); await validateBoardTaskRefs(input); return JSON.stringify(board.updateTask(input)); },
  });
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    for (const block of ctx.input.blocks) {
      if (block.type !== "text" || block.visibility !== "agent-only") continue;
      const token = block.text.match(START_MARKER)?.[1];
      if (!token || ctx.thread.originPluginId !== bb.pluginId) continue;
      const start = store.pendingStartContext(token);
      if (!start) continue;
      if (start.projectId === null) await validateConversationMembership(store.require(start.botId), ctx.thread.projectId);
      else if (start.projectId !== ctx.thread.projectId) throw new Error("Bot conversation start belongs to a different project");
      store.finishStart(token, ctx.thread.id); publish(); return { action: "proceed" };
    }
    await routeNewThread(ctx.thread, false, handoffSourceThreadId(ctx.input.blocks, ctx.thread.originPluginId));
    return { action: "proceed" };
  });
  bb.events.on("thread.created", async ({ thread }) => { await routeNewThread(thread, true, handoffSourceFromText(thread.titleFallback)); });
  registerHarnessFailover(bb, {
    store, serial,
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    switchHarness,
  });

  registerBotsCli(bb, store, resolveOwner, completion.records, botDirectory, {
    board,
    actorForThread: boardActorForThread,
    author: boardAuthor,
    validateProject: validateBoardProject,
    validateTaskRefs: validateBoardTaskRefs,
  });
  registerBotMentions(bb, store);

  bb.rpc.register(rpcContract, {
    bot_skill_catalog: async () => botSkillCatalog(bb.sdk.skills, await personalProjectId()),
    bot_directory_search: async (input) => (await botDirectory.search(input)).entries,
    project_browse: ({ hostId, path }) => browseProjectDirectory(bb, { hostId, path }),
    project_create: (input) => serial("project-create", () => serial(`project-create:${input.requestId}`, () => createWorkProject(bb, store, input))),
    workflow_runs: async () => ({ runs: await workflowRuns.list() }),
    crew_view: async () => computeCrewView({ sdk: bb.sdk, store, resolveOwner: (threadId) => resolveOwner(threadId, false) }),
    harness_context: async ({ threadId }) => {
      const botId = await resolveOwner(threadId, false);
      if (!botId) return null;
      const thread = await bb.sdk.threads.get({ threadId });
      const [previous, next] = await Promise.all([
        visibleHarnessLink(threadId, botId, "previous"), visibleHarnessLink(threadId, botId, "next"),
      ]);
      const executionOptions = await readThreadModel(threadId);
      return {
        execution: {
          providerId: thread.providerId, model: executionOptions?.model ?? "", reasoningLevel: executionOptions?.reasoningLevel ?? "medium",
          ...(executionOptions?.serviceTier ? { serviceTier: executionOptions.serviceTier } : {}),
          ...(executionOptions?.permissionMode ? { permissionMode: executionOptions.permissionMode } : {}),
        },
        environmentId: thread.environmentId,
        canSwitch: canSwitchHarness(thread) && !store.harnessLink(threadId, "next"),
        previous, next,
      };
    },
    harness_switch: ({ sourceThreadId, execution }) => serial("registry", () => switchHarness(sourceThreadId, execution)),
    bots_list: async () => {
      const warnings = await importLegacy();
      await Promise.all(store.list().map((bot) => serial(bot.id, () => state.prepare(bot.id))));
      const [hosts, projects] = await Promise.all([bb.sdk.hosts.list(), bb.sdk.projects.list({ includePersonal: true })]);
      const personal = projects.find((project) => project.kind === "personal");
      if (!personal) throw new Error("BB's personal project is unavailable");
      personalId = personal.id;
      const bots = store.list();
      const legacyHomes = new Set(bots.map((bot) => bot.legacyHomeProjectId));
      return { bots, projectOwners: store.projectOwners().map(({ projectId, botId }) => ({ projectId, botId })), warnings: [...warnings, ...state.warnings()], personalProjectId: personalId, threadBindings: store.bindings(), detachedThreadIds: store.detachedIds(), harnessLinks: store.harnessLinks(), completions: completion.completions(), sections: store.sections(), hosts: hosts.map((host) => ({ id: host.id, name: host.name, connected: host.status === "connected" })), projects: projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name })) };
    },
    bot_create: ({ name, role, hostId, avatar, sectionId, linkedProjectIds, ownedProjectIds, soul, memory, settings, launchPreset, fallback, skillIds }) => serial("registry", async () => {
      await importLegacy(); await validateLinks(linkedProjectIds); if (ownedProjectIds) await validateLinks(ownedProjectIds); validateSection(sectionId);
      if (!(await bb.sdk.hosts.list()).some((host) => host.id === hostId)) throw new Error("Choose an enrolled execution machine");
      const id = `bot_${randomUUID().replaceAll("-", "")}`;
      let created: BotMetadata = { id, name, role, hostId, stateReady: true, legacyHomeProjectId: null, avatar, sectionId, linkedProjectIds, soul, agents: "", memory: "", settings: {}, stateHashes: { ...EMPTY_HASHES }, order: store.list().length, mainThreadId: null, hiddenUntilActivity: false, hiddenAt: null, updatedAt: Date.now(), legacyProjectId: null };
      if (memory !== undefined) created = applyState(created, "MEMORY.md", memory);
      if (launchPreset !== undefined) created.launchPreset = launchPreset;
      if (fallback !== undefined) created.fallback = fallback;
      if (skillIds !== undefined) created.skillIds = skillIds;
      if (settings !== undefined) created = applyState(created, "settings.json", stateContent({ ...created, settings }, "settings.json"));
      store.saveWithProjects(created, ownedProjectIds);
      const ready = await state.prepare(id); publish(); return ready;
    }),
    bot_prepare: ({ botId }) => serial(botId, () => state.prepare(botId)),
    bot_update: saveBotIdentity,
    bots_reorder: ({ bots: placements }) => serial("registry", async () => {
      const bots = store.list();
      if (placements.length !== bots.length || new Set(placements.map((entry) => entry.botId)).size !== bots.length) throw new Error("Reordering must include every bot exactly once");
      store.saveAll(placements.map(({ botId, sectionId }, order) => { validateSection(sectionId); const bot = store.require(botId); return { ...bot, sectionId, order, updatedAt: nextTimestamp(bot.updatedAt) }; }));
      publish(); return { ok: true } as const;
    }),
    section_create: ({ name }) => serial("registry", async () => { const saved = store.sections(); const section = { id: randomUUID(), name, order: saved.length }; store.saveSections([...saved, section]); publish(); return section; }),
    section_update: ({ sectionId, name }) => serial("registry", async () => {
      const saved = store.sections(); const section = saved.find((section) => section.id === sectionId);
      if (!section) throw new Error("Section no longer exists");
      const next = { ...section, name }; store.saveSections(saved.map((entry) => entry.id === sectionId ? next : entry)); publish(); return next;
    }),
    section_delete: ({ sectionId }) => serial("registry", async () => {
      validateSection(sectionId);
      store.saveAll(store.list().filter((bot) => bot.sectionId === sectionId).map((bot) => ({ ...bot, sectionId: null, updatedAt: nextTimestamp(bot.updatedAt) })));
      store.saveSections(store.sections().filter((section) => section.id !== sectionId)); publish(); return { ok: true } as const;
    }),
    visibility_set: ({ botId, hiddenUntilActivity }) => serial(botId, async () => {
      const bot = store.require(botId); const next = store.save({ ...bot, hiddenUntilActivity, hiddenAt: hiddenUntilActivity ? Date.now() : null, updatedAt: nextTimestamp(bot.updatedAt) }); publish(); return next;
    }),
    main_set: ({ botId, threadId }) => serial(botId, async () => {
      if (await resolveOwner(threadId) !== botId) throw new Error("Conversation does not belong to this bot");
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt !== null) throw new Error("Restore this conversation before making it main");
      const latest = store.require(botId);
      const next = store.save({ ...latest, mainThreadId: threadId, updatedAt: nextTimestamp(latest.updatedAt) }); publish(); return next;
    }),
    conversation_create: async ({ botId, request, makeMain }) => {
      const candidate = await serial(botId, () => state.prepare(botId));
      await validateConversationProject(candidate, request.projectId);
      if (request.projectId !== await personalProjectId()) await updateProjectRole(botId, "join", request.projectId);
      return serial(botId, async () => {
        const bot = await state.prepare(botId);
        await validateConversationMembership(bot, request.projectId);
        const token = randomUUID();
        try {
          store.stageStart(token, botId, request.projectId);
          const thread = await bb.sdk.threads.spawn({ ...request, input: [...request.input, { type: "text", text: `[bb-bot-start:${token}]\nThis conversation belongs to bot ${bot.name}. Its identity and memory are embedded and managed by bot_read_state / bot_update_state, not files in the working directory.`, mentions: [], visibility: "agent-only" }] });
          store.bind(thread.id, botId);
          if (makeMain || !store.require(botId).mainThreadId) { const latest = store.require(botId); store.save({ ...latest, mainThreadId: thread.id, updatedAt: nextTimestamp(latest.updatedAt) }); }
          publish(); return { threadId: thread.id };
        } finally {
          store.cancelStart(token);
        }
      });
    },
    conversation_fork: async ({ botId, sourceThreadId, request }) => serial(botId, async () => {
      const bot = await state.prepare(botId);
      const source = await bb.sdk.threads.get({ threadId: sourceThreadId });
      if (source.archivedAt !== null || source.deletedAt !== null) throw new Error("The source conversation is archived or deleted.");
      if (await resolveOwner(sourceThreadId, false) !== botId) throw new Error("The source conversation does not belong to this bot.");
      if (request.environment.type !== "reuse" || !source.environmentId) throw new Error("Forks must reuse the source conversation’s environment.");
      if (request.environment.environmentId !== source.environmentId) throw new Error("The fork environment must match the source conversation.");
      if (request.projectId !== source.projectId) throw new Error("Forks must stay in the source project.");
      const thread = await bb.sdk.threads.fork({ sourceThreadId, environment: request.environment, input: request.input, permissionMode: request.permissionMode });
      store.bind(thread.id, bot.id);
      publish();
      return { threadId: thread.id };
    }),
    conversation_reorder: ({ botId, threadId, targetThreadId, position }) => serial(botId, async () => {
      const { rows } = await listBotConversations(bb, store.require(botId), resolveOwner);
      const source = rows.find(row => row.id === threadId);
      const target = rows.find(row => row.id === targetThreadId);
      if (!source || !target) throw new Error("Both conversations must be visible and belong to this bot. Refresh and try again.");
      const ids = new Set(rows.map(row => row.id));
      const parent = (row: typeof source) => row.parentThreadId && ids.has(row.parentThreadId) ? row.parentThreadId : null;
      if (parent(source) !== parent(target)) throw new Error("Reorder conversations within the same branch.");
      if (threadId !== targetThreadId) {
        const order = rows.map(row => row.id).filter(id => id !== threadId);
        order.splice(order.indexOf(targetThreadId) + Number(position === "after"), 0, threadId);
        store.mutate(botId, bot => ({ ...bot, threadOrder: order, updatedAt: nextTimestamp(bot.updatedAt) }));
        publish();
      }
      return { ok: true } as const;
    }),
    conversation_complete: async ({ threadId, completed }) => {
      if (!await resolveOwner(threadId, false)) throw new Error("Only bot conversations can be completed.");
      return completion.setCompleted(threadId, completed);
    },
    conversation_nest: ({ threadId, parentThreadId }) => serial("registry", async () => {
      if (threadId === parentThreadId) throw new Error("A conversation cannot be nested under itself.");
      const thread = await bb.sdk.threads.get({ threadId });
      const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
      if (thread.archivedAt !== null || thread.deletedAt !== null || parent.archivedAt !== null || parent.deletedAt !== null) throw new Error("Archived conversations cannot be nested.");
      const seen = new Set<string>([threadId]);
      let current: string | null = parent.parentThreadId;
      while (current) {
        if (seen.has(current)) throw new Error("That nesting would create a cycle.");
        seen.add(current);
        const ancestor = await bb.sdk.threads.get({ threadId: current });
        current = ancestor.parentThreadId;
      }
      await bb.sdk.threads.update({ threadId, parentThreadId });
      publish();
      return { ok: true } as const;
    }),
    thread_bot: async ({ threadId }) => {
      const botId = await resolveOwner(threadId, false);
      return {
        botId, explicit: Boolean(botId) && store.owner(threadId) === botId, detached: store.detached(threadId),
        bots: store.list().map((bot) => ({ id: bot.id, name: bot.name, role: bot.role, avatar: bot.avatar, hidden: bot.hiddenUntilActivity })),
      };
    },
    thread_bot_prompt: async ({ threadId }) => {
      const botId = await resolveOwner(threadId, false);
      const bot = botId ? store.get(botId) : undefined;
      if (!bot) return { botId: null, tools: [], skills: [], sections: [] };
      const thread = await bb.sdk.threads.get({ threadId });
      const project = (await bb.sdk.projects.list({ includePersonal: true })).find((entry) => entry.id === thread.projectId);
      if (!project) throw new Error("This conversation's project is unavailable.");
      const config = botAgentConfiguration(bot, project);
      return { botId: bot.id, tools: config.tools, skills: config.skills, sections: [
        { id: "bot" as const, title: "Bot context", text: config.instructions },
        { id: "tools" as const, title: "Tool guidance", text: BOT_GUIDANCE },
      ] };
    },
    // The user's explicit choice in the thread header or Info tab. Unlike drag/dialog
    // assignment it may move a conversation between bots or detach it ("No bot"); the
    // conversation's descendants in the old bot move with it.
    conversation_set_bot: ({ threadId, botId }) => serial("registry", async () => {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt || thread.deletedAt) throw new Error("Restore this conversation before changing its bot.");
      const from = await resolveOwner(threadId, false);
      if (from === botId) return { ok: true as const, threadIds: [] };
      const run = async () => {
        const target = botId ? store.require(botId) : null;
        let projectToJoin: string | null = null;
        if (target && thread.projectId !== await personalProjectId() && thread.projectId !== target.legacyHomeProjectId && !target.linkedProjectIds.includes(thread.projectId)) {
          await validateLinks([thread.projectId]); projectToJoin = thread.projectId;
        }
        const descendants: string[] = [];
        if (from) {
          const rows = (await listBotConversations(bb, store.require(from), resolveOwner)).rows;
          const inSubtree = new Set([threadId]);
          for (let grew = true; grew;) {
            grew = false;
            for (const row of rows) if (row.parentThreadId && inSubtree.has(row.parentThreadId) && !inSubtree.has(row.id)) { inSubtree.add(row.id); descendants.push(row.id); grew = true; }
          }
        }
        const result = store.reassign(threadId, descendants, botId, projectToJoin);
        if (result.joined && target) await state.mirror(store.require(target.id));
        publish();
        return { ok: true as const, threadIds: [threadId, ...descendants] };
      };
      return from ? serial(from, () => (botId ? serial(botId, run) : run())) : botId ? serial(botId, run) : run();
    }),
    conversation_assign: ({ botId, threadId, placeFirst }) => serial("registry", () => serial(botId, async () => {
      const bot = store.require(botId); const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt || thread.deletedAt) throw new Error("Restore this conversation before assigning it.");
      const existing = await resolveOwner(threadId, false);
      if (existing && existing !== botId) throw new Error("Conversation already belongs to another bot");
      if (store.owner(threadId) === botId) return { ok: true } as const;
      const needsLink = thread.projectId !== await personalProjectId() && thread.projectId !== bot.legacyHomeProjectId && !bot.linkedProjectIds.includes(thread.projectId);
      if (needsLink) await validateLinks([thread.projectId]);
      // Membership and the new association commit together; a competing binding
      // must win without leaving an unwanted membership behind.
      // Explicit false is an outside drop at the end; omitted preserves dialog ordering.
      const appendAfter = placeFirst === false
        ? (await listBotConversations(bb, store.require(botId), resolveOwner)).rows.map(row => row.id) : undefined;
      const assigned = store.adoptInherited(threadId, botId, needsLink ? thread.projectId : null, placeFirst, appendAfter);
      if (assigned.botId !== botId) throw new Error("Conversation already belongs to another bot");
      if (assigned.joined) await state.mirror(store.require(botId));
      if (assigned.changed) publish();
      return { ok: true } as const;
    })),
    state_read: ({ botId, file }) => serial(botId, async () => state.read(await state.prepare(botId), file)),
    state_update: ({ botId, file, content, expectedSha256 }) => serial(botId, async () => { await state.prepare(botId); return state.update(botId, file, content, expectedSha256); }),
    state_apply: ({ botId, change }) => applyBotState(botId, change),
    board_channel_list: (input) => board.listChannels(input),
    board_channel_create: async (input) => { await validateBoardProject(input.projectId); return board.createChannel(input); },
    board_channel_archive: (input) => board.archiveChannel(input),
    board_post: async (input) => {
      const { authorThreadId, ...postInput } = input;
      return board.post(postInput, await boardAuthor(authorThreadId));
    },
    board_read: (input) => board.read(input),
    board_claim: async (input) => {
      const { ownerThreadId, ...claimInput } = input;
      return board.claim(claimInput, await boardActorForThread(ownerThreadId));
    },
    board_release: async (input) => {
      const actor = input.force === true
        ? { botId: null, threadId: null, label: "Manual release" }
        : await boardActorForThread(input.ownerThreadId!);
      return board.release({ claimId: input.claimId, resourceKey: input.resourceKey }, actor, { privileged: input.force === true });
    },
    board_decision: async (input) => {
      const { authorThreadId, ...decisionInput } = input;
      return board.createDecision(decisionInput, await boardAuthor(authorThreadId));
    },
    board_resolve_decision: async (input) => {
      if (input.task) await validateBoardTaskRefs(input.task);
      return board.resolveDecision(input, null);
    },
    board_task_create: async (input) => { await validateBoardTaskRefs(input); return board.createTask(input); },
    board_task_list: (input) => board.listTasks(input),
    board_task_update: async (input) => { await validateBoardTaskRefs(input); return board.updateTask(input); },
    sidebar_toggle: () => toggleThreadList(bb.sdk.system.uiPreferences),
  });
}
