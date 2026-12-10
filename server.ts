import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z as zod } from "zod";
import { rpcContract, type BotMetadata } from "./contract";
import { registerAgentRuntime } from "./lib/agent-runtime-server";
import { createBotStateServer } from "./lib/bot-state-server";
import { createBotStore, EMPTY_HASHES, nextTimestamp } from "./lib/bot-store";
import { errorText, isNotFound as isThreadNotFound } from "./lib/boundary";
import { applyState, createPrivateBotState, stateContent } from "./lib/private-state";
import { createLegacyImporter } from "./lib/migrate-bots";
import { browseProjectDirectory, createWorkProject } from "./lib/project-creation";
import { registerBotsCli, type ConversationRequest } from "./lib/bots-cli";
import { createPluginMessageLabels } from "./lib/plugin-messages";
import { createWorkflowRuns } from "./lib/workflow-runs-server";
import { projectHostIds } from "./lib/worktree-launch";
import { handoffSourceFromText, handoffSourceThreadId } from "./lib/handoff-source";
import { registerHarnessFailover } from "./lib/harness-failover";
import { createHarnessSwitchServer } from "./lib/harness-switch-server";
import { botSkillCatalog } from "./lib/bot-skills";
import { registerBotMentions } from "./lib/bot-mentions";
import { listBotConversations, type KnownThreadMap } from "./lib/bot-conversations";
import { validateMemory } from "./lib/memory-limit";
import { applyApprovals } from "./lib/approvals";
import { createCompletion } from "./lib/completion-server";
import { createWorkerBoard } from "./lib/worker-board-server";
import { createStandInSender } from "./lib/plugin-send";
import { createRaises } from "./lib/raises-server";
import { reviewerBot } from "./lib/raises";
import { createMainDigest } from "./lib/main-digest-server";
import { createProviderSkillHomes } from "./lib/provider-skill-homes";
import { registerProviderEnv } from "./lib/provider-env";
import { createWorkerQuestionGuard } from "./lib/worker-questions-server";
import { parseDirectAskBots } from "./lib/worker-questions";
import { createSpawnGuard } from "./lib/spawn-guard";
import { toggleThreadList } from "./lib/sidebar-toggle";
import { createBotDirectorySearcher } from "./lib/bot-directory";
import { createConversationSegments } from "./lib/segments-server";
import { isRoutineRunThread } from "./lib/segments";
import { mapConcurrent } from "./lib/concurrency";
import { createMessageLanes } from "./lib/message-lanes-server";
import { userWordsPart } from "./lib/message-lanes";
import { commandSettings, registerSwitchableProvider, switchableSettings } from "./lib/switchable/provider";
import { createAutomationsBridge } from "./lib/automations-bridge";
import { createRoutines, pausedMessage } from "./lib/routines-server";
import { createMemoryPanel } from "./lib/memory/panel";
import { createTeamServer } from "./lib/team-server";
export { rpcContract, avatarSchema } from "./contract";
export type { BotAvatar, BotMetadata, BotSection, ProjectCreateInput } from "./contract";

const CHANGED = "project-bots-changed";
/** The Team panel's work board: a worker's stage, reason or pull request changed (lib/worker-board-server.ts). */
const TEAM_BOARD_CHANGED = "team-board-changed";
const START_MARKER = /^\[bb-bot-start:([a-f0-9-]{36})\]/;

type RoutingThread = {
  id: string;
  projectId: string;
  parentThreadId: string | null;
  sourceThreadId: string | null;
  originPluginId: string | null;
  providerId: string;
  status: string;
  createdAt: number;
  titleFallback?: string | null;
};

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
  const pluginSettings = bb.settings.define({
    newChatMachine: { type: "string", label: "New chat machine", description: "Machine name or host ID preselected for projectless new chats. Empty uses BB's default machine.", default: "" },
    workerDelegation: { type: "string", label: "Worker delegation", description: "JSON object mapping each dispatch-only bot ID to its orchestrator bot ID. Use {} to allow every bot to launch workers directly.", default: "{}" },
    workerQuestionsDirect: { type: "string", label: "Worker questions", description: "JSON array of bot IDs whose workers may still open question dialogs to you. A worker under any other bot is answered for you: its question goes to its parent thread. Use [] to route every bot's workers.", default: "[]" },
    ...switchableSettings(),
  });
  // Model discovery and health use the declaration's launches, so they follow the command settings
  // the same way sessions do: re-declare when one changes.
  const initialSettings: Readonly<Record<string, unknown>> = await pluginSettings.get().catch(() => ({}));
  const delegationSchema = zod.record(zod.string().regex(/^bot_[a-z0-9]+$/), zod.string().regex(/^bot_[a-z0-9]+$/));
  let workerDelegation = new Map<string, string>();
  function readDelegation(raw: unknown) {
    try {
      const next = delegationSchema.parse(JSON.parse(String(raw ?? "{}")));
      if (Object.entries(next).some(([source, target]) => source === target || Object.hasOwn(next, target))) {
        throw new Error("An orchestrator cannot also be a dispatch-only bot.");
      }
      workerDelegation = new Map(Object.entries(next));
    } catch (error) {
      bb.log.warn(`Worker delegation: use a JSON object of source bot IDs and orchestrator bot IDs. Keeping the last valid setting. ${String(error)}`);
    }
  }
  readDelegation(initialSettings.workerDelegation);
  let directAskBots = new Set<string>();
  function readDirectAsk(raw: unknown) {
    try { directAskBots = parseDirectAskBots(raw); } catch (error) {
      bb.log.warn(`Worker questions: ${error instanceof Error ? error.message : String(error)} Keeping the last valid setting.`);
    }
  }
  readDirectAsk(initialSettings.workerQuestionsDirect);
  let switchableProvider = registerSwitchableProvider(bb, initialSettings);
  pluginSettings.onChange((next, prev) => {
    if (next.workerDelegation !== prev.workerDelegation) readDelegation(next.workerDelegation);
    if (next.workerQuestionsDirect !== prev.workerQuestionsDirect) readDirectAsk(next.workerQuestionsDirect);
    if (commandSettings(next) === commandSettings(prev)) return;
    switchableProvider.dispose();
    switchableProvider = registerSwitchableProvider(bb, next);
  });
  const store = createBotStore(bb);
  const segments = createConversationSegments(bb, {
    bindings: () => store.bindings(), bindingsForBot: (botId) => store.bindingsForBot(botId), harnessLinks: () => store.harnessLinks(), segmentRule: () => store.segmentRule(), resolveOwner: (threadId) => resolveOwner(threadId, false),
    recordNativeHandoff: async (botId, thread, sourceThreadId) => {
      if (store.harnessLink(thread.id, "previous") || store.harnessLinkBySource(sourceThreadId)) return false;
      const sourceThread = await bb.sdk.threads.get({ threadId: sourceThreadId }).catch(() => null);
      store.recordHarnessSwitch(botId, {
        threadId: thread.id, sourceThreadId,
        fromProviderId: sourceThread?.providerId || "unknown", providerId: thread.providerId || sourceThread?.providerId || "unknown",
        fromModel: "", model: "", switchedAt: thread.createdAt || Date.now(), reason: "manual",
      }, await harness.conversationRoot(sourceThreadId));
      publish();
      retargetRoutines(botId);
      return true;
    },
  });
  // Every published change can move a segment boundary (a binding, a switch, an assignment).
  const publish = () => { segments.invalidate(); bb.realtime.publish(CHANGED, { updatedAt: Date.now() }); };
  // What a thread gets from its bot (BOT-52). The bot's own conversation (its segments) is the bot. An agent
  // below it (started under the conversation or one of its agents, or bound on purpose) keeps the bot's
  // skills and nothing else. A thread bound only because the bot owns its project gets nothing.
  // bb.agents.configure is synchronous, so the dispatch hook, which BB runs before a turn's configuration,
  // records the answer here; a thread that is not in the map gets nothing.
  type BotRole = { botId: string; kind: "conversation" | "agent" | "routine" };
  const roles = new Map<string, BotRole>();
  /** Threads BB reported deleted while this plugin ran (bounded): memory writes queued from them must not land. */
  const deletedThreads = new Set<string>();
  // A harness switch binds its new thread at dispatch, before spawn returns and the link is recorded.
  const switchStarts = new Map<string, string>(); // start token → the segment the switch leaves
  const startingSegments = new Set<string>();
  function knownRole(threadId: string): BotRole | null {
    const role = roles.get(threadId);
    if (!role) return null;
    const bound = store.owner(threadId);
    if (bound !== null && store.boundByProjectDefault(threadId) === true) return null;
    return bound === role.botId || (role.kind === "agent" && bound === null && !store.detached(threadId)) ? role : null;
  }
  /** Drop cached roles for unbound agents (and optionally one bot's threads) after a move, detach, nest, or delete. */
  function clearUnboundRoles(botId?: string) {
    for (const [threadId, role] of roles) {
      if ((botId !== undefined && role.botId === botId) || (role.kind === "agent" && store.owner(threadId) === null)) {
        roles.delete(threadId);
      }
    }
  }
  async function isSegment(threadId: string, botId: string) {
    if (startingSegments.has(threadId)) return true;
    try {
      return (await segments.forBot(botId)).some((segment) => segment.threadId === threadId);
    } catch (error) {
      bb.log.warn(`Could not read the conversation of thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  /**
   * A binding from before project defaults were recorded: the test routeNewThread applies before
   * bindProjectDefault. A parent that is not under the bot (the 2026-12-04 Grailstreet agent) does not count.
   */
  type ThreadLookup = Map<string, RoutingThread | null>;
  async function getThreadCached(threadId: string, known?: ThreadLookup): Promise<RoutingThread | null> {
    if (known?.has(threadId)) return known.get(threadId) ?? null;
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    known?.set(threadId, thread);
    return thread;
  }
  async function inferredProjectDefault(thread: { parentThreadId: string | null; sourceThreadId: string | null; originPluginId: string | null; projectId: string; createdAt: number; titleFallback?: string | null; id: string }, botId: string, seen: Set<string>, known?: ThreadLookup) {
    const claim = store.projectOwner(thread.projectId);
    if (claim?.botId !== botId || thread.createdAt <= claim.assignedAt || thread.sourceThreadId) return false;
    if (thread.originPluginId === bb.pluginId || thread.originPluginId === "automations") return false;
    if (store.harnessLink(thread.id, "previous") || handoffSourceFromText(thread.titleFallback)) return false;
    return !thread.parentThreadId || (await readRole(thread.parentThreadId, seen, known))?.botId !== botId;
  }
  /** Whether the bot holds the thread only as its project's default, inferred for a binding from before that was recorded. */
  async function boundByProjectDefault(threadId: string, botId: string, known?: ThreadLookup) {
    const recorded = store.boundByProjectDefault(threadId);
    if (recorded !== null) return recorded;
    const thread = await getThreadCached(threadId, known);
    return thread !== null && await inferredProjectDefault(thread, botId, new Set(), known);
  }
  async function readRole(threadId: string, seen: Set<string>, known?: ThreadLookup): Promise<BotRole | null> {
    if (seen.has(threadId) || seen.size > 64) return null;
    seen.add(threadId);
    const botId = store.owner(threadId);
    if (!botId && store.detached(threadId)) return null;
    const recordedDefault = botId ? store.boundByProjectDefault(threadId) : null;
    if (recordedDefault === true) return null;
    const thread = await getThreadCached(threadId, known);
    // A routine's own run thread (Wave 3) is the bot doing its routine: its identity, read tools and
    // routine_no_update, never check_back or state writes.
    if (botId && thread && routines.routineThreadBot(thread) === botId) return { botId, kind: "routine" };
    if (botId) {
      // A thread bound only by project ownership gets nothing, even when it is the bot's first thread.
      if (recordedDefault === null && thread && await inferredProjectDefault(thread, botId, seen, known)) return null;
      // The bot's own conversations: its segments, and any conversation started for it (a bot-start token).
      const started = thread !== null && thread.originPluginId === bb.pluginId && !thread.parentThreadId && !thread.sourceThreadId;
      if (started || await isSegment(threadId, botId)) return { botId, kind: "conversation" };
      // A branch from the bot menu (conversation_branch) is a whole conversation of the bot, not an agent of it.
      if (store.branchOf(threadId)?.botId === botId) return { botId, kind: "conversation" };
      if (!thread) return { botId, kind: "agent" };
      // A fork of the bot's thread is what that thread is; anything else bound on purpose is an agent.
      if (thread.sourceThreadId && store.owner(thread.sourceThreadId) === botId) return (await readRole(thread.sourceThreadId, seen, known)) ? { botId, kind: "agent" } : null;
      return { botId, kind: "agent" };
    }
    if (!thread) return null;
    // Unbound: prefer current parentThreadId over historical sourceThreadId so a reparented fork tracks its new parent.
    for (const above of [thread.parentThreadId, thread.sourceThreadId]) {
      if (!above) continue;
      const role = await readRole(above, seen, known);
      if (role) return { botId: role.botId, kind: "agent" };
    }
    return null;
  }
  const pendingRoles = new Map<string, Promise<BotRole | null>>();
  async function refreshRole(threadId: string, known?: ThreadLookup): Promise<BotRole | null> {
    const role = await readRole(threadId, new Set(), known);
    if (role) roles.set(threadId, role);
    else roles.delete(threadId);
    return role;
  }
  // An unbound agent's bot is read from the threads above it, and BB moves a thread under another parent
  // (`bb thread update --parent-thread`) without telling plugins. So that answer, for the thread and for
  // everything below it, is read again on every lookup; only a bound thread's remembered role is reused,
  // while simultaneous in-flight reads for the same thread (e.g. skillHomes + spawnGuard) share one walk.
  // (2026-12-07: a worker moved from Flint to Cinder kept Flint's role, and its own spawns were refused as Flint's.)
  const roleOf = (threadId: string, known?: ThreadLookup): Promise<BotRole | null> => {
    const knownCached = knownRole(threadId);
    if (knownCached && store.owner(threadId) !== null) return Promise.resolve(knownCached);
    if (known) return refreshRole(threadId, known);
    const inflight = pendingRoles.get(threadId);
    if (inflight) return inflight;
    const promise = refreshRole(threadId).finally(() => {
      if (pendingRoles.get(threadId) === promise) pendingRoles.delete(threadId);
    });
    pendingRoles.set(threadId, promise);
    return promise;
  };
  async function conversationBot(threadId: string, known?: ThreadLookup): Promise<string | null> {
    const role = await refreshRole(threadId, known);
    return role?.kind === "conversation" ? role.botId : null;
  }
  const state = createPrivateBotState(bb, store, publish);
  // Move every ready bot's memory into its files at start, so sessions load the files. A bot not ready yet (a
  // legacy import still pending) keeps loading the row's copy until its first prepare moves it.
  await Promise.allSettled(store.list().filter((bot) => bot.stateReady).map((bot) => state.prepare(bot.id)));
  const nativeHandoffBackfillScanned = new Set<string>();
  async function backfillNativeHandoffsOnce(bots: readonly BotMetadata[] = store.list()) {
    const pending = bots.filter((bot) => !nativeHandoffBackfillScanned.has(bot.id));
    if (!pending.length) return;
    await Promise.all(pending.map((bot) => serial(bot.id, async () => {
      if (nativeHandoffBackfillScanned.has(bot.id)) return;
      await segments.forBot(bot.id);
      nativeHandoffBackfillScanned.add(bot.id);
    })));
  }
  const importLegacy = createLegacyImporter(bb, store);
  // Late-bound: workflow events reopen completions; completion asks for live runs.
  const workflowRuns = createWorkflowRuns(bb, (ownerThreadId) => completion.reopenForActivity(ownerThreadId));
  // Late-bound: idle-time auto-complete leaves workers on open BB Tasks to the worker board's sweep.
  const completion = createCompletion(bb, store, publish, workflowRuns.busyOwners, () => workerBoard.trackedThreadIds());
  const standInSender = createStandInSender(bb, store.standInSender);
  /**
   * A bot's conversation: the newest segment of its chain, read with archived segments included, the same
   * listing `bb bots segments` prints (one source for list, message routing, routines and the board). Null
   * when the bot has none, or when that segment is archived: nothing is delivered to a closed conversation,
   * and no older thread stands in for it.
   */
  async function conversationOf(botId: string): Promise<string | null> {
    if (!store.get(botId)) return null;
    const newest = (await segments.forBot(botId)).at(-1);
    return newest && !newest.archived ? newest.threadId : null;
  }
  /** Every bot's live conversation (conversationOf), keyed by bot. */
  async function allBotConversations(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    await mapConcurrent(store.list(), 6, async (bot) => {
      const id = await conversationOf(bot.id);
      if (id) out.set(bot.id, id);
    });
    return out;
  }
  const workerBoard = createWorkerBoard(bb, {
    standInSender,
    publish: () => publish(),
    mainConversation: async () => { const chief = reviewerBot(store.list()); return chief ? conversationOf(chief.id) : null; },
    botConversations: async () => [...(await allBotConversations()).values()],
    allBotConversations,
    reviewerBotId: () => reviewerBot(store.list())?.id ?? null,
    boardChanged: () => bb.realtime.publish(TEAM_BOARD_CHANGED, { updatedAt: Date.now() }),
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    projectOwner: (projectId) => store.projectOwner(projectId)?.botId ?? null,
    botName: (botId) => store.get(botId)?.name ?? null,
    botConversation: conversationOf,
    isBotConversation: async (threadId) => (await conversationBot(threadId)) !== null,
  });
  const raises = createRaises(bb, {
    bots: () => store.list(),
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    botConversation: conversationOf,
    isConversation: async (botId, threadId) => (await conversationBot(threadId)) === botId,
    taskPullRequests: workerBoard.taskPullRequests,
    agentsRunning: workerBoard.agentsRunning,
    workStartedAt: workerBoard.workStartedAt,
    publish: () => publish(),
    standInSender,
  });
  // Wave 3: routines and check-backs on BB's automations plugin, and pause holds.
  const automations = createAutomationsBridge(bb);
  const routines = createRoutines(bb, {
    store, bridge: automations, publish: () => publish(), serial, mainConversation: conversationOf,
    allMainConversations: allBotConversations,
    personalProjectId: () => personalProjectId(),
    roleOf: (threadId) => roleOf(threadId),
    onRoutineThread: (threadId, botId) => { roles.set(threadId, { botId, kind: "routine" }); },
  });
  /** After a harness switch: point the bot's conversation routines at its new conversation thread. */
  const retargetRoutines = (botId: string) => {
    void routines.retargetMain(botId).catch((error) => bb.log.warn(`Could not retarget ${botId}'s routines after a harness switch: ${error instanceof Error ? error.message : String(error)}`));
  };
  const digest = createMainDigest(bb, {
    bots: () => store.list(),
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    botConversation: conversationOf,
    isConversation: async (botId, threadId) => (await segments.forBot(botId)).some((segment) => segment.threadId === threadId),
    standInSender,
  });
  const botDirectory = createBotDirectorySearcher();
  const messageLabels = createPluginMessageLabels(bb.sdk, bb.pluginId);
  let personalId: string | null = null;
  /** Agents on the worker board whose lead is a bot's thread: their questions count on that bot's row. */
  const agentLeads = () => {
    const leads = new Map<string, string>();
    for (const row of workerBoard.stored()) {
      const botId = row.closedAt === null && row.leadThreadId ? store.owner(row.leadThreadId) : null;
      if (botId && !leads.has(row.threadId)) leads.set(row.threadId, botId);
    }
    return [...leads].map(([threadId, botId]) => ({ threadId, botId }));
  };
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
  async function resolveOwner(threadId: string, persist = true, known?: KnownThreadMap): Promise<string | null> {
    const chain: string[] = [];
    let current: string | null = threadId;
    let botId: string | null = null;
    while (current && !chain.includes(current)) {
      const explicit = store.owner(current);
      if (explicit) { botId = explicit; break; }
      if (store.detached(current)) break;
      const cached: { sourceThreadId: string | null } | undefined = known?.get(current);
      let sourceThreadId: string | null;
      if (cached !== undefined) {
        sourceThreadId = cached.sourceThreadId;
      } else {
        try {
          sourceThreadId = (await bb.sdk.threads.get({ threadId: current })).sourceThreadId;
        } catch (error) {
          if (isThreadNotFound(error)) break;
          throw error;
        }
      }
      chain.push(current);
      current = sourceThreadId;
    }
    if (botId && persist) for (const id of chain) store.bind(id, botId);
    return botId;
  }
  /** The bot whose conversation this thread was spawned or adopted under, when it is not the bot's own. */
  async function subagentOf(thread: { id: string; parentThreadId: string | null; sourceThreadId?: string | null }, known?: ThreadLookup): Promise<string | null> {
    if (store.detached(thread.id)) return null;
    const knownSource: KnownThreadMap | undefined = known
      ? new Map([...known].flatMap(([id, value]) => value ? [[id, value] as const] : []))
      : thread.sourceThreadId !== undefined ? new Map([[thread.id, { id: thread.id, sourceThreadId: thread.sourceThreadId }]]) : undefined;
    if (await resolveOwner(thread.id, false, knownSource)) return null;
    const seen = new Set([thread.id]);
    for (let current = thread.parentThreadId; current && !seen.has(current);) {
      seen.add(current);
      if (store.detached(current)) return null;
      const ancestor = await getThreadCached(current, known);
      const botId = await resolveOwner(current, false, ancestor ? new Map([[ancestor.id, ancestor]]) : undefined);
      if (botId) return botId;
      current = ancestor?.parentThreadId ?? null;
    }
    return null;
  }
  // A bot itself (its conversation and routine runs) uses its selected skills. Its workers and other
  // non-bot threads use a cached, content-hashed shadow skill home built from their own initial brief's
  // `Skills:` / `Preset:` line (+ user-only `/` skills), falling back to the normal host home when none is present.
  const skillHomes = createProviderSkillHomes({ bb, store, skillBot: async (threadId) => {
    const role = await roleOf(threadId);
    return role && role.kind !== "agent" ? role.botId : null;
  } });
  const delegateForBot = (botId: string | undefined) => botId ? workerDelegation.get(botId) ?? null : null;
  const spawnGuard = createSpawnGuard({
    bb,
    botForThread: async (threadId) => {
      const role = await roleOf(threadId);
      return role ? { botId: role.botId, kind: role.kind } : null;
    },
    delegateForBot: (botId) => delegateForBot(botId),
  });
  registerProviderEnv(bb, [skillHomes, spawnGuard]);
  createWorkerQuestionGuard({ bb, roleOf, asksDirectly: (botId) => directAskBots.has(botId) });
  const botState = createBotStateServer(bb, {
    store,
    state,
    serial,
    personalProjectId,
    publish,
    pausedBotIds: () => routines.pauseState().pausedBotIds,
    afterSectionChange: (botIds, before) => routines.afterSectionChange(botIds, before),
    invalidateSkillHome: (botId) => skillHomes.invalidateBot(botId),
  });
  const { present, validateLinks, validateSection, validateConversationProject, validateConversationMembership, saveBotIdentity, updateProjectRole, readBotState, applyBotState } = botState;
  const harness = createHarnessSwitchServer(bb, {
    store,
    serial,
    resolveOwner,
    assertNotPaused: (botId) => routines.assertNotPaused(botId),
    publish,
    retargetRoutines,
    switchStarts,
    startingSegments,
  });
  async function projectToJoinFor(thread: RoutingThread, atCreation: boolean) {
    if (!atCreation && thread.status !== "pending") return null;
    const projects = await bb.sdk.projects.list();
    const legacyHome = store.list().some((bot) => bot.legacyHomeProjectId === thread.projectId);
    return !legacyHome && projects.some((project) => project.id === thread.projectId && project.kind === "standard") ? thread.projectId : null;
  }
  async function routeNewThread(thread: RoutingThread, atCreation: boolean, handoffFrom: string | null = null, known?: ThreadLookup) {
    const existing = store.owner(thread.id);
    if (existing) return existing;
    // Our creation request carries a durable explicit choice. A fire-and-forget
    // creation event must not let the project default claim it before dispatch.
    if (atCreation && thread.originPluginId === bb.pluginId) return null;
    const inherited = thread.sourceThreadId ? await resolveOwner(thread.id, false, new Map([[thread.id, thread]])) : null;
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
        // A native/plugin handoff of the bot's one conversation is a manual harness switch into
        // its next segment. A handoff of any side thread remains a side thread, and a second
        // handoff from an already-switched segment cannot enter the unique-source chain.
        const segmentRows = await segments.forBot(source).catch(() => []);
        const fromProjectDefault = await boundByProjectDefault(handoffFrom, source, known);
        if (!fromProjectDefault && segmentRows.some((segment) => segment.threadId === handoffFrom) && !store.harnessLinkBySource(handoffFrom)) {
          const sourceThread = await getThreadCached(handoffFrom, known);
          try {
            const projectToJoin = await projectToJoinFor(thread, atCreation);
            const joinedProject = projectToJoin !== null && !store.require(source).linkedProjectIds.includes(projectToJoin);
            store.recordHarnessSwitch(source, {
              threadId: thread.id, sourceThreadId: handoffFrom,
              fromProviderId: sourceThread?.providerId || "unknown", providerId: thread.providerId || sourceThread?.providerId || "unknown",
              fromModel: "", model: "", switchedAt: thread.createdAt || Date.now(), reason: "manual",
            }, await harness.conversationRoot(handoffFrom), projectToJoin);
            if (joinedProject) await state.mirror(store.require(source));
            publish();
            retargetRoutines(source);
            return source;
          } catch (error) {
            if (!store.harnessLinkBySource(handoffFrom)) throw error;
          }
        }
        if (!store.owner(thread.id)) {
          const adopted = store.adoptInherited(thread.id, source, await projectToJoinFor(thread, atCreation), false, undefined, await harness.conversationRoot(handoffFrom));
          // A handoff of a thread bound only by project ownership is still nobody's agent (BOT-52).
          if (adopted.changed && adopted.botId === source && fromProjectDefault) store.markProjectDefault(thread.id);
          if (adopted.joined) await state.mirror(store.require(adopted.botId));
          if (adopted.changed) publish();
          return adopted.botId;
        }
        return source;
      }
    }
    if (thread.originPluginId === bb.pluginId || (!atCreation && thread.status !== "pending")) return null;
    // A bot's subagent stays a subagent even in a project that bot owns.
    if (thread.parentThreadId && await subagentOf(thread, known)) return null;
    // A scheduled automation run is not a conversation with the owner bot:
    // binding it would give every run the owner's identity and messaging.
    if (thread.originPluginId === "automations") return null;
    const assigned = store.bindProjectDefault(thread.id, thread.projectId, thread.createdAt);
    if (assigned) publish();
    return assigned;
  }

  const { threadBotPrompt } = registerAgentRuntime(bb, {
    store,
    state,
    serial,
    publish,
    personalProjectId,
    knownRole,
    roleOf: (threadId) => roleOf(threadId),
    delegateForBot,
    deletedThreads,
    storedWorkers: workerBoard.stored,
    raises,
    routines,
    readBotState,
    applyBotState,
  });
  const lanes = createMessageLanes(bb);
  void lanes.start().catch((error) => bb.log.warn(`Message lanes: reading queued messages failed: ${errorText(error)}`));
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const threadCache: ThreadLookup = new Map([[ctx.thread.id, ctx.thread]]);
    // The shell wrapper catches normal launches before BB creates a row. The server also checks
    // worker starts so a launch from a different client or an old session cannot run under this bot.
    // Boundary for idle CLI forks (`bb thread fork <id>` with no `--prompt`): BB's `thread.created`
    // event exposes no origin or senderThreadId, and a follow-up `bb thread tell` arrives with
    // `status: "idle"` and `origin: null`, indistinguishable from a legitimate agent reply to a
    // human-created fork. Keep `status === "pending"` here so idle forks rely on the shell wrapper.
    if (workerDelegation.size > 0) {
      const candidates: string[] = [];
      if (ctx.thread.parentThreadId) candidates.push(ctx.thread.parentThreadId);
      const isPendingAgentCli =
        ctx.thread.status === "pending"
        && ctx.origin === "cli"
        && ctx.initiator === "agent"
        && ctx.thread.originPluginId !== bb.pluginId
        && !store.branchOf(ctx.thread.id)
        && !store.harnessLink(ctx.thread.id, "previous");
      if (isPendingAgentCli) {
        if (ctx.senderThreadId && ctx.senderThreadId !== "mixed") {
          if (!candidates.includes(ctx.senderThreadId)) candidates.push(ctx.senderThreadId);
        } else if (ctx.senderThreadId == null && ctx.thread.sourceThreadId && !ctx.thread.parentThreadId) {
          // `bb thread fork` omits senderThreadId; only fall back to sourceThreadId when no caller
          // thread ID was reported so an orchestrator CLI-forking a delegating bot is allowed.
          candidates.push(ctx.thread.sourceThreadId);
        }
      }
      for (const upstream of candidates) {
        const delegate = delegateForBot((await roleOf(upstream, threadCache))?.botId);
        if (delegate) {
          return { action: "reject", message: `This bot delegates worker launches. Send the work with bb bots message ${delegate} "<brief>".` };
        }
      }
    }
    // His reply clears open decisions and schedules the digest, but only for a message that is accepted:
    // the Pause refusal below runs first, so a refused message to a paused bot clears and flushes nothing.
    const onAccepted = async (resolvedRole: BotRole | null) => {
      await raises.onDispatch(ctx, undefined, resolvedRole ? { botId: resolvedRole.botId, isConversation: resolvedRole.kind === "conversation" } : null);
      const knownOwner = store.owner(ctx.thread.id) ?? (ctx.thread.sourceThreadId ? undefined : null);
      await digest.onDispatch(ctx, knownOwner);
    };
    await harness.noteDispatchedModel(ctx.thread, ctx.requestedExecution.model).catch((error) => bb.log.warn(`Could not record a model switch: ${errorText(error)}`));
    for (const block of ctx.input.blocks) {
      if (block.type !== "text" || block.visibility !== "agent-only") continue;
      const token = block.text.match(START_MARKER)?.[1];
      if (!token || ctx.thread.originPluginId !== bb.pluginId) continue;
      const start = store.pendingStartContext(token);
      if (!start) continue;
      if (start.projectId === null) await validateConversationMembership(store.require(start.botId), ctx.thread.projectId);
      else if (start.projectId !== ctx.thread.projectId) throw new Error("Bot conversation start belongs to a different project");
      store.finishStart(token, ctx.thread.id);
      const switchedFrom = switchStarts.get(token);
      const from = switchedFrom === undefined ? null : await roleOf(switchedFrom, threadCache);
      let startRole: BotRole | null;
      if (from?.kind === "conversation" && from.botId === start.botId) {
        startingSegments.add(ctx.thread.id);
        roles.set(ctx.thread.id, from);
        startRole = from;
      } else startRole = await refreshRole(ctx.thread.id, threadCache);
      await onAccepted(startRole);
      publish(); return { action: "proceed" };
    }
    // A bot's routine or check-back run (Wave 3): binds a fresh routine thread to its bot, refuses a paused one.
    const scheduled = await routines.onDispatch(ctx, () => lanes.decide(ctx));
    if (scheduled.decision) {
      if (scheduled.reconcileQueue?.length) lanes.scheduleOrder(ctx.thread.id, scheduled.reconcileQueue);
      return scheduled.decision;
    }
    let role: BotRole | null = null;
    try {
      await routeNewThread(ctx.thread, false, handoffSourceThreadId(ctx.input.blocks, ctx.thread.originPluginId), threadCache);
      role = scheduled.run?.kind === "routine" && knownRole(ctx.thread.id)?.kind === "routine"
        ? knownRole(ctx.thread.id)
        : await refreshRole(ctx.thread.id, scheduled.revertCheckBacks ? undefined : threadCache);
      // Pause is enforced here, for every sender: the person, other bots (bb bots message), and stray triggers.
      const owner = role?.botId ?? null;
      if (owner && routines.isPaused(owner)) {
        scheduled.revertCheckBacks?.();
        return { action: "reject", message: pausedMessage(store.get(owner)?.name ?? "This bot") };
      }
      await onAccepted(role);
    } catch (error) {
      scheduled.revertCheckBacks?.();
      throw error;
    }
    // Cold caches are the prompt-cache plugin's job (CONF-40); this hook never holds a turn for them.
    const decision = scheduled.laneDecision ?? await lanes.decide(ctx);
    if (decision.action === "proceed" && ctx.thread.status === "pending" && (!role || role.kind === "agent")) {
      skillHomes.noteDispatch(ctx.thread.id, ctx.input);
    }
    return decision;
  });
  bb.events.on("thread.created", async ({ thread }) => { await routeNewThread(thread, true, handoffSourceFromText(thread.titleFallback)); });
  // An archived or deleted conversation keeps no pending check-backs: their BB automations are deleted too.
  // Not awaited, so a slow automations call never holds BB's event delivery; firing ones settle as archived.
  const cancelCheckBacks = (threadId: string, why: "archived" | "deleted") => {
    void routines.cancelForClosedThread(threadId, why).catch((error) => bb.log.warn(`Could not cancel check-backs on ${why} thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`));
  };
  bb.events.on("thread.archived", ({ thread }) => {
    segments.invalidate();
    skillHomes.noteArchived(thread.id);
    cancelCheckBacks(thread.id, "archived");
  });
  bb.events.on("thread.unarchived", ({ thread }) => {
    segments.invalidate();
    skillHomes.noteUnarchived(thread.id);
  });
  bb.events.on("message.queued", ({ entry }) => routines.onMessageQueued(entry));
  bb.events.on("experimental_thread.settled", (event) => routines.onSettled(event));
  // Pause also holds turns that skip message.dispatch (BB's Send now on a queued message): they are stopped as they start.
  bb.events.on("message.dispatched", ({ entry }) => { void routines.enforceHold(entry.threadId); });
  bb.events.on("thread.active", ({ thread }) => { void routines.enforceHold(thread.id); });
  // Schedules of deleted bots that BB could not delete at the time, and holds or conversation targets that drifted.
  bb.background.schedule("routines-sweep", "*/10 * * * *", () => routines.sweep());
  void routines.cleanupOrphans().catch((error) => bb.log.warn(`Routine cleanup at start failed: ${error instanceof Error ? error.message : String(error)}`));
  // A deleted conversation's own note goes with it, whichever bot wrote it (lib/memory/bot-memory.ts pruneThread).
  // Recorded first, so a memory write already queued behind the prune (a tool call, a panel save) sees it and stops.
  bb.events.on("thread.deleted", async ({ thread }) => {
    deletedThreads.add(thread.id);
    if (deletedThreads.size > 10_000) deletedThreads.delete(deletedThreads.values().next().value!);
    cancelCheckBacks(thread.id, "deleted");
    segments.invalidate();
    roles.delete(thread.id);
    skillHomes.forgetThread(thread.id);
    store.forgetBranch(thread.id);
    const pruned = await Promise.all(store.list().map((bot) => serial(bot.id, async () => state.memory.pruneThread(bot.id, thread.id))));
    // An open Memory panel reloads, so a stale editor cannot save the note back.
    if (pruned.some(Boolean)) publish();
  });
  const threadAlive = async (threadId: string) => {
    if (deletedThreads.has(threadId)) return false;
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    return thread !== null && thread.deletedAt === null;
  };
  const memoryPanel = createMemoryPanel({ memory: state.memory, folder: state.directory, prepare: (botId) => serial(botId, () => state.prepare(botId)), serial, publish, threadAlive, threadDeleted: (threadId) => deletedThreads.has(threadId) });
  const teamHandlers = createTeamServer(bb, { store, serial, storedWorkers: workerBoard.stored, allRaises: raises.all });
  registerHarnessFailover(bb, {
    store, serial,
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    switchHarness: harness.switchHarness,
  });

  /**
   * Make a thread the bot's conversation: the next segment after its newest one (main_set, `bb bots thread
   * new|attach`, and the start-up heal). The segment chain is the one record of a bot's conversation, so
   * this writes a link into it; bots.mainThreadId only keeps the last explicit choice. Runs inside serial(botId).
   */
  async function moveConversationUnlocked(botId: string, threadId: string, { justBound = false }: { justBound?: boolean } = {}) {
    segments.invalidate();
    const chain = await segments.forBot(botId);
    const sync = () => { if (store.require(botId).mainThreadId !== threadId) { store.recordMainSegment(botId, threadId, null); publish(); } };
    // A thread the bot already held is its conversation exactly when the chain ends there.
    if (!justBound && chain.at(-1)?.threadId === threadId) return sync();
    // A thread just bound to the bot (attach) follows the chain as it read without it: one older than the bot's
    // first segment reads as that first segment, so the full chain alone would hide the conversation it continues.
    const before = justBound ? await segments.forBot(botId, threadId) : chain;
    const newest = before.at(-1) ?? null;
    if (justBound && chain.at(-1)?.threadId === threadId && chain.length === before.length + 1) return sync();
    if (newest && store.harnessLink(threadId, "previous")?.sourceThreadId === newest.threadId) return sync();
    if (chain.slice(0, -1).some((segment) => segment.threadId === threadId)) throw new Error(`Thread ${threadId} is an earlier segment of this bot's conversation. Continue it in a new thread to make it current again.`);
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.archivedAt !== null || thread.deletedAt !== null) throw new Error("Restore this conversation before making it main");
    if (thread.parentThreadId && store.owner(thread.parentThreadId) === botId) throw new Error(`Thread ${threadId} runs under another of this bot's threads, so it is the bot's agent, not its conversation. Move it to the top level first.`);
    if (isRoutineRunThread(thread)) throw new Error(`Thread ${threadId} is a routine run, not a conversation.`);
    store.recordMainSegment(botId, threadId, newest ? {
      sourceThreadId: newest.threadId, threadId, fromProviderId: newest.providerId || "unknown", providerId: thread.providerId || newest.providerId || "unknown",
      fromModel: "", model: "", switchedAt: Date.now(), reason: "manual",
    } : null);
    publish();
    roles.delete(threadId);
    await refreshRole(threadId);
    retargetRoutines(botId);
  }
  /** Make a conversation the bot's main one (main_set, and bb bots thread attach; `justBound` when attach just bound it). */
  function setMain(botId: string, threadId: string, options: { justBound?: boolean } = {}) {
    return serial(botId, async () => {
      if (await resolveOwner(threadId) !== botId) throw new Error("Conversation does not belong to this bot");
      await moveConversationUnlocked(botId, threadId, options);
      return present(store.require(botId));
    });
  }
  /**
   * Start a conversation for the bot (conversation_create, and bb bots thread new). The start token in the
   * first turn's input binds the thread in the dispatch hook, before the turn runs, so its very first turn
   * already gets the bot's identity, skill home and bb wrapper. `userWords: false` when an agent, not
   * Dhiyaan, wrote the first message.
   */
  async function createConversation(botId: string, request: ConversationRequest, { makeMain, userWords = true }: { makeMain?: boolean; userWords?: boolean } = {}) {
    routines.assertNotPaused(botId);
    const candidate = await serial(botId, () => state.prepare(botId));
    await validateConversationProject(candidate, request.projectId);
    if (request.projectId !== await personalProjectId()) await updateProjectRole(botId, "join", request.projectId);
    return serial(botId, async () => {
      const bot = await state.prepare(botId);
      await validateConversationMembership(bot, request.projectId);
      const token = randomUUID();
      try {
        store.stageStart(token, botId, request.projectId);
        const thread = await bb.sdk.threads.spawn({ ...request, input: [...request.input, ...(userWords ? [userWordsPart()] : []), { type: "text", text: `[bb-bot-start:${token}]\nThis conversation belongs to bot ${bot.name}. Its identity and memory are embedded at session start and managed by BB on its server (bot_read_state / bot_update_state and the memory_* tools), not files in the working directory.`, mentions: [], visibility: "agent-only" }] });
        store.bind(thread.id, botId);
        publish();
        // The thread exists either way; a refused move leaves the bot's conversation where it was (`main: false`).
        if (makeMain) await moveConversationUnlocked(botId, thread.id).catch((error) => bb.log.warn(`Could not make ${thread.id} ${bot.name}'s conversation: ${error instanceof Error ? error.message : String(error)}`));
        return { threadId: thread.id };
      } finally {
        store.cancelStart(token);
      }
    });
  }
  /**
   * The user's explicit choice in the thread header or Info tab (conversation_set_bot, and bb bots thread
   * attach). Unlike drag/dialog assignment it may move a conversation between bots or detach it ("No bot");
   * the conversation's descendants in the old bot move with it. `keepOtherBots` (the CLI without --force)
   * refuses, inside the registry lock, a thread another bot holds: bound to it, or a background thread under it.
   */
  function setConversationBot(threadId: string, botId: string | null, { keepOtherBots = false }: { keepOtherBots?: boolean } = {}) {
    return serial("registry", async () => {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt || thread.deletedAt) throw new Error("Restore this conversation before changing its bot.");
      const from = await resolveOwner(threadId, false);
      if (from === botId) return { ok: true as const, threadIds: [], from };
      if (keepOtherBots) {
        const holder = from ?? await subagentOf(thread);
        if (holder && holder !== botId) {
          const name = store.get(holder)?.name ?? holder;
          throw new Error(from
            ? `Thread ${threadId} belongs to ${name} (${holder}). Add --force to move it, and the threads below it.`
            : `Thread ${threadId} is a background thread of ${name} (${holder}). Add --force to move it.`);
        }
      }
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
        for (const movedId of [threadId, ...descendants]) roles.delete(movedId);
        clearUnboundRoles();
        if (result.joined && target) await state.mirror(store.require(target.id));
        publish();
        return { ok: true as const, threadIds: [threadId, ...descendants], from };
      };
      return from ? serial(from, () => (botId ? serial(botId, run) : run())) : botId ? serial(botId, run) : run();
    });
  }

  registerBotsCli(bb, store, resolveOwner, completion.records, botDirectory, publish, segments.forBot, workerBoard.board, { memory: state.memory, prepare: (botId) => serial(botId, () => state.prepare(botId)), serial }, standInSender,
    (sent) => raises.recordMessage(sent.fromBotId, sent.toBotId, sent.fromThreadId, sent.message),
    { isPaused: (botId) => routines.isPaused(botId), set: (scope, targetId, paused) => routines.setPause(scope, targetId, paused) }, digest,
    {
      prepare: (botId) => serial(botId, () => state.prepare(botId)), personalProjectId, mainConversation: conversationOf,
      create: (botId, request, options) => createConversation(botId, request, options),
      setBot: (threadId, botId, options) => setConversationBot(threadId, botId, options),
      setMain: async (botId, threadId, options) => { await setMain(botId, threadId, options); },
      delegateForThread: async (threadId) => delegateForBot((await roleOf(threadId))?.botId),
    });
  /**
   * BOT-117: before a main move wrote a segment link, `bb bots thread new|attach` and main_set kept the new main
   * only in bots.mainThreadId, which nothing read, so the bot's conversation stayed on an archived segment or fell
   * back to an older live thread. At start, link that recorded main in after the newest segment when it is still
   * the bot's, live, not already a segment, and newer than that segment (or that segment is archived). Once
   * linked it is the newest segment, so a later start changes nothing.
   */
  async function healConversationUnlocked(botId: string) {
    const recorded = store.get(botId)?.mainThreadId;
    if (!recorded || store.owner(recorded) !== botId) return;
    const chain = await segments.forBot(botId);
    if (chain.some((segment) => segment.threadId === recorded)) return;
    const thread = await bb.sdk.threads.get({ threadId: recorded }).catch(() => null);
    if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) return;
    const newest = chain.at(-1);
    if (newest && !newest.archived && newest.createdAt >= thread.createdAt) return;
    await moveConversationUnlocked(botId, recorded);
    bb.log.info(`${store.get(botId)?.name ?? botId}'s conversation moved to its recorded main thread ${recorded}${newest ? ` after ${newest.threadId}` : ""}.`);
  }
  // A provider session resumed after a plugin reload may be configured before its next dispatch.
  void Promise.all(store.list().map((bot) => serial(bot.id, async () => {
    await healConversationUnlocked(bot.id).catch((error) => bb.log.warn(`Could not restore ${bot.name}'s recorded main conversation: ${error instanceof Error ? error.message : String(error)}`));
    const threadIds = new Set([...(await segments.forBot(bot.id)).map((segment) => segment.threadId), ...store.branchThreadIds(bot.id)]);
    for (const threadId of threadIds) await refreshRole(threadId);
  }))).catch((error) => bb.log.warn(`Could not read bot conversations at start: ${error instanceof Error ? error.message : String(error)}`));
  registerBotMentions(bb, store);

  bb.rpc.register(rpcContract, {
    bot_skill_catalog: async () => botSkillCatalog(bb.sdk.skills, await personalProjectId()),
    bot_directory_search: async (input) => (await botDirectory.search(input)).entries,
    project_browse: ({ hostId, path }) => browseProjectDirectory(bb, { hostId, path }),
    project_create: (input) => serial("project-create", () => serial(`project-create:${input.requestId}`, () => createWorkProject(bb, store, input))),
    workflow_runs: async () => ({ runs: await workflowRuns.list() }),
    harness_context: harness.harnessContext,
    harness_switch: ({ sourceThreadId, execution }) => serial("registry", () => harness.switchHarness(sourceThreadId, execution)),
    provider_rail_context: harness.providerRailContext,
    provider_rail_favorite: harness.providerRailFavorite,
    conversation_segments: ({ threadId }) => segments.forThread(threadId),
    thread_last_messages: ({ threads }) => segments.lastMessages(threads),
    bots_list: async () => {
      const warnings = await importLegacy();
      let bots = store.list();
      await backfillNativeHandoffsOnce(bots);
      const prepared = await Promise.all(bots.map((bot) => state.ensurePrepared(bot, (id) => serial(id, () => state.prepare(id)))));
      if (prepared.some((entry, index) => entry.updatedAt !== bots[index]!.updatedAt)) bots = store.list();
      const [hosts, projects] = await Promise.all([bb.sdk.hosts.list(), bb.sdk.projects.list({ includePersonal: true })]);
      const personal = projects.find((project) => project.kind === "personal");
      if (!personal) throw new Error("BB's personal project is unavailable");
      personalId = personal.id;
      const legacyHomes = new Set(bots.map((bot) => bot.legacyHomeProjectId));
      return { bots: bots.map(present), projectOwners: store.projectOwners().map(({ projectId, botId }) => ({ projectId, botId })), warnings: [...warnings, ...state.warnings(bots), ...routines.warnings()], personalProjectId: personalId, threadBindings: store.bindings(), raiseCounts: raises.counts(), pinnedBotIds: store.pins(), agentLeads: agentLeads(), detachedThreadIds: store.detachedIds(), visibleSubagentIds: store.visibleSubagentIds(), harnessLinks: store.harnessLinks(), segmentsSince: store.segmentsSince(), lateBoundThreadIds: store.lateBoundIds(), completions: completion.completions(), pause: routines.pauseState(bots), sections: store.sections(), hosts: hosts.map((host) => ({ id: host.id, name: host.name, connected: host.status === "connected" })), projects: projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name, hostIds: projectHostIds(project.sources) })) };
    },
    bot_create: ({ name, role, hostId, avatar, sectionId, linkedProjectIds, ownedProjectIds, soul, memory, settings, launchPreset, fallback, skillIds, favoriteModels, preferSwitchableProvider }) => serial("registry", async () => {
      await importLegacy(); await validateLinks(linkedProjectIds); if (ownedProjectIds) await validateLinks(ownedProjectIds); validateSection(sectionId);
      if (!(await bb.sdk.hosts.list()).some((host) => host.id === hostId)) throw new Error("Choose an enrolled execution machine");
      const id = `bot_${randomUUID().replaceAll("-", "")}`;
      let created: BotMetadata = { id, name, role, hostId, stateReady: true, legacyHomeProjectId: null, avatar, sectionId, linkedProjectIds, soul, agents: "", memory: "", settings: {}, stateHashes: { ...EMPTY_HASHES }, order: store.list().length, mainThreadId: null, hiddenUntilActivity: false, hiddenAt: null, updatedAt: Date.now(), legacyProjectId: null };
      if (memory !== undefined) validateMemory(memory);
      if (launchPreset !== undefined) created.launchPreset = launchPreset;
      if (fallback !== undefined) created.fallback = fallback;
      if (skillIds !== undefined) created.skillIds = skillIds;
      if (favoriteModels !== undefined) created.favoriteModels = favoriteModels;
      if (preferSwitchableProvider !== undefined) created.preferSwitchableProvider = preferSwitchableProvider;
      if (settings !== undefined) created = applyState(created, "settings.json", stateContent({ ...created, settings }, "settings.json"));
      store.saveWithProjects(created, ownedProjectIds);
      const ready = await state.prepare(id);
      if (memory) {
        try { state.memory.overwrite(id, memory, undefined, { actor: "person", via: "editor" }); } catch (error) {
          // A bot without the memory it was created with is a partial create: take it back, so a retry makes one bot.
          store.deleteBot(id); state.remove(id);
          throw error;
        }
      }
      publish(); return present(ready);
    }),
    bot_prepare: ({ botId }) => serial(botId, async () => present(await state.prepare(botId))),
    bot_update: saveBotIdentity,
    bots_reorder: ({ bots: placements }) => serial("registry", async () => {
      const bots = store.list();
      if (placements.length !== bots.length || new Set(placements.map((entry) => entry.botId)).size !== bots.length) throw new Error("Reordering must include every bot exactly once");
      const pausedBefore = new Set(routines.pauseState().pausedBotIds);
      const moved = placements.filter(({ botId, sectionId }) => store.require(botId).sectionId !== sectionId).map(({ botId }) => botId);
      store.saveAll(placements.map(({ botId, sectionId }, order) => { validateSection(sectionId); const bot = store.require(botId); return { ...bot, sectionId, order, updatedAt: nextTimestamp(bot.updatedAt) }; }));
      publish();
      // A bot moved into a paused section is paused with it; moved out, it resumes (unless held on its own).
      if (moved.length) await routines.afterSectionChange(moved, pausedBefore).catch((error) => bb.log.warn(`Pause after a section move failed: ${error instanceof Error ? error.message : String(error)}`));
      return { ok: true } as const;
    }),
    section_create: ({ name }) => serial("registry", async () => { const saved = store.sections(); const section = { id: randomUUID(), name, order: saved.length }; store.saveSections([...saved, section]); publish(); return section; }),
    section_update: ({ sectionId, name }) => serial("registry", async () => {
      const saved = store.sections(); const section = saved.find((section) => section.id === sectionId);
      if (!section) throw new Error("Section no longer exists");
      const next = { ...section, name }; store.saveSections(saved.map((entry) => entry.id === sectionId ? next : entry)); publish(); return next;
    }),
    section_delete: ({ sectionId }) => serial("registry", async () => {
      validateSection(sectionId);
      const pausedBefore = new Set(routines.pauseState().pausedBotIds);
      const members = store.list().filter((bot) => bot.sectionId === sectionId);
      store.saveAll(members.map((bot) => ({ ...bot, sectionId: null, updatedAt: nextTimestamp(bot.updatedAt) })));
      store.saveSections(store.sections().filter((section) => section.id !== sectionId));
      store.routines.forgetSection(sectionId);
      publish();
      if (members.length) await routines.afterSectionChange(members.map((bot) => bot.id), pausedBefore).catch((error) => bb.log.warn(`Resume after deleting a section failed: ${error instanceof Error ? error.message : String(error)}`));
      return { ok: true } as const;
    }),
    bot_approvals_get: ({ botId }) => {
      store.require(botId);
      return { botId, ...store.approvals(botId) };
    },
    bot_approvals_set: ({ botId, ask, alone, expectedRevision, by, reason }) => serial(botId, async () => {
      store.require(botId);
      const current = store.approvals(botId);
      if (current.revision !== expectedRevision) throw new Error("This approvals list changed since you opened it. Reload it and make your edit again.");
      const next = applyApprovals(current, { ask, alone }, by, reason ?? null, Date.now());
      if ("error" in next) throw new Error(next.error);
      if (next !== current) {
        store.setApprovals(botId, next);
        publish();
      }
      return { botId, ...next };
    }),
    bot_delete: ({ botId }) => serial("registry", () => serial(botId, async () => {
      store.require(botId);
      // Its schedules go first (best effort), so nothing fires for a bot that is gone.
      // One BB could not delete (Automations off) stays recorded as an orphan until a later sweep deletes it.
      const { failed } = await routines.forgetBot(botId);
      const { threadIds } = store.deleteBot(botId, new Set(failed));
      skillHomes.invalidateBot(botId);
      clearUnboundRoles(botId);
      state.remove(botId);
      publish();
      return { unassignedConversations: threadIds.length };
    })),
    visibility_set: ({ botId, hiddenUntilActivity }) => serial(botId, async () => {
      const bot = store.require(botId); const next = store.save({ ...bot, hiddenUntilActivity, hiddenAt: hiddenUntilActivity ? Date.now() : null, updatedAt: nextTimestamp(bot.updatedAt) }); publish(); return present(next);
    }),
    main_set: ({ botId, threadId }) => setMain(botId, threadId),
    conversation_create: ({ botId, request, makeMain }) => createConversation(botId, request, { makeMain }),
    conversation_fork: async ({ botId, sourceThreadId, request }) => serial(botId, async () => {
      routines.assertNotPaused(botId);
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
      roles.delete(threadId);
      clearUnboundRoles();
      // Nesting a chat under a bot conversation is a deliberate placement: keep it listed.
      if (await subagentOf({ id: threadId, parentThreadId })) store.setSubagentVisible(threadId, true);
      publish();
      return { ok: true } as const;
    }),
    subagent_visibility_set: ({ threadId, visible }) => serial("registry", async () => {
      if (visible) {
        const thread = await bb.sdk.threads.get({ threadId });
        if (!await subagentOf(thread)) throw new Error("Only a bot's background threads can be shown or hidden.");
      }
      store.setSubagentVisible(threadId, visible);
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
    plugin_message_labels: async ({ keys }) => Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await messageLabels.label(key)] as const))),
    thread_bot_prompt: threadBotPrompt,
    // The user's explicit choice in the thread header or Info tab. Unlike drag/dialog
    // assignment it may move a conversation between bots or detach it ("No bot"); the
    // conversation's descendants in the old bot move with it.
    conversation_set_bot: async ({ threadId, botId }) => { const { ok, threadIds } = await setConversationBot(threadId, botId); return { ok, threadIds }; },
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
      if (assigned.changed) {
        roles.delete(threadId);
        clearUnboundRoles();
        publish();
      }
      return { ok: true } as const;
    })),
    state_read: ({ botId, file }) => serial(botId, async () => state.read(await state.prepare(botId), file)),
    state_update: ({ botId, file, content, expectedSha256 }) => serial(botId, async () => { await state.prepare(botId); return state.update(botId, file, content, expectedSha256); }),
    state_apply: ({ botId, change }) => applyBotState(botId, change),
    sidebar_toggle: () => toggleThreadList(bb.sdk.system.uiPreferences),
    routines_list: ({ botId }) => routines.listRoutines(botId),
    routine_create: (input) => routines.createRoutine(input),
    routine_update: (input) => routines.updateRoutine(input),
    routine_delete: ({ botId, automationId }) => routines.deleteRoutine(botId, automationId),
    routine_set_quiet: ({ botId, automationId, quietEnabled }) => routines.setRoutineQuiet(botId, automationId, quietEnabled),
    routine_set_enabled: ({ botId, automationId, enabled }) => routines.setRoutineEnabled(botId, automationId, enabled),
    routine_run_now: ({ botId, automationId }) => routines.runNow(botId, automationId),
    routine_runs: async ({ botId, automationId, limit }) => routines.runs(botId, automationId, limit),
    check_backs_list: async ({ threadId }) => routines.listCheckBacks(threadId),
    check_back_cancel: ({ id }) => routines.cancelCheckBack(id),
    pause_set: ({ scope, targetId, paused }) => routines.setPause(scope, targetId, paused),
    pause_state: async () => routines.pauseState(),
    // Wave 5: the Memory panel. Every write is checked against the hash the person read.
    memory_overview: async ({ botId }) => { store.require(botId); return memoryPanel.overview(botId); },
    memory_file_read: async ({ botId, path }) => { store.require(botId); return memoryPanel.read(botId, path); },
    memory_file_write: async ({ botId, path, text, expectedHash }) => { store.require(botId); return memoryPanel.write(botId, path, text, expectedHash); },
    memory_file_delete: async ({ botId, path, expectedHash }) => { store.require(botId); return memoryPanel.remove(botId, path, expectedHash); },
    memory_journal_list: async ({ botId, path, limit }) => { store.require(botId); return memoryPanel.journal(botId, path, limit ?? 50); },
    memory_journal_undo: async ({ botId, entryId }) => { store.require(botId); return memoryPanel.undo(botId, entryId); },
    memory_journal_restore: async ({ botId, entryId, expectedHash }) => { store.require(botId); return memoryPanel.restore(botId, entryId, expectedHash); },
    // Wave 5: the bot menu.
    bot_pin_set: ({ botId, pinned }) => serial("registry", async () => {
      if (store.setPinned(botId, pinned)) publish();
      return { pinnedBotIds: store.pins() };
    }),
    bot_section_set: ({ botId, sectionId }) => serial("registry", () => serial(botId, async () => {
      validateSection(sectionId);
      const bot = store.require(botId);
      if (bot.sectionId === sectionId) return present(bot);
      // Last in the section it joins: the order is global, so after every other bot.
      const order = Math.max(-1, ...store.list().map((entry) => entry.order)) + 1;
      const pausedBefore = new Set(routines.pauseState().pausedBotIds);
      const next = store.save({ ...bot, sectionId, order, updatedAt: nextTimestamp(bot.updatedAt) });
      publish();
      // Moving the bot into a paused section pauses it; out of one, resumes it (Wave 3).
      await routines.afterSectionChange([botId], pausedBefore).catch((error) => bb.log.warn(`Pause after a section move failed: ${error instanceof Error ? error.message : String(error)}`));
      return present(next);
    })),
    /**
     * A new bot with the source's persona, harness, model and section: never its memory, journal, settings,
     * conversations or projects. Its private folder starts empty.
     */
    bot_duplicate: ({ botId }) => serial("registry", async () => {
      const source = store.require(botId);
      const id = `bot_${randomUUID().replaceAll("-", "")}`;
      const name = `${source.name.slice(0, 115)} copy`;
      const copy: BotMetadata = {
        id, name, role: source.role, hostId: source.hostId, stateReady: true, legacyHomeProjectId: null, avatar: source.avatar, sectionId: source.sectionId,
        linkedProjectIds: [], soul: source.soul, agents: "", memory: "", settings: {}, stateHashes: { ...EMPTY_HASHES }, order: Math.max(-1, ...store.list().map((entry) => entry.order)) + 1,
        mainThreadId: null, hiddenUntilActivity: false, hiddenAt: null, updatedAt: Date.now(), legacyProjectId: null,
        ...(source.launchPreset !== undefined ? { launchPreset: source.launchPreset } : {}),
        ...(source.fallback !== undefined ? { fallback: source.fallback } : {}),
        ...(source.skillIds !== undefined ? { skillIds: [...source.skillIds] } : {}),
        ...(source.favoriteModels?.length ? { favoriteModels: [...source.favoriteModels] } : {}),
        ...(source.preferSwitchableProvider ? { preferSwitchableProvider: true } : {}),
      };
      store.saveWithProjects(copy, []);
      const ready = await serial(id, () => state.prepare(id));
      publish();
      return present(ready);
    }),
    /** Branch conversation: a native fork of the bot's conversation, in its environment, with no new message. */
    conversation_branch: async ({ botId, threadId }) => serial(botId, async () => {
      store.require(botId);
      const source = await bb.sdk.threads.get({ threadId });
      if (source.archivedAt !== null || source.deletedAt !== null) throw new Error("The source conversation is archived or deleted.");
      if ((await conversationBot(threadId)) !== botId) throw new Error("The source conversation does not belong to this bot.");
      if (!source.environmentId) throw new Error("This conversation has no environment to branch from yet. Send it a message first.");
      const thread = await bb.sdk.threads.fork({ sourceThreadId: threadId, environment: { type: "reuse", environmentId: source.environmentId } });
      // Recorded before the bind, so the role the bind's refresh reads is already "conversation": the branch gets the
      // bot's full runtime (SOUL, memory, the state tools), not an agent's skills. Its transcript is the source
      // segment's, which BB copies; earlier segments stay with the source conversation, as a harness handoff summary
      // inside that transcript where one happened.
      store.recordBranch(thread.id, botId, threadId);
      store.bind(thread.id, botId);
      await refreshRole(thread.id);
      publish();
      return { threadId: thread.id };
    }),
    // Wave 5: the Team panel.
    ...teamHandlers,
    raises_mark_seen: async ({ botId }) => { store.require(botId); return raises.markSeen(botId); },
    raises_conversation_opened: ({ threadId, openedAt }) => raises.conversationOpened(threadId, openedAt),
    bot_decisions_list: async ({ threadId }) => {
      const { botId, decisions } = await raises.openForThread(threadId);
      return { botId, decisions: decisions.map(({ id, taskKey, lane, question, context, options, recommendation, raisedAt, answeredAt }) => ({ id, taskKey, lane, question, context, options, recommendation, createdAt: raisedAt, answeredAt })) };
    },
    bot_decisions_answer: ({ threadId, answers }) => raises.answer(threadId, answers),
  });
}
