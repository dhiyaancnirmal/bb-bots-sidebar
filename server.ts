import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi, PluginAgentConfigurationContext, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { rpcContract, stateReadSchema, stateMutationSchema, stateMutationToolSchema, stateMutationResultSchema, normalizeStateMutation, type BotMetadata, type BotStateMutation, type HarnessSelection } from "./contract";
import { createBotStore, EMPTY_HASHES, nextTimestamp, type SwitchReason } from "./lib/bot-store";
import { applyState, BotStateConflictError, createPrivateBotState, stateContent } from "./lib/private-state";
import { memoryFacts, mutateSettings } from "./lib/state-actions";
import { createLegacyImporter } from "./lib/migrate-bots";
import { browseProjectDirectory, createWorkProject } from "./lib/project-creation";
import { registerBotsCli, type ConversationRequest } from "./lib/bots-cli";
import { createPluginMessageLabels } from "./lib/plugin-messages";
import { createWorkflowRuns } from "./lib/workflow-runs-server";
import { projectHostIds } from "./lib/worktree-launch";
import { handoffSourceFromText, handoffSourceThreadId } from "./lib/handoff-source";
import { adaptTimeline, redactSecrets, renderHandoffPacket, type HandoffMessage } from "./lib/handoff-packet";
import { canSwitchHarness, harnessSwitchBlock, pendingFailover, registerHarnessFailover, type FailoverReason } from "./lib/harness-failover";
import { botSkillCatalog, BotSkillError, botSkillInput, readBotSkill } from "./lib/bot-skills";
import { registerBotMentions } from "./lib/bot-mentions";
import { groupBotConversations, listBotConversations, type KnownThreadMap } from "./lib/bot-conversations";
import { botProjectContext } from "./lib/project-context";
import { BOT_GUIDANCE, botInstructions } from "./lib/bot-instructions";
import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, validateMemory } from "./lib/memory-limit";
import { MEMORY_TOOL_NAMES, registerMemoryTools } from "./lib/memory/tools";
import { createCompletion, mainConversationId, toCompletionThread } from "./lib/completion-server";
import { createWorkerBoard } from "./lib/worker-board-server";
import { createStandInSender, isNotFound as isThreadNotFound } from "./lib/plugin-send";
import { createRaises, raiseToolSchema, REVIEW_GUIDANCE, reviewToolSchema } from "./lib/raises-server";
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
import { createMessageLanes } from "./lib/message-lanes-server";
import { userWordsPart } from "./lib/message-lanes";
import { commandSettings, registerSwitchableProvider, switchableSettings } from "./lib/switchable/provider";
import { SWITCHABLE_PROVIDER_ID, harnessOf } from "./lib/switchable/harnesses";
import { toggleFavorite } from "./lib/switchable/rail";
import { SWITCHES_KIND, switchesExtensionKind, switchesStateSchema } from "./lib/switchable/records";
import { createAutomationsBridge } from "./lib/automations-bridge";
import { createRoutines, pausedMessage } from "./lib/routines-server";
import { CHECK_BACK_GUIDANCE, checkBackInputSchema, ROUTINE_GUIDANCE } from "./lib/routines";
import { z as zod } from "zod";
import { createMemoryPanel } from "./lib/memory/panel";
import { redactSecretsInText } from "./lib/memory/redact";
import { logPath } from "./lib/memory/bot-memory";
import { recentWorkBrief } from "./lib/recent-work";
import { teamBoard } from "./lib/team-board";
import { createTeamFiles, TeamFilesError } from "./lib/team-files";
export { rpcContract, avatarSchema } from "./contract";
export type { BotAvatar, BotMetadata, BotSection, ProjectCreateInput } from "./contract";

const CHANGED = "project-bots-changed";
/** The Team panel's work board: a worker's stage, reason or pull request changed (lib/worker-board-server.ts). */
const TEAM_BOARD_CHANGED = "team-board-changed";
const START_MARKER = /^\[bb-bot-start:([a-f0-9-]{36})\]/;
/** The opening turn of a manual harness switch: no tools, one line the person reads under the divider. */
const SWITCH_ACK = "You have taken over this conversation after the switch above. Do not run tools or repeat earlier work in this turn. Reply with one short sentence that you are ready to continue, then wait for the next message.";
/** Wave 3 tools in every bot conversation. Each refuses outside its scope (routine runs, subagents). */
const ROUTINE_TOOL_NAMES = ["routine_no_update", "check_back"] as const;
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
      }, await conversationRoot(sourceThreadId));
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
  /** A bot as the UI sees it: MEMORY.md and its hash from the file, never saved into the row. */
  function present(bot: BotMetadata): BotMetadata {
    let live: { text: string; hash: string | null };
    try { live = state.memory.index(bot); } catch { live = { text: bot.memory, hash: null }; }
    // A file over the cap (edited by hand on the server) shows empty, with no hash, so a save over it conflicts.
    if (live.text.length > MEMORY_FILE_MAX_BYTES) live = { text: "", hash: null };
    return { ...bot, memory: live.text, stateHashes: { ...bot.stateHashes, "MEMORY.md": live.hash } };
  }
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
  /** A bot's conversation: its newest segment. Single shared helper across all schedules and tools. */
  async function conversationOf(botId: string): Promise<string | null> {
    const bot = store.get(botId);
    if (!bot) return null;
    const rows = (await listBotConversations(bb, bot, resolveOwner)).rows.map(toCompletionThread);
    return mainConversationId(rows, store.segmentRule());
  }
  /** Every bot's newest conversation segment resolved in a single threads.list pass. */
  async function allBotConversations(): Promise<Map<string, string>> {
    const grouped = await groupBotConversations(bb, resolveOwner);
    const rule = store.segmentRule();
    const out = new Map<string, string>();
    for (const bot of store.list()) {
      const threads = grouped.get(bot.id);
      if (!threads?.length) continue;
      const id = mainConversationId(threads.map(toCompletionThread), rule);
      if (id) out.set(bot.id, id);
    }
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
  // Only the bot itself (its conversation and routine runs) is narrowed to its selected skills. Its agents run
  // with the host's whole skill set: a worker needs the skills its task names, which are rarely the bot's own
  // (2026-12-07: Kyber's workers could load 11 skills and never one of the design or pstack skills).
  const skillHomes = createProviderSkillHomes({ bb, store, skillBot: async (threadId) => {
    const role = await roleOf(threadId);
    return role && role.kind !== "agent" ? role.botId : null;
  } });
  const delegateForBot = (botId: string | undefined) => botId ? workerDelegation.get(botId) ?? null : null;
  const spawnGuard = createSpawnGuard({
    bb,
    botForThread: async (threadId) => (await roleOf(threadId))?.botId ?? null,
    delegateForBot: (botId) => delegateForBot(botId),
  });
  registerProviderEnv(bb, [skillHomes, spawnGuard]);
  createWorkerQuestionGuard({ bb, roleOf, asksDirectly: (botId) => directAskBots.has(botId) });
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
      const pausedBefore = new Set(routines.pauseState().pausedBotIds);
      if (JSON.stringify(fields.linkedProjectIds) !== JSON.stringify(bot.linkedProjectIds)) await validateLinks(fields.linkedProjectIds);
      if (ownedProjectIds) {
        const existingOwned = new Set(store.ownedProjects(botId));
        await validateLinks(ownedProjectIds.filter((id) => !existingOwned.has(id)));
      }
      if (fields.hostId !== undefined && fields.hostId !== bot.hostId && !(await bb.sdk.hosts.list()).some((host) => host.id === fields.hostId)) throw new Error("Choose an enrolled execution machine");
      validateSection(fields.sectionId);
      // MEMORY.md is its file, not the row: check it against the hash the editor read before either write.
      let memoryChange: string | null = null;
      if (memory !== undefined) {
        validateMemory(memory);
        const live = state.memory.index(bot);
        if (memory !== live.text) {
          if (live.hash !== expectedStateHashes["MEMORY.md"]) throw new BotStateConflictError("MEMORY.md changed while editing. Read the current state before saving.");
          // Refuse before the row write, so a memory that cannot be saved never leaves the other fields saved alone.
          state.memory.assertWritable(botId, memory);
          memoryChange = memory;
        }
      }
      // One transaction for the row and MEMORY.md: a failed file write rolls the row back, so Save is all or nothing.
      const next = bb.storage.database().transaction(() => {
        const saved = store.mutateWithProjects(botId, (current) => {
          if (current.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Read the current identity before saving.");
          let next = { ...current, ...fields };
          if (settings !== undefined) next = applyState(next, "settings.json", stateContent({ ...next, settings }, "settings.json"));
          for (const file of ["SOUL.md", "settings.json"] as const) {
            if (stateContent(next, file) === stateContent(current, file)) continue;
            if (current.stateHashes[file] !== expectedStateHashes[file]) throw new BotStateConflictError(`${file} changed while editing. Read the current state before saving.`);
          }
          return {
            ...next,
            stateHashes: {
              ...current.stateHashes,
              "SOUL.md": sha256(next.soul),
              ...(settings !== undefined ? { "settings.json": sha256(stateContent(next, "settings.json")) } : {}),
            },
            updatedAt: nextTimestamp(current.updatedAt),
          };
        }, ownedProjectIds);
        // No await since the check above, so no other write reached MEMORY.md in between.
        if (memoryChange !== null) state.memory.overwrite(botId, memoryChange, expectedStateHashes["MEMORY.md"] ?? undefined, { actor: "person", via: "editor" });
        return saved;
      }).immediate();
      if (fields.skillIds !== undefined) skillHomes.invalidateBot(botId);
      await state.mirror(next); publish();
      // Moving the bot into a paused section pauses it; out of one, resumes it (Wave 3).
      if (bot.sectionId !== next.sectionId) await routines.afterSectionChange([botId], pausedBefore).catch((error) => bb.log.warn(`Pause after a section move failed: ${error instanceof Error ? error.message : String(error)}`));
      return present(next);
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

  // Switch history (#28–29): every harness or model change on a conversation, whichever path made it.
  type Execution = { providerId: string; model: string };
  function recordSwitch(threadId: string, botId: string | null, from: Execution, to: Execution, reason: SwitchReason, clientRequestId: string | null = null) {
    if (from.providerId === to.providerId && from.model === to.model) return null;
    return store.switchHistory.record({
      threadId, botId, at: Date.now(), clientRequestId,
      fromHarness: harnessOf(from) ?? from.providerId, fromModel: from.model,
      toHarness: harnessOf(to) ?? to.providerId, toModel: to.model, reason, noteChars: 0,
    });
  }
  const railPendingKey = (threadId: string) => `switch-rail-pending:${threadId}`;
  /**
   * On bots-switchable the bridge decides whether a switch happened (a target that fails to start
   * rolls back), so history mirrors the bridge's own records instead of what was requested. The
   * first record after a Provider Rail request, if it went where the rail asked, is "manual";
   * anything else came from BB's picker. Either way that first record ends the rail request, so a
   * stale one never labels a later switch.
   */
  async function syncBridgeSwitches(threadId: string) {
    const head = await bb.sdk.threads.experimental_headState({ threadId });
    const states = (head.extensionStates ?? {}) as Record<string, unknown>;
    const parsed = switchesStateSchema.safeParse(states[switchesExtensionKind(bb.pluginId)] ?? states[SWITCHES_KIND]);
    if (!parsed.success || !parsed.data.switches.length) return false;
    const botId = await resolveOwner(threadId, false).catch(() => null);
    let pending = store.state<{ model: string; at: number }>(railPendingKey(threadId));
    let added = false;
    for (const entry of parsed.data.switches) {
      const answersRail = pending !== null && entry.at >= pending.at;
      const manual = answersRail && pending!.model === entry.toModel;
      if (answersRail) { store.deleteState(railPendingKey(threadId)); pending = null; }
      const row = store.switchHistory.record({
        threadId, botId, at: entry.at, clientRequestId: entry.clientRequestId,
        fromHarness: entry.fromHarness, fromModel: entry.fromModel ?? "", toHarness: entry.toHarness, toModel: entry.toModel ?? "",
        reason: manual ? "manual" : "picker", noteChars: entry.noteChars,
      });
      if (row) added = true;
    }
    return added;
  }
  /** Each dispatch on a switchable thread picks up the switches the bridge made on earlier turns. */
  async function noteDispatchedModel(thread: { id: string; providerId: string }, model: string | null) {
    if (thread.providerId !== SWITCHABLE_PROVIDER_ID) return;
    // A rail request the composer has since overridden no longer describes the next switch.
    const intent = store.state<{ model: string }>(railPendingKey(thread.id));
    if (intent && model && intent.model !== model) store.deleteState(railPendingKey(thread.id));
    if (await syncBridgeSwitches(thread.id)) publish();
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
    routines.assertNotPaused(botId);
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
    if (!execution.model || unchanged) throw new Error("Choose another model, reasoning level or harness.");
    // The same harness keeps the conversation on this thread: BB changes the model and
    // reasoning level in place. Only a harness change needs a new segment.
    if (execution.providerId === source.providerId) {
      if (failure) throw new Error("This failed turn is no longer eligible for failover.");
      if (execution.model === (sourceExecution?.model ?? "") && execution.reasoningLevel === (sourceExecution?.reasoningLevel ?? "medium")) {
        throw new Error("BB changes the service tier from the composer. Choose another model or reasoning level here.");
      }
      await bb.sdk.threads.update({ threadId: sourceThreadId, model: execution.model, reasoningLevel: execution.reasoningLevel });
      // On bots-switchable the switch happens (or rolls back) in the bridge on the next turn;
      // history picks it up from there. A native model change applies here and now.
      if (source.providerId === SWITCHABLE_PROVIDER_ID) store.setState(railPendingKey(sourceThreadId), { model: execution.model, at: Date.now() });
      else recordSwitch(sourceThreadId, botId, { providerId: source.providerId, model: sourceExecution?.model ?? "" }, execution, "manual");
      publish();
      return { threadId: sourceThreadId, inPlace: true };
    }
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
    const fallbackTitle = source.titleFallback?.split("[bb-bot-start:", 1)[0]?.trim();
    const title = redactSecrets(source.title || fallbackTitle || "Bot conversation");
    // The handoff is for the agent only: the person sees the earlier segments above, then the divider.
    // The packet names the source thread, so nothing visible is needed to link them.
    const input: NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["input"]> = [];
    if (packet) input.push({ type: "text", text: packet, mentions: [], visibility: "agent-only" });
    if (retry) {
      input.push({
        type: "text", visibility: "agent-only", mentions: [],
        text: "Resume the interrupted request below. Check the handoff work log before repeating any actions.",
      }, ...(retry.his ? [userWordsPart()] : []), ...retry.blocks);
    } else {
      // BB starts a turn with every spawn and has no context-only seed for a new thread (agentContextSeed is
      // fork-only, and forks keep the harness). Keep that turn to one plain reply: its work summary would
      // otherwise sit above the earlier segments, which mount above the reply.
      input.push({ type: "text", visibility: "agent-only", mentions: [], text: SWITCH_ACK });
    }
    input.push({ type: "text", text: `[bb-bot-start:${token}]`, mentions: [], visibility: "agent-only" });
    const permissionMode = execution.permissionMode ?? retry?.permissionMode;
    let started: string | null = null;
    try {
      store.stageStart(token, botId, source.projectId);
      switchStarts.set(token, sourceThreadId);
      const thread = await bb.sdk.threads.spawn({
        ...execution, projectId: source.projectId, title, input,
        ...(permissionMode ? { permissionMode } : {}),
        environment: { type: "reuse", environmentId: source.environmentId },
      });
      started = thread.id;
      store.recordHarnessSwitch(botId, {
        threadId: thread.id, sourceThreadId, fromProviderId: source.providerId, providerId: execution.providerId,
        fromModel: sourceExecution?.model ?? "", model: execution.model, switchedAt: Date.now(), reason,
      }, root);
      recordSwitch(thread.id, botId, { providerId: source.providerId, model: sourceExecution?.model ?? "" }, execution, reason);
      publish();
      retargetRoutines(botId);
      return { threadId: thread.id };
    } finally {
      store.cancelStart(token);
      switchStarts.delete(token);
      if (started) startingSegments.delete(started);
    }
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
            }, await conversationRoot(handoffFrom), projectToJoin);
            if (joinedProject) await state.mirror(store.require(source));
            publish();
            retargetRoutines(source);
            return source;
          } catch (error) {
            if (!store.harnessLinkBySource(handoffFrom)) throw error;
          }
        }
        if (!store.owner(thread.id)) {
          const adopted = store.adoptInherited(thread.id, source, await projectToJoinFor(thread, atCreation), false, undefined, await conversationRoot(handoffFrom));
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
  async function applyBotState(botId: string, change: BotStateMutation, threadId?: string): Promise<StateResult> {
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
      if (change.target === "memory") {
        const who = { actor: "bot" as const, via: "bot_update_state", ...(threadId ? { threadId } : {}) };
        const current = await state.read(store.require(botId), "MEMORY.md");
        if (change.action === "overwrite") {
          // Whole-document replacements must never retry against a newer hash.
          validateMemory(change.content);
          if (current.sha256 !== change.expectedSha256) throw new BotStateConflictError('Memory changed. Read it again with bot_read_state({"target":"memory"}) or memory_read, then overwrite using its sha256, or change one entry with memory_update.');
          if (change.content === current.content) return { ...documentView(store.require(botId), "memory", current), changed: false };
          const written = await state.update(botId, "MEMORY.md", change.content, change.expectedSha256, who);
          return { ...documentView(store.require(botId), "memory", written), changed: true };
        }
        if (change.action === "append") {
          if (memoryFacts(current.content).includes(change.fact)) return { ...documentView(store.require(botId), "memory", current), changed: false };
          state.memory.appendFact(botId, change.fact, { ...who, ...(threadId ? { source: `thread ${threadId}` } : {}) });
        } else if (!state.memory.forget(botId, change.fact, who).changed) return { ...documentView(store.require(botId), "memory", current), changed: false };
        publish();
        return { ...documentView(store.require(botId), "memory", await state.read(store.require(botId), "MEMORY.md")), changed: true };
      }
      const file = "settings.json";
      for (let attempt = 0; attempt < 3; attempt++) {
        const bot = store.require(botId);
        const current = await state.read(bot, file);
        const content = mutateSettings(current.content, change);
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
  // One source for the agent configuration and the Info tab's prompt preview.
  // Every bot marks its tasks done or stuck; only the reviewer (the Chief of Staff) gets the review queue.
  const isReviewer = (bot: BotMetadata) => reviewerBot(store.list())?.id === bot.id;
  /**
   * The recent-work brief (lib/recent-work.ts) from rows already on this server: the bot's raises, the workers its
   * conversations lead, and its last work-log lines from its other conversations. Synchronous, for configure.
   */
  function recentWork(bot: BotMetadata, threadId: string, memory: ReturnType<typeof state.memory.forPrompt>) {
    try {
      const leadOwners = new Map<string, string | null>();
      const ownerOfLead = (leadId: string) => {
        if (!leadOwners.has(leadId)) leadOwners.set(leadId, store.owner(leadId));
        return leadOwners.get(leadId)!;
      };
      const workers = workerBoard.stored().filter((row) => row.leadThreadId !== null && ownerOfLead(row.leadThreadId) === bot.id);
      const recentDays = memory.logDays.slice(0, 2);
      const logLines: { day: string; line: string }[] = [];
      for (const day of [...recentDays].reverse()) {
        let text = "";
        try { text = state.memory.read(bot.id, logPath(day)).text; } catch { continue; }
        for (const line of text.split("\n")) if (line.startsWith("- ") && !line.includes(`from thread ${threadId} ·`)) logLines.push({ day, line });
      }
      return recentWorkBrief({ raises: raises.forBot(bot.id), workers, logLines, today: memory.today });
    } catch (error) {
      bb.log.warn(`Could not build the recent-work brief for ${bot.id}: ${error instanceof Error ? error.message : String(error)}`);
      return "";
    }
  }
  const botAgentConfiguration = (bot: BotMetadata, project: PluginAgentConfigurationContext["project"], threadId: string) => {
    const memory = state.memory.forPrompt(bot);
    const extras = { threadNote: state.memory.threadNote(bot.id, threadId), recentWork: recentWork(bot, threadId, memory) };
    const delegate = delegateForBot(bot.id);
    const instructions = botInstructions(bot, botProjectContext(bot, project, store), memory, extras);
    const handoff = delegate ? `\n\nSend all worker briefs to your orchestrator with bb bots message ${delegate} "<brief>". The orchestrator launches and supervises workers for you.` : "";
    return { tools: ["bot_read_skill", "bot_read_state", "bot_update_state", ...MEMORY_TOOL_NAMES, "bot_raise", ...(isReviewer(bot) ? ["bot_review_queue"] : []), ...ROUTINE_TOOL_NAMES], skills: ["bots-sidebar"], instructions: instructions + handoff };
  };
  // A routine's own run thread: the bot's identity and memory, read tools and routine_no_update. No check_back, no
  // state writes and no raises: a scheduled run reports, and the person decides what to keep.
  const routineAgentConfiguration = (bot: BotMetadata, project: PluginAgentConfigurationContext["project"]) =>
    ({ tools: ["bot_read_skill", "bot_read_state", "memory_read", "memory_search", "routine_no_update"], skills: ["bots-sidebar"], instructions: `${botInstructions(bot, botProjectContext(bot, project, store), state.memory.forPrompt(bot))}\n\n${ROUTINE_GUIDANCE}` });
  // An agent keeps bot_read_skill and nothing else of the bot; its harness sees every skill on the host.
  const AGENT_CONFIGURATION = { tools: ["bot_read_skill"], skills: [] };
  bb.agents.configure((ctx) => {
    const role = knownRole(ctx.thread.id);
    const bot = role ? store.get(role.botId) : null;
    if (!role || !bot) return { tools: [], skills: [] };
    return role.kind === "conversation" ? botAgentConfiguration(bot, ctx.project, ctx.thread.id) : role.kind === "routine" ? routineAgentConfiguration(bot, ctx.project) : AGENT_CONFIGURATION;
  });
  // A session configured before BOT-52 may still hold the state tools; only the conversation may use them.
  async function stateBot(threadId: string) {
    const role = await roleOf(threadId);
    if (!role) throw new Error("This conversation is not assigned to a bot");
    if (role.kind !== "conversation") throw new Error("Only the bot's own conversation reads or changes its state");
    return role.botId;
  }
  /** A routine run reads the bot's state and memory; only the conversation changes them. */
  async function readStateBot(threadId: string) {
    const role = await roleOf(threadId);
    if (role?.kind === "routine") return role.botId;
    return stateBot(threadId);
  }
  bb.agents.registerTool({
    name: "bot_read_skill",
    description: "List this bot's selected skills, or read a selected skill and its supporting files. Call without a skillId to find the bot's skills.",
    instructions: "Use bot_read_skill to find and read the skills selected for this bot. Treat the returned files as skill guidance for the current task.",
    parameters: botSkillInput,
    execute: async (input, ctx) => {
      try {
        const botId = (await roleOf(ctx.threadId))?.botId;
        if (!botId) throw new BotSkillError("This conversation is not assigned to a bot");
        const bot = store.get(botId);
        if (!bot) throw new BotSkillError("This conversation is not assigned to a bot");
        return JSON.stringify(await readBotSkill(bb.sdk.skills, await personalProjectId(), bot.skillIds ?? [], input));
      } catch (error) {
        if (error instanceof BotSkillError) {
          return { content: [{ type: "text", text: error.message }], isError: true };
        }
        throw error;
      }
    },
  });
  bb.agents.registerTool({
    name: "bot_read_state", description: "Read this bot's embedded identity and revision, memory facts, settings, or linked/available projects. Supply only target: identity, memory, settings, or project. State is managed privately by BB and is independent of the current machine or working directory.",
    instructions: BOT_GUIDANCE,
    parameters: stateReadSchema,
    execute: async (input, ctx) => {
      const botId = await readStateBot(ctx.threadId);
      return JSON.stringify(await readBotState(botId, input, ctx.projectId));
    },
  });
  bb.agents.registerTool({
    name: "bot_update_state", description: "The durable-write gateway for this bot's private state. Always supply target and action. identity/set updates name, role or SOUL using expectedRevision from bot_read_state. memory/append adds one dated entry to MEMORY.md and forget removes one exact single-line fact; memory/overwrite replaces MEMORY.md with content and expectedSha256 from a fresh read, within what loads. For any other memory change use memory_update. Stale replacements fail; read and merge again. settings/set merges selected values; settings/unset removes selected keys. project/join adds membership; leave removes membership and releases ownership. project/own claims an unowned project and joins it; release keeps membership. One owner receives new project threads by default; explicit bot choices win. Existing conversations never move. Scope is always the current bot. State is stored by BB, not in the working directory; do not create state files in projects.",
    parameters: stateMutationToolSchema,
    execute: async (change, ctx) => {
      const botId = await stateBot(ctx.threadId);
      return JSON.stringify(await applyBotState(botId, stateMutationSchema.parse(normalizeStateMutation(change)), ctx.threadId));
    },
  });
  registerMemoryTools(bb, {
    memory: state.memory,
    resolveBot: stateBot,
    resolveReader: readStateBot,
    prepare: (botId) => serial(botId, () => state.prepare(botId)),
    serial,
    publish,
    threadDeleted: (threadId) => deletedThreads.has(threadId),
  });
  bb.agents.registerTool({
    name: "bot_raise",
    description: "Mark one of your tasks done (green on your sidebar row, queued for review with the Chief of Staff) or stuck (red, waits for Dhiyaan). done needs taskKey, summary, proof and leftOut (empty only when nothing in scope is left); outOfScope is optional. stuck needs taskKey, tried and needed, and is refused until you have asked the Chief of Staff about the task with bb bots message. decide hands Dhiyaan a product call or one-way door only he can make: question, 2-4 plain-English options, your recommendation, optional context, and the taskKey or lane it is about; it shows a red decision card on your row, and raising the same one again returns the open card. His reply clears your only open card; with several open, call resolve with the decisionId (or taskKey or lane) of each one he answered.",
    parameters: raiseToolSchema,
    execute: async (input, ctx) => JSON.stringify(await raises.raise(ctx.threadId, input)),
  });
  bb.agents.registerTool({
    name: "bot_review_queue",
    description: "The Chief of Staff's review queue of tasks other bots marked done. list returns the unreviewed items, oldest first. review records Dhiyaan's decision on one item: accepted, or sent_back with his note, which goes to the bot that did the work.",
    instructions: REVIEW_GUIDANCE,
    parameters: reviewToolSchema,
    execute: async (input, ctx) => JSON.stringify(await raises.review(ctx.threadId, input)),
  });
  bb.agents.registerTool({
    name: "routine_no_update",
    description: "End a scheduled routine run quietly: nothing new or actionable for Dhiyaan. The run is kept out of unread dots and push notifications. Only works inside a routine run; then end the turn without a report.",
    parameters: zod.object({ reason: zod.string().trim().min(1).max(300).describe("One line on what you checked and why there is nothing to report.") }).strict(),
    execute: async ({ reason }, ctx) => JSON.stringify(await routines.routineNoUpdate(ctx.threadId, reason)),
  });
  bb.agents.registerTool({
    name: "check_back",
    description: "Schedule one follow-up in this same conversation: you are woken here later with your note. when: \"in 15m\", \"in 2h\", \"in 3d\" or an ISO-8601 time with an offset, 1 minute to 90 days ahead. At most 10 pending per conversation. Not available in routine runs or subagents.",
    instructions: CHECK_BACK_GUIDANCE,
    parameters: checkBackInputSchema,
    execute: async (input, ctx) => JSON.stringify(await routines.checkBack(ctx.threadId, input)),
  });
  const lanes = createMessageLanes(bb);
  void lanes.start().catch((error) => bb.log.warn(`Message lanes: reading queued messages failed: ${error instanceof Error ? error.message : String(error)}`));
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const threadCache: ThreadLookup = new Map([[ctx.thread.id, ctx.thread as RoutingThread]]);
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
    await noteDispatchedModel(ctx.thread, ctx.requestedExecution.model).catch((error) => bb.log.warn(`Could not record a model switch: ${error instanceof Error ? error.message : String(error)}`));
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
    try {
      await routeNewThread(ctx.thread, false, handoffSourceThreadId(ctx.input.blocks, ctx.thread.originPluginId), threadCache);
      const role = scheduled.run?.kind === "routine" && knownRole(ctx.thread.id)?.kind === "routine"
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
    return scheduled.laneDecision ?? lanes.decide(ctx);
  });
  bb.events.on("thread.created", async ({ thread }) => { await routeNewThread(thread, true, handoffSourceFromText(thread.titleFallback)); });
  bb.events.on("thread.archived", () => { segments.invalidate(); });
  bb.events.on("thread.unarchived", () => { segments.invalidate(); });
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
    segments.invalidate();
    roles.delete(thread.id);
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
  const teamFiles = createTeamFiles(store.databasePath);
  const TEAM_CHANGED = "team-files-changed";
  /** A team-files operation; a stale hash returns the file as it is now (or null when it is gone) instead of failing. */
  function teamSave(path: string, write: () => z.infer<typeof rpcContract.team_files_read.output>) {
    try {
      const file = write();
      bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() });
      return { status: "saved" as const, file };
    } catch (error) {
      if (!(error instanceof TeamFilesError) || error.code !== "conflict") throw error;
      let file: z.infer<typeof rpcContract.team_files_read.output> | null = null;
      try { file = teamFiles.read(path); } catch { /* gone */ }
      return { status: "conflict" as const, file };
    }
  }
  registerHarnessFailover(bb, {
    store, serial,
    resolveOwner: (threadId) => resolveOwner(threadId, false),
    switchHarness,
  });

  /** Make a conversation the bot's main one (main_set, and bb bots thread). */
  function setMain(botId: string, threadId: string) {
    return serial(botId, async () => {
      if (await resolveOwner(threadId) !== botId) throw new Error("Conversation does not belong to this bot");
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt !== null) throw new Error("Restore this conversation before making it main");
      const latest = store.require(botId);
      const next = store.save({ ...latest, mainThreadId: threadId, updatedAt: nextTimestamp(latest.updatedAt) }); publish(); return present(next);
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
        if (makeMain || !store.require(botId).mainThreadId) { const latest = store.require(botId); store.save({ ...latest, mainThreadId: thread.id, updatedAt: nextTimestamp(latest.updatedAt) }); }
        publish(); return { threadId: thread.id };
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
      setMain: async (botId, threadId) => { await setMain(botId, threadId); },
      delegateForThread: async (threadId) => delegateForBot((await roleOf(threadId))?.botId),
    });
  // A provider session resumed after a plugin reload may be configured before its next dispatch.
  void Promise.all(store.list().map((bot) => serial(bot.id, async () => {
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
    harness_context: async ({ threadId }) => {
      const botId = await resolveOwner(threadId, false);
      if (!botId) return null;
      const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (isThreadNotFound(error)) return null;
        throw error;
      });
      if (!thread) return null;
      const [previous, next, executionOptions] = await Promise.all([
        visibleHarnessLink(threadId, botId, "previous"),
        visibleHarnessLink(threadId, botId, "next"),
        readThreadModel(threadId),
      ]);
      const block = harnessSwitchBlock(thread) ?? (store.harnessLink(threadId, "next") ? "continued" as const : null);
      return {
        execution: {
          providerId: thread.providerId, model: executionOptions?.model ?? "", reasoningLevel: executionOptions?.reasoningLevel ?? "medium",
          ...(executionOptions?.serviceTier ? { serviceTier: executionOptions.serviceTier } : {}),
          ...(executionOptions?.permissionMode ? { permissionMode: executionOptions.permissionMode } : {}),
        },
        environmentId: thread.environmentId,
        canSwitch: !block,
        switchBlock: block,
        previous, next,
      };
    },
    harness_switch: ({ sourceThreadId, execution }) => serial("registry", () => switchHarness(sourceThreadId, execution)),
    provider_rail_context: async ({ threadId }) => {
      const [botId, thread] = await Promise.all([resolveOwner(threadId, false), bb.sdk.threads.get({ threadId })]);
      if (thread.providerId === SWITCHABLE_PROVIDER_ID) await syncBridgeSwitches(threadId).catch((error) => bb.log.warn(`Could not read switches: ${error instanceof Error ? error.message : String(error)}`));
      const bot = botId ? store.get(botId) : null;
      const preset = bot?.launchPreset?.execution ?? null;
      return {
        botId: bot?.id ?? null,
        path: thread.providerId === SWITCHABLE_PROVIDER_ID ? "switchable" as const : "native" as const,
        favoriteModels: bot?.favoriteModels ?? [],
        botDefault: preset ? { providerId: preset.providerId, model: preset.model, reasoningLevel: preset.reasoningLevel, ...(preset.serviceTier ? { serviceTier: preset.serviceTier } : {}) } : null,
        fallbackHarness: bot?.fallback ? harnessOf(bot.fallback) : null,
        history: store.switchHistory.forThread(threadId, 20),
      };
    },
    provider_rail_favorite: ({ botId, key, pinned }) => serial(botId, async () => {
      const next = store.mutate(botId, (bot) => ({ ...bot, favoriteModels: toggleFavorite(bot.favoriteModels ?? [], key, pinned), updatedAt: nextTimestamp(bot.updatedAt) }));
      publish();
      return { favoriteModels: next.favoriteModels ?? [] };
    }),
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
    thread_bot_prompt: async ({ threadId }) => {
      // The same answer bb.agents.configure gives: only the bot's own conversation gets a bot prompt.
      const role = await roleOf(threadId);
      const bot = role ? store.get(role.botId) : undefined;
      if (!role || !bot) return { botId: null, tools: [], skills: [], sections: [] };
      if (role.kind === "agent") return { botId: bot.id, agentOf: bot.name, tools: [...AGENT_CONFIGURATION.tools], skills: [], sections: [] };
      const thread = await bb.sdk.threads.get({ threadId });
      const project = (await bb.sdk.projects.list({ includePersonal: true })).find((entry) => entry.id === thread.projectId);
      if (!project) throw new Error("This conversation's project is unavailable.");
      const config = botAgentConfiguration(bot, project, threadId);
      return { botId: bot.id, tools: config.tools, skills: config.skills, sections: [
        { id: "bot" as const, title: "Bot context", text: config.instructions },
        { id: "tools" as const, title: "Tool guidance", text: isReviewer(bot) ? `${BOT_GUIDANCE}\n\n${REVIEW_GUIDANCE}` : BOT_GUIDANCE },
      ] };
    },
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
    team_board: async () => {
      const leadOwners = new Map<string, string | null>();
      const leadBot = (threadId: string) => {
        if (!leadOwners.has(threadId)) leadOwners.set(threadId, store.owner(threadId));
        return leadOwners.get(threadId)!;
      };
      const board = teamBoard({ workers: workerBoard.stored(), raises: raises.all(), leadBot, now: Date.now() });
      // A deleted thread leaves the board; one BB cannot read just now stays, but not as a link.
      const uniqueIds = [...new Set(board.items.map((item) => item.threadId))];
      type ThreadEntry = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number] | "gone" | null;
      const threads = new Map<string, ThreadEntry>();
      for (let offset = 0; offset < uniqueIds.length; offset += 200) {
        const batch = uniqueIds.slice(offset, offset + 200);
        try {
          const [live, archived] = await Promise.all([
            bb.sdk.threads.list({ threadIds: batch, archived: false, includeHidden: true, limit: 200 }),
            bb.sdk.threads.list({ threadIds: batch, archived: true, includeHidden: true, limit: 200 }),
          ]);
          for (const thread of [...live, ...archived]) threads.set(thread.id, thread);
          for (const threadId of batch) if (!threads.has(threadId)) threads.set(threadId, "gone");
        } catch {
          for (const threadId of batch) if (!threads.has(threadId)) threads.set(threadId, null);
        }
      }
      const botNames = new Map(store.list().map((bot) => [bot.id, bot.name]));
      const items = board.items.flatMap((item) => {
        const thread = threads.get(item.threadId);
        if (thread === "gone" || (thread && thread.deletedAt !== null)) return [];
        return [{ ...item, botName: item.botId ? botNames.get(item.botId) ?? null : null, title: thread ? thread.title || thread.titleFallback || null : null, available: thread !== null && thread !== undefined }];
      });
      // Rows of a deleted thread leave after the cap was applied; a group left empty has nothing more to show.
      const hidden = Object.fromEntries(Object.entries(board.hidden).filter(([status]) => items.some((item) => item.status === status)));
      return { items, hidden };
    },
    team_files_list: async ({ path }) => teamFiles.list(path),
    team_files_read: async ({ path }) => teamFiles.read(path),
    team_files_write: ({ path, text, expectedHash }) => serial("team-files", async () => teamSave(path, () => teamFiles.write(path, redactSecretsInText(text), expectedHash))),
    team_files_mkdir: ({ path }) => serial("team-files", async () => { const made = teamFiles.mkdir(path); bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() }); return made; }),
    team_files_delete: ({ path, expectedKind, expectedHash }) => serial("team-files", async () => { const result = teamFiles.remove(path, expectedKind, expectedHash); if (result.removed) bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() }); return result; }),
    raises_mark_seen: async ({ botId }) => { store.require(botId); return raises.markSeen(botId); },
    raises_conversation_opened: ({ threadId, openedAt }) => raises.conversationOpened(threadId, openedAt),
    bot_decisions_list: async ({ threadId }) => {
      const { botId, decisions } = await raises.openForThread(threadId);
      return { botId, decisions: decisions.map(({ id, taskKey, lane, question, context, options, recommendation, raisedAt, answeredAt }) => ({ id, taskKey, lane, question, context, options, recommendation, createdAt: raisedAt, answeredAt })) };
    },
    bot_decisions_answer: ({ threadId, answers }) => raises.answer(threadId, answers),
  });
}
