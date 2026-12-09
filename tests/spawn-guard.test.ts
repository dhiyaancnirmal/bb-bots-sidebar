// Which threads run with the spawn guard's BB_CLI: a bot's own conversation and every agent below
// it, on every harness a bot runs on. Nothing else, and a failure never stops a bot from starting.
import { afterEach, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import { avatar, backend, PERSONAL_ID, project, request } from "./backend-fixture";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createSpawnGuard, SPAWN_GUARD_PROVIDERS } from "../lib/spawn-guard";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

const GUARD = [
  expect.objectContaining({ name: "BB_CLI", value: "/host-data/bot-bin/bb" }),
  expect.objectContaining({ name: "BB_BOT_REAL_CLI", value: "/opt/bb/host-daemon/dist/bb" }),
];
/** An agent below a bot (a worker) also gets BB_BOT_AGENT, so the wrapper keeps its plugin changes off the live server (BOT-124). */
const AGENT_GUARD = [...GUARD, expect.objectContaining({ name: "BB_BOT_AGENT", value: "1" })];

async function setup({ guard = { wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/host-daemon/dist/bb" } as { wrapper: string; realCli: string | null } | null, failGuard = false, skillIds = [] as string[] } = {}) {
  const calls: ExperimentalFakeHostRpcCall[] = [];
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      calls.push(call);
      if (call.method === "prepareSpawnGuard") {
        if (failGuard) throw new Error("daemon unavailable");
        return guard;
      }
      const input = call.input as { botId: string; skillNames: string[] };
      return { root: `/skill-homes/${input.botId}`, home: `/skill-homes/${input.botId}/home`, linkedSkills: input.skillNames, codexHome: "/home/user/.codex", claude: null };
    },
  });
  hosts.push(host);
  host.store.setState("segments_since", 1);
  host.harness.inspection.sdk.stub("skills.list", async () => ({ skills: [{ id: "skill-chief", name: "chief", description: null, filePath: "/home/user/.agents/skills/chief/SKILL.md", manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const }] }));
  const bot = await host.harness.behavior.callRpc("bot_create", { name: "Kyber", role: "Chief of Staff", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: "You are Kyber.", skillIds }) as BotMetadata;
  await host.harness.behavior.callRpc("state_apply", { botId: bot.id, change: { target: "project", action: "own", projectId: "project" } });
  const { threadId: conversation } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  const add = async (thread: ReturnType<typeof makeThreadResponse>) => {
    host.threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });
    return thread.id;
  };
  const env = (providerId: string, threadId: string | null, hostId = "host-home") => host.harness.behavior.resolveProviderEnv(providerId, { threadId, projectId: threadId ? "project" : null, hostId });
  const guardCalls = () => calls.filter((call) => call.method === "prepareSpawnGuard");
  return { host, bot, conversation, add, env, guardCalls };
}

it("points a bot conversation's BB_CLI at the wrapper on every harness a bot runs on", async () => {
  const { conversation, env, guardCalls } = await setup();
  expect(SPAWN_GUARD_PROVIDERS).toEqual([
    "claude-code", "codex", "acp-antigravity", "acp-devin", "bots-switchable",
    "pi", "acp-grok", "acp-opencode", "acp-fx", "acp-hermes-agent", "acp-omp",
  ]);
  for (const providerId of SPAWN_GUARD_PROVIDERS) expect(await env(providerId, conversation)).toEqual(GUARD);
  // One host call: the wrapper is cached per host.
  expect(guardCalls()).toHaveLength(1);
  expect(guardCalls()[0]).toMatchObject({ hostId: "host-home", input: {} });
});

it("guards every agent below the bot: children, grandchildren, forks and threads given to it", async () => {
  const { bot, conversation, add, env, host } = await setup();
  const ids = [
    await add(makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: conversation, createdAt: Date.now() + 1 })),
    await add(makeThreadResponse({ id: "worker-helper", projectId: "project", parentThreadId: "worker", createdAt: Date.now() + 1 })),
    await add(makeThreadResponse({ id: "fork", projectId: "project", sourceThreadId: conversation, status: "pending", createdAt: Date.now() + 1 })),
    await add(makeThreadResponse({ id: "picked", projectId: PERSONAL_ID, status: "idle", createdAt: Date.now() + 1 })),
  ];
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: "picked", botId: bot.id });
  for (const threadId of ids) {
    for (const providerId of ["claude-code", "codex", "acp-antigravity", "acp-devin"]) expect(await env(providerId, threadId), threadId).toEqual(AGENT_GUARD);
  }
});

it("leaves threads that are not a bot's alone, and asks no host", async () => {
  const { add, env, guardCalls } = await setup();
  const loose = await add(makeThreadResponse({ id: "loose", projectId: PERSONAL_ID, status: "idle", createdAt: Date.now() + 1 }));
  // Grailstreet: bound only because the bot owns the project. Not the bot, not below it.
  const owned = await add(makeThreadResponse({ id: "grailstreet-agent", projectId: "project", status: "pending", originPluginId: null, createdAt: Date.now() + 1 }));
  for (const threadId of [loose, owned]) {
    for (const providerId of SPAWN_GUARD_PROVIDERS) expect(await env(providerId, threadId)).toEqual([]);
  }
  for (const providerId of SPAWN_GUARD_PROVIDERS) expect(await env(providerId, null)).toEqual([]);
  expect(guardCalls()).toEqual([]);
});

it("keeps a dispatch-only bot's handoff open while refusing its worker starts at the server", async () => {
  const { host, bot, conversation, env } = await setup();
  const target = await host.harness.behavior.callRpc("bot_create", {
    name: "Orchestrator", role: "", hostId: "host-home", avatar, sectionId: null,
    linkedProjectIds: ["project"], soul: "Coordinate workers.",
  }) as BotMetadata;
  const { threadId: targetThread } = await host.harness.behavior.callRpc("conversation_create", {
    botId: target.id, request: request(),
  }) as { threadId: string };
  const dispatch = (thread: ReturnType<typeof makeThreadResponse>, overrides: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, ...overrides }));
  const worker = makeThreadResponse({ id: "worker", projectId: "project", status: "pending", parentThreadId: conversation });
  const targetWorker = makeThreadResponse({ ...worker, id: "target-worker", parentThreadId: targetThread });
  for (const thread of [worker, targetWorker]) host.threads.set(thread.id, thread);
  const handoff = host.threads.get(targetThread)!;
  const workerDelegation = JSON.stringify({ [bot.id]: target.id });
  await host.harness.behavior.setSettings({ workerDelegation });
  expect(await env("acp-devin", conversation)).toContainEqual(expect.objectContaining({
    name: "BB_BOT_WORKER_DELEGATE", value: target.id,
  }));
  expect(await env("acp-devin", targetThread)).toEqual(GUARD);
  expect(await dispatch(worker)).toMatchObject({ action: "reject", message: expect.stringContaining(target.id) });
  expect(await dispatch(targetWorker, { origin: "cli", initiator: "agent", senderThreadId: targetThread })).toMatchObject({ action: "proceed" });
  expect(await dispatch(handoff, { origin: null, initiator: "agent", senderThreadId: conversation })).toMatchObject({ action: "proceed" });
  await host.harness.behavior.setSettings({ workerDelegation: "{}" });
  expect(await dispatch(worker)).toMatchObject({ action: "proceed" });
});

// 2026-12-07: a worker started under Flint (which delegates to Cinder) and then moved under Cinder kept
// Flint's role, so its own worker starts were refused as Flint's.
it("reads a moved worker's bot, and its helpers' bot, from its new parent", async () => {
  const { host, bot, conversation, env } = await setup();
  const cinder = await host.harness.behavior.callRpc("bot_create", {
    name: "Cinder", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: "Coordinate workers.",
  }) as BotMetadata;
  const { threadId: cinderThread } = await host.harness.behavior.callRpc("conversation_create", { botId: cinder.id, request: request() }) as { threadId: string };
  await host.harness.behavior.setSettings({ workerDelegation: JSON.stringify({ [bot.id]: cinder.id }) });
  const dispatch = (thread: ReturnType<typeof makeThreadResponse>) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread }));
  const worker = makeThreadResponse({ id: "worker", projectId: "project", status: "idle", parentThreadId: conversation });
  const helper = makeThreadResponse({ id: "helper", projectId: "project", status: "idle", parentThreadId: worker.id });
  for (const thread of [worker, helper]) host.threads.set(thread.id, thread);
  // Both take a turn under Flint, so their roles are remembered as Flint's.
  for (const thread of [worker, helper]) await host.turn(thread.id);
  const child = (parent: string) => {
    const thread = makeThreadResponse({ id: `${parent}-child`, projectId: "project", status: "pending", parentThreadId: parent });
    host.threads.set(thread.id, thread);
    return thread;
  };
  expect(await dispatch(child(worker.id))).toMatchObject({ action: "reject" });
  expect(await env("acp-devin", worker.id)).toContainEqual(expect.objectContaining({ name: "BB_BOT_WORKER_DELEGATE", value: cinder.id }));

  // `bb thread update worker --parent-thread <Cinder>`: BB tells plugins nothing.
  host.threads.set(worker.id, { ...worker, parentThreadId: cinderThread });
  for (const parent of [worker.id, helper.id]) expect(await dispatch(child(parent))).toMatchObject({ action: "proceed" });
  for (const thread of [worker.id, helper.id]) expect(await env("acp-devin", thread)).toEqual(AGENT_GUARD);

  // And back under Flint: refused again.
  host.threads.set(worker.id, worker);
  for (const parent of [worker.id, helper.id]) expect(await dispatch(child(parent))).toMatchObject({ action: "reject", message: expect.stringContaining(cinder.id) });
});

it("keeps deep worker chains guarded, follows new parent on reparented unbound forks, rejects direct CLI forks and bots thread new for delegating bots, and clears stale cached roles", async () => {
  const { host, bot, conversation, env } = await setup();
  const cinder = await host.harness.behavior.callRpc("bot_create", {
    name: "Cinder", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: "Coordinate workers.",
  }) as BotMetadata;
  const { threadId: cinderThread } = await host.harness.behavior.callRpc("conversation_create", { botId: cinder.id, request: request() }) as { threadId: string };
  await host.harness.behavior.setSettings({ workerDelegation: JSON.stringify({ [bot.id]: cinder.id }) });
  const dispatch = (thread: ReturnType<typeof makeThreadResponse>, overrides: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, ...overrides }));

  // 1. Deep ancestry (20 levels, past the old cap of 16) stays guarded and delegated.
  let parent = conversation;
  for (let i = 1; i <= 20; i++) {
    const id = `deep-${i}`;
    host.threads.set(id, makeThreadResponse({ id, projectId: "project", status: "idle", parentThreadId: parent }));
    parent = id;
  }
  expect(await env("acp-devin", "deep-20")).toContainEqual(expect.objectContaining({ name: "BB_BOT_WORKER_DELEGATE", value: cinder.id }));
  const deepChild = makeThreadResponse({ id: "deep-21", projectId: "project", status: "pending", parentThreadId: "deep-20" });
  host.threads.set(deepChild.id, deepChild);
  expect(await dispatch(deepChild)).toMatchObject({ action: "reject", message: expect.stringContaining(cinder.id) });

  // 2. Unbound fork of Flint explicitly reparented under Cinder follows its new parentThreadId.
  const movedFork = makeThreadResponse({ id: "moved-fork", projectId: "project", status: "idle", sourceThreadId: conversation, parentThreadId: cinderThread });
  host.threads.set(movedFork.id, movedFork);
  expect(await env("acp-devin", movedFork.id)).toEqual(AGENT_GUARD);
  const forkChild = makeThreadResponse({ id: "moved-fork-child", projectId: "project", status: "pending", parentThreadId: movedFork.id });
  host.threads.set(forkChild.id, forkChild);
  expect(await dispatch(forkChild)).toMatchObject({ action: "proceed" });

  // 3. Direct agent CLI fork of a delegating bot is rejected at message.dispatch even after thread.created binds it.
  const cliFork = makeThreadResponse({ id: "cli-fork", projectId: "project", status: "pending", sourceThreadId: conversation, parentThreadId: null, originPluginId: null });
  host.threads.set(cliFork.id, cliFork);
  await host.harness.behavior.emitThreadEvent("thread.created", { thread: cliFork });
  expect(host.store.owner(cliFork.id)).toBe(bot.id);
  expect(await dispatch(cliFork, { origin: "cli", initiator: "agent", senderThreadId: conversation })).toMatchObject({
    action: "reject",
    message: expect.stringContaining(cinder.id),
  });
  // Human UI fork / plugin branch stays allowed.
  expect(await dispatch(cliFork, { origin: "app", initiator: "user", senderThreadId: null })).toMatchObject({ action: "proceed" });

  // 4. Server-side `bb bots thread new` rejects delegating bot and its worker, allows reparented worker and bare terminal.
  const worker = makeThreadResponse({ id: "w-cli", projectId: "project", status: "idle", parentThreadId: conversation });
  host.threads.set(worker.id, worker);
  const refusedBot = await host.harness.behavior.runCli(["thread", "new", cinder.id, "--prompt", "bypass"], { threadId: conversation });
  expect(refusedBot.exitCode).toBe(1);
  expect(refusedBot.stderr).toContain(`bb bots message ${cinder.id}`);
  const refusedWorker = await host.harness.behavior.runCli(["thread", "new", cinder.id, "--prompt", "bypass"], { threadId: worker.id });
  expect(refusedWorker.exitCode).toBe(1);
  expect(refusedWorker.stderr).toContain(`bb bots message ${cinder.id}`);
  host.threads.set(worker.id, { ...worker, parentThreadId: cinderThread });
  const allowedMoved = await host.harness.behavior.runCli(["thread", "new", cinder.id, "--prompt", "ok", "--json"], { threadId: worker.id });
  expect(allowedMoved.exitCode).toBe(0);
  const allowedTerminal = await host.harness.behavior.runCli(["thread", "new", cinder.id, "--prompt", "from terminal", "--json"]);
  expect(allowedTerminal.exitCode).toBe(0);

  // 5. Detaching a bound parent clears stale cached roles for its unbound descendants.
  const subParent = makeThreadResponse({ id: "sub-parent", projectId: "project", status: "idle" });
  const subChild = makeThreadResponse({ id: "sub-child", projectId: "project", status: "idle", parentThreadId: subParent.id });
  host.threads.set(subParent.id, subParent);
  host.threads.set(subChild.id, subChild);
  host.store.bind(subParent.id, cinder.id);
  await host.turn(subChild.id);
  expect((await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: subChild.id, parentThreadId: subParent.id }, project: { id: "project" } }))).tools.map((t) => t.name)).toEqual(["bot_read_skill"]);
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: subParent.id, botId: null });
  expect((await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: subChild.id, parentThreadId: subParent.id }, project: { id: "project" } }))).tools).toEqual([]);

  // 6. A detached child is not treated as a subagent by subagent_visibility_set.
  const detachedChild = makeThreadResponse({ id: "det-child", projectId: "project", status: "idle", parentThreadId: cinderThread });
  host.threads.set(detachedChild.id, detachedChild);
  host.store.bind(detachedChild.id, cinder.id);
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: detachedChild.id, botId: null });
  await expect(host.harness.behavior.callRpc("subagent_visibility_set", { threadId: detachedChild.id, visible: true })).rejects.toThrow(/background threads/);
});

it("checks senderThreadId on pending agent CLI dispatches without rejecting orchestrator forks or idle follow-ups", async () => {
  const { host, bot, conversation } = await setup();
  const cinder = await host.harness.behavior.callRpc("bot_create", {
    name: "Cinder", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: "Coordinate workers.",
  }) as BotMetadata;
  const { threadId: cinderThread } = await host.harness.behavior.callRpc("conversation_create", { botId: cinder.id, request: request() }) as { threadId: string };
  await host.harness.behavior.setSettings({ workerDelegation: JSON.stringify({ [bot.id]: cinder.id }) });
  const dispatch = (thread: ReturnType<typeof makeThreadResponse>, overrides: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, ...overrides }));

  // Unparented CLI spawn by a delegating bot is rejected via senderThreadId.
  const unparented = makeThreadResponse({ id: "cli-unparented", projectId: "project", status: "pending", parentThreadId: null, sourceThreadId: null, originPluginId: null });
  host.threads.set(unparented.id, unparented);
  expect(await dispatch(unparented, { origin: "cli", initiator: "agent", senderThreadId: conversation })).toMatchObject({
    action: "reject",
    message: expect.stringContaining(cinder.id),
  });

  // CLI spawn that spoofs parentThreadId under an orchestrator is still rejected via senderThreadId.
  const spoofedParent = makeThreadResponse({ id: "cli-spoofed-parent", projectId: "project", status: "pending", parentThreadId: cinderThread, sourceThreadId: null, originPluginId: null });
  host.threads.set(spoofedParent.id, spoofedParent);
  expect(await dispatch(spoofedParent, { origin: "cli", initiator: "agent", senderThreadId: conversation })).toMatchObject({
    action: "reject",
    message: expect.stringContaining(cinder.id),
  });

  // Delegating bot CLI-forking an unrelated thread with --prompt is rejected via senderThreadId.
  const unrelatedFork = makeThreadResponse({ id: "cli-unrelated-fork", projectId: "project", status: "pending", parentThreadId: null, sourceThreadId: cinderThread, originPluginId: null });
  host.threads.set(unrelatedFork.id, unrelatedFork);
  expect(await dispatch(unrelatedFork, { origin: "cli", initiator: "agent", senderThreadId: conversation })).toMatchObject({
    action: "reject",
    message: expect.stringContaining(cinder.id),
  });

  // Direct CLI fork of a delegating bot when `bb thread fork` omits senderThreadId (null) falls back to sourceThreadId.
  const forkNoSender = makeThreadResponse({ id: "cli-fork-null-sender", projectId: "project", status: "pending", parentThreadId: null, sourceThreadId: conversation, originPluginId: null });
  host.threads.set(forkNoSender.id, forkNoSender);
  expect(await dispatch(forkNoSender, { origin: "cli", initiator: "agent", senderThreadId: null })).toMatchObject({
    action: "reject",
    message: expect.stringContaining(cinder.id),
  });

  // Orchestrator CLI-forking a delegating bot's thread with --prompt stays allowed when senderThreadId identifies it.
  expect(await dispatch(forkNoSender, { origin: "cli", initiator: "agent", senderThreadId: cinderThread })).toMatchObject({ action: "proceed" });

  // Plugin-owned conversations (e.g. `bb bots message <delegate>`) stay allowed even with senderThreadId = delegating bot.
  const pluginConv = makeThreadResponse({ id: "plugin-conv", projectId: "project", status: "pending", parentThreadId: null, sourceThreadId: null, originPluginId: "bots-sidebar" });
  host.threads.set(pluginConv.id, pluginConv);
  expect(await dispatch(pluginConv, { origin: "cli", initiator: "agent", senderThreadId: conversation })).toMatchObject({ action: "proceed" });

  // Merged senderThreadId ("mixed") is ignored safely rather than looked up as a thread ID.
  expect(await dispatch(forkNoSender, { origin: "cli", initiator: "agent", senderThreadId: "mixed" })).toMatchObject({ action: "proceed" });

  // Server-side boundary: a follow-up `bb thread tell` to an idle fork arrives with status "idle" and origin null,
  // indistinguishable from a legitimate agent reply to a human-created fork, so it proceeds (shell wrapper guards idle forks).
  const idleFork = makeThreadResponse({ id: "idle-fork", projectId: "project", status: "idle", parentThreadId: null, sourceThreadId: conversation, originPluginId: null });
  host.threads.set(idleFork.id, idleFork);
  expect(await dispatch(idleFork, { origin: null, initiator: "agent", senderThreadId: conversation })).toMatchObject({ action: "proceed" });
});

it("adds the guard next to the bot's skill view", async () => {
  const { host, bot, conversation, env } = await setup({ skillIds: ["skill-chief"] });
  expect(await env("acp-devin", conversation)).toEqual([expect.objectContaining({ name: "HOME", value: `/skill-homes/${bot.id}/home` }), ...GUARD]);
  // A thread's skill view is pinned to its first harness, so Codex gets its own conversation.
  const { threadId: codexConversation } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  expect(await env("codex", codexConversation)).toEqual([
    expect.objectContaining({ name: "HOME" }), expect.objectContaining({ name: "CODEX_HOME", value: "/home/user/.codex" }), ...GUARD,
  ]);
});

it("starts a bot with BB's own BB_CLI when the host cannot write the wrapper, and keeps its skill view", async () => {
  const { bot, conversation, env, guardCalls } = await setup({ failGuard: true, skillIds: ["skill-chief"] });
  expect(await env("acp-devin", conversation)).toEqual([expect.objectContaining({ name: "HOME", value: `/skill-homes/${bot.id}/home` })]);
  // A failure is not cached: the next turn asks again.
  await env("acp-devin", conversation);
  expect(guardCalls()).toHaveLength(2);
});

it("contributes only BB_CLI when the host does not know its real bb, and nothing on Windows", async () => {
  const withoutReal = await setup({ guard: { wrapper: "/host-data/bot-bin/bb", realCli: null } });
  expect(await withoutReal.env("claude-code", withoutReal.conversation)).toEqual([expect.objectContaining({ name: "BB_CLI", value: "/host-data/bot-bin/bb" })]);
  const windows = await setup({ guard: null });
  expect(await windows.env("claude-code", windows.conversation)).toEqual([]);
});

it("prepares the wrapper on the host the thread runs on", async () => {
  const { conversation, env, guardCalls } = await setup();
  await env("codex", conversation, "host-home");
  await env("codex", conversation, "host-dahj");
  await env("acp-devin", conversation, "host-dahj");
  expect(guardCalls().map((call) => call.hostId)).toEqual(["host-home", "host-dahj"]);
});

it("keeps a host's last wrapper when a refresh fails, so a slow host does not flip a thread's environment", async () => {
  let clock = 0;
  let fail = false;
  const call = vi.fn(async () => {
    if (fail) throw new Error("timed out after 4000ms");
    return { wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/host-daemon/dist/bb" };
  });
  const warn = vi.fn();
  const guard = createSpawnGuard({
    bb: { log: { warn } } as unknown as BbPluginApi,
    isBotThread: async () => true,
    now: () => clock,
    refreshMs: 60_000,
    hostClient: { call },
  });
  const ctx = { threadId: "thr_bot", projectId: "project", hostId: "host-home" };
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  fail = true;
  clock = 61_000;
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping its last wrapper"));
  // Still stale, so every turn asks again until the host answers.
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  expect(call).toHaveBeenCalledTimes(3);
  // A host that never answered gets no guard.
  expect(await guard.resolve("codex", { ...ctx, hostId: "host-dahj" })).toEqual([]);
});

it("gives up before BB's resolver deadline so a slow host never costs the bot its skill view, and uses the late answer next turn", async () => {
  let release: () => void = () => {};
  const call = vi.fn(() => new Promise<{ wrapper: string; realCli: string | null }>((resolve) => {
    release = () => resolve({ wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/host-daemon/dist/bb" });
  }));
  const guard = createSpawnGuard({
    bb: { log: { warn: vi.fn() } } as unknown as BbPluginApi,
    isBotThread: async () => true,
    deadlineMs: 20,
    hostClient: { call },
  });
  const ctx = { threadId: "thr_bot", projectId: "project", hostId: "host-home" };
  const started = Date.now();
  expect(await guard.resolve("acp-devin", ctx)).toEqual([]);
  expect(Date.now() - started).toBeLessThan(1_000);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await guard.resolve("acp-devin", ctx)).toEqual(GUARD);
  expect(call).toHaveBeenCalledTimes(1);
});

it("returns the skill view on time when the guard is slow", async () => {
  const { registerProviderEnv } = await import("../lib/provider-env");
  let resolver: ((ctx: { threadId: string | null; projectId: string | null; hostId: string }) => Promise<readonly { name: string }[]>) | undefined;
  const bb = { providers: { experimental_contributeEnv: (_id: string, fn: typeof resolver) => { resolver = fn; } }, log: { warn: vi.fn() } } as unknown as BbPluginApi;
  const guard = createSpawnGuard({ bb, isBotThread: async () => true, deadlineMs: 20, hostClient: { call: () => new Promise(() => {}) } });
  const skills = { providerIds: () => ["acp-devin"], resolve: async () => [{ name: "HOME", value: "/skill-homes/bot/home", reason: "skills" }] };
  registerProviderEnv(bb, [skills, { providerIds: () => ["acp-devin"], resolve: guard.resolve }]);
  expect(await resolver!({ threadId: "thr_bot", projectId: "project", hostId: "host-home" })).toEqual([expect.objectContaining({ name: "HOME" })]);
});

it("gives a warm host its last wrapper at once while a slow refresh runs in the background", async () => {
  let clock = 0;
  let hang = false;
  let release: () => void = () => {};
  const call = vi.fn(() => hang
    ? new Promise<{ wrapper: string; realCli: string | null }>((resolve) => { release = () => resolve({ wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/v2/bb" }); })
    : Promise.resolve({ wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/host-daemon/dist/bb" }));
  const guard = createSpawnGuard({
    bb: { log: { warn: vi.fn() } } as unknown as BbPluginApi,
    isBotThread: async () => true,
    now: () => clock,
    refreshMs: 60_000,
    deadlineMs: 20,
    hostClient: { call },
  });
  const ctx = { threadId: "thr_bot", projectId: "project", hostId: "host-home" };
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  hang = true;
  clock = 61_000;
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  expect(await guard.resolve("codex", ctx)).toEqual(GUARD);
  expect(call).toHaveBeenCalledTimes(2);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await guard.resolve("codex", ctx)).toEqual([GUARD[0], expect.objectContaining({ name: "BB_BOT_REAL_CLI", value: "/opt/bb/v2/bb" })]);
});
