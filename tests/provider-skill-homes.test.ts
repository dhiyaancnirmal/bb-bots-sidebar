import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { avatar, backend, project, request } from "./backend-fixture";
import type { BotMetadata } from "../contract";
import { SPAWN_GUARD_ENV_NAMES } from "../lib/spawn-guard";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

function catalogSkill(id: string, name: string) {
  return {
    id,
    name,
    description: null,
    filePath: `/home/user/.agents/skills/${name}/SKILL.md`,
    manageable: false,
    pluginId: null,
    providers: [],
    registrySkillId: null,
    scope: "bb-user" as const,
  };
}

async function scope({ failHost = false, failAdopt = false, claude = true } = {}) {
  const hostCalls: ExperimentalFakeHostRpcCall[] = [];
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      // The spawn guard shares the provider resolver (tests/spawn-guard.test.ts covers it).
      if (call.method === "prepareSpawnGuard") return { wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/bb" };
      hostCalls.push(call);
      if (failHost) throw new Error("daemon unavailable");
      if (call.method === "adoptSessions") {
        if (failAdopt) throw new Error("daemon unavailable");
        return { copied: 1, skipped: 0 };
      }
      const input = call.input as { botId: string; skillNames: string[] };
      const root = `/remote-skill-homes/${input.botId}`;
      return {
        root, home: `${root}/home`, linkedSkills: input.skillNames, codexHome: "/home/user/.codex",
        claude: claude ? { configDir: `${root}/claude-config`, secureStorageDir: "" } : null,
      };
    },
  });
  hosts.push(host);
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: [catalogSkill("skill-alpha", "alpha"), catalogSkill("skill-beta", "beta")],
  }));
  const createBot = async (skillIds?: string[]) => await host.harness.behavior.callRpc("bot_create", {
    name: "Atlas",
    role: "Research",
    hostId: "host-home",
    avatar,
    sectionId: null,
    linkedProjectIds: ["project"],
    soul: "You are Atlas.",
    ...(skillIds ? { skillIds } : {}),
  }) as BotMetadata;
  const createConversation = async (botId: string) => {
    const result = await host.harness.behavior.callRpc("conversation_create", { botId, request: request() }) as { threadId: string };
    return result.threadId;
  };
  const resolve = async (providerId: string, threadId: string | null) => (await host.harness.behavior.resolveProviderEnv(providerId, {
    threadId,
    projectId: threadId ? "project" : null,
    hostId: "host-home",
  })).filter((entry) => !SPAWN_GUARD_ENV_NAMES.has(entry.name));
  return { host, hostCalls, createBot, createConversation, resolve };
}

it("returns no environment for model listing", async () => {
  const { hostCalls, resolve } = await scope();
  expect(await resolve("acp-devin", null)).toEqual([]);
  expect(hostCalls).toEqual([]);
});

it("returns no environment for a bot without selected skills", async () => {
  const { hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot();
  const threadId = await createConversation(bot.id);
  expect(await resolve("acp-devin", threadId)).toEqual([]);
  expect(hostCalls).toEqual([]);
});

it("pins pre-existing bot threads unisolated so their sessions are preserved", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  host.threads.get(threadId)!.createdAt = host.store.skillHomesEnabledAt() - 1;

  expect(await resolve("acp-devin", threadId)).toEqual([]);
  expect(host.store.skillHomePin(threadId)).toMatchObject({ botId: bot.id, homePath: "" });
  expect(await resolve("acp-devin", threadId)).toEqual([]);
  expect(hostCalls).toEqual([]);
});

it("starts a former bot thread without a contributed environment after the bot is deleted", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  expect(await resolve("acp-devin", threadId)).toHaveLength(1);
  await host.harness.behavior.callRpc("bot_delete", { botId: bot.id });
  expect(await resolve("acp-devin", threadId)).toEqual([]);
});

it("prepares, pins, and returns a shadow HOME for new Devin bot threads", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);

  expect(await resolve("acp-devin", threadId)).toEqual([
    expect.objectContaining({ name: "HOME", value: `/remote-skill-homes/${bot.id}/home`, reason: expect.stringContaining(bot.id) }),
  ]);
  expect(host.store.skillHomePin(threadId)).toMatchObject({ botId: bot.id, providerId: "acp-devin", homePath: `/remote-skill-homes/${bot.id}/home` });
});

it("gives each harness a view with only the bot's skills, leaving its sign-in and session stores where they are", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const root = `/remote-skill-homes/${bot.id}`;
  const expected: Record<string, Record<string, string>> = {
    "claude-code": { CLAUDE_CONFIG_DIR: `${root}/claude-config`, CLAUDE_SECURESTORAGE_CONFIG_DIR: "" },
    codex: { HOME: `${root}/home`, CODEX_HOME: "/home/user/.codex" },
    "acp-antigravity": { HOME: `${root}/home` },
    "acp-devin": { HOME: `${root}/home` },
  };
  for (const [providerId, env] of Object.entries(expected)) {
    const threadId = await createConversation(bot.id);
    const entries = await resolve(providerId, threadId);
    expect(Object.fromEntries(entries.map((entry) => [entry.name, entry.value])), providerId).toEqual(env);
    expect(entries.every((entry) => entry.reason.includes(bot.id)), providerId).toBe(true);
    expect(host.store.skillHomePin(threadId), providerId).toMatchObject({ botId: bot.id, providerId, homePath: Object.values(env)[0] });
  }
});

it("leaves Claude Code alone when the host cannot build its view", async () => {
  const { host, createBot, createConversation, resolve } = await scope({ claude: false });
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  expect(await resolve("claude-code", threadId)).toEqual([]);
  expect(host.store.skillHomePin(threadId)).toBeNull();
});

it("carries a legacy Claude/Codex pin's sessions into the real store once, then moves the thread to its view", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const root = `/remote-skill-homes/${bot.id}`;
  const claudeThread = await createConversation(bot.id);
  const codexThread = await createConversation(bot.id);
  host.store.pinSkillHome({ threadId: claudeThread, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: `${root}/claude` });
  host.store.pinSkillHome({ threadId: codexThread, botId: bot.id, hostId: "host-home", providerId: "codex", homePath: `${root}/codex` });

  expect((await resolve("claude-code", claudeThread))[0]).toMatchObject({ name: "CLAUDE_CONFIG_DIR", value: `${root}/claude-config` });
  expect((await resolve("claude-code", claudeThread))[0]).toMatchObject({ value: `${root}/claude-config` });
  expect((await resolve("codex", codexThread))[0]).toMatchObject({ name: "HOME", value: `${root}/home` });

  expect(hostCalls.filter((call) => call.method === "adoptSessions").map((call) => call.input)).toEqual([
    { providerId: "claude-code", homePath: `${root}/claude` },
    { providerId: "codex", homePath: `${root}/codex` },
  ]);
  expect(host.store.skillHomePin(claudeThread)?.homePath).toBe(`${root}/claude-config`);
  expect(host.store.skillHomePin(codexThread)?.homePath).toBe(`${root}/home`);
});

it("keeps a legacy-pinned Claude thread in its normal setup while its sessions cannot be carried over, and retries next turn", async () => {
  const { host, createBot, createConversation, resolve } = await scope({ failAdopt: true });
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  const legacy = `/remote-skill-homes/${bot.id}/claude`;
  host.store.pinSkillHome({ threadId, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: legacy });

  expect(await resolve("claude-code", threadId)).toEqual([]);
  expect(await resolve("claude-code", threadId)).toEqual([]);
  expect(host.harness.inspection.logEntries.filter((entry) => entry.level === "warn" && entry.message.includes("Could not carry"))).toHaveLength(2);
  expect(host.store.skillHomePin(threadId)?.homePath).toBe(legacy);
});

it("carries a legacy pin's sessions over even once its thread is no longer the bot's", async () => {
  const { host, hostCalls, resolve } = await scope();
  const legacy = "/remote-skill-homes/bot_gone/codex";
  host.store.pinSkillHome({ threadId: "thr_detached", botId: "bot_gone", hostId: "host-home", providerId: "codex", homePath: legacy });

  expect(await resolve("codex", "thr_detached")).toEqual([]);
  expect(hostCalls.filter((call) => call.method === "adoptSessions").map((call) => call.input)).toEqual([{ providerId: "codex", homePath: legacy }]);
});

it("a bot's subagents and forks are its agents: they run with the host's full skill set, unpinned", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const parentId = await createConversation(bot.id);
  const [parentEnv] = await resolve("acp-devin", parentId);
  expect(parentEnv).toMatchObject({ name: "HOME" });
  const oldAt = host.store.skillHomesEnabledAt() - 1;
  const agents = [
    makeThreadResponse({ id: "skill-child", projectId: "project", parentThreadId: parentId, createdAt: Date.now() }),
    makeThreadResponse({ id: "skill-grandchild", projectId: "project", parentThreadId: "skill-child", createdAt: Date.now() }),
    makeThreadResponse({ id: "skill-fork", projectId: "project", parentThreadId: parentId, sourceThreadId: parentId, createdAt: Date.now() }),
    makeThreadResponse({ id: "old-skill-fork", projectId: "project", sourceThreadId: parentId, createdAt: oldAt }),
    makeThreadResponse({ id: "old-skill-fork-2", projectId: "project", sourceThreadId: "old-skill-fork", createdAt: oldAt }),
  ];
  for (const thread of agents) host.threads.set(thread.id, thread);
  for (const thread of agents) {
    for (const providerId of ["acp-devin", "codex", "claude-code", "acp-antigravity"]) expect(await resolve(providerId, thread.id)).toEqual([]);
    expect(host.store.skillHomePin(thread.id)).toBeNull();
  }
});

it("moves an agent pinned to its bot's view before back to the normal setup", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const parentId = await createConversation(bot.id);
  const [parentEnv] = await resolve("acp-devin", parentId);
  const child = makeThreadResponse({ id: "pinned-child", projectId: "project", parentThreadId: parentId, createdAt: Date.now() });
  host.threads.set(child.id, child);
  host.store.pinSkillHome({ threadId: child.id, botId: bot.id, hostId: "host-home", providerId: "acp-devin", homePath: String(parentEnv!.value) });
  expect(await resolve("acp-devin", child.id)).toEqual([]);
});

it("degrades to no contributed environment and logs when the host call fails", async () => {
  const { host, createBot, createConversation, resolve } = await scope({ failHost: true });
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);

  expect(await resolve("acp-devin", threadId)).toEqual([]);
  expect(host.store.skillHomePin(threadId)).toBeNull();
  expect(host.harness.inspection.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("Skill-home environment"))).toBe(true);
});

it("throttles refreshes and invalidates them when bot_update saves new skills", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);

  await resolve("acp-devin", threadId);
  await resolve("acp-devin", threadId);
  expect(hostCalls).toHaveLength(1);
  expect((hostCalls[0]!.input as { skillNames: string[] }).skillNames).toEqual(["alpha"]);

  const current = host.store.require(bot.id);
  await host.harness.behavior.callRpc("bot_update", {
    botId: bot.id,
    name: current.name,
    role: current.role,
    hostId: current.hostId,
    avatar: current.avatar,
    sectionId: current.sectionId,
    linkedProjectIds: current.linkedProjectIds,
    soul: current.soul,
    expectedUpdatedAt: current.updatedAt,
    expectedStateHashes: current.stateHashes,
    skillIds: ["skill-beta"],
  });

  await resolve("acp-devin", threadId);
  expect(hostCalls).toHaveLength(2);
  expect((hostCalls[1]!.input as { skillNames: string[] }).skillNames).toEqual(["beta"]);
});

it("returns a pinned conversation to the normal setup when its bot's selection is emptied", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  expect(await resolve("acp-devin", threadId)).toEqual([expect.objectContaining({ name: "HOME" })]);
  const current = host.store.require(bot.id);
  await host.harness.behavior.callRpc("bot_update", {
    botId: bot.id, name: current.name, role: current.role, hostId: current.hostId, avatar: current.avatar,
    sectionId: current.sectionId, linkedProjectIds: current.linkedProjectIds, soul: current.soul,
    expectedUpdatedAt: current.updatedAt, expectedStateHashes: current.stateHashes, skillIds: [],
  });
  for (const providerId of ["acp-devin", "codex", "claude-code"]) expect(await resolve(providerId, threadId)).toEqual([]);
});

it("registers the scripted test provider only when its environment variable is set", async () => {
  vi.stubEnv("BB_BOTS_TEST_SKILL_ENV_PROVIDER", "acp-scripted-test");
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);

  expect(await resolve("acp-scripted-test", threadId)).toEqual([
    expect.objectContaining({ name: "BB_BOT_SKILL_HOME", value: `/remote-skill-homes/${bot.id}/home` }),
  ]);
  expect(host.harness.inspection.registrations.providerEnvResolvers.has("acp-scripted-test")).toBe(true);
});

it("drops unsafe fallback skill names and non-user-scope skills instead of disabling skill-home isolation", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: [
      catalogSkill("skill-alpha", "alpha"),
      { ...catalogSkill("project:beta", "beta"), scope: "project" as const },
      { ...catalogSkill("hidden:gamma", "gamma"), filePath: "/home/user/.codex/skills/.system/gamma/SKILL.md" },
    ],
  }));
  const bot = await createBot([
    "skill-alpha",
    "user:..",
    "user:.dot",
    `user:${"a".repeat(260)}`,
    "project:beta",
    "hidden:gamma",
  ]);
  const threadId = await createConversation(bot.id);

  const entries = await resolve("acp-devin", threadId);
  expect(entries).toEqual([expect.objectContaining({ name: "HOME", value: `/remote-skill-homes/${bot.id}/home` })]);
  expect(hostCalls).toHaveLength(1);
  expect((hostCalls[0]!.input as { skillNames: string[] }).skillNames).toEqual(["alpha"]);
  expect(host.harness.inspection.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("unsafe selected skill name"))).toBe(true);
});

it("never lets BB_BOTS_TEST_SKILL_ENV_PROVIDER override a built-in provider or register blank strings", async () => {
  vi.stubEnv("BB_BOTS_TEST_SKILL_ENV_PROVIDER", "claude-code");
  const s1 = await scope();
  const bot1 = await s1.createBot(["skill-alpha"]);
  const thread1 = await s1.createConversation(bot1.id);
  const env1 = await s1.resolve("claude-code", thread1);
  expect(env1.map((entry) => entry.name)).toEqual(["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]);

  vi.stubEnv("BB_BOTS_TEST_SKILL_ENV_PROVIDER", "   ");
  const s2 = await scope();
  expect(s2.host.harness.inspection.registrations.providerEnvResolvers.has("   ")).toBe(false);
  expect(s2.host.harness.inspection.registrations.providerEnvResolvers.has("")).toBe(false);
});
