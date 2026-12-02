import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { avatar, backend, project, request } from "./backend-fixture";
import type { BotMetadata } from "../contract";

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
    provider: null,
    registrySkillId: null,
    scope: "bb-user" as const,
  };
}

async function scope({ failHost = false } = {}) {
  const hostCalls: ExperimentalFakeHostRpcCall[] = [];
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      hostCalls.push(call);
      if (failHost) throw new Error("daemon unavailable");
      if (call.method === "adoptSessions") return { copied: 1, skipped: 0 };
      const input = call.input as { botId: string; skillNames: string[] };
      const root = `/remote-skill-homes/${input.botId}`;
      return { root, home: `${root}/home`, linkedSkills: input.skillNames };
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
  const resolve = (providerId: string, threadId: string | null) => host.harness.behavior.resolveProviderEnv(providerId, {
    threadId,
    projectId: threadId ? "project" : null,
    hostId: "host-home",
  });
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

it("never moves CLAUDE_CONFIG_DIR or CODEX_HOME for Claude Code and Codex bot threads, so their sign-in stays", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  for (const providerId of ["claude-code", "codex"]) {
    const threadId = await createConversation(bot.id);
    expect(await resolve(providerId, threadId)).toEqual([]);
    expect(host.store.skillHomePin(threadId)).toBeNull();
  }
  expect(hostCalls).toEqual([]);
});

it("ignores a stale Claude/Codex pin and carries its sessions into the real store once per thread", async () => {
  const { host, hostCalls, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const claudeThread = await createConversation(bot.id);
  const codexThread = await createConversation(bot.id);
  const claudeHome = `/remote-skill-homes/${bot.id}/claude`;
  const codexHome = `/remote-skill-homes/${bot.id}/codex`;
  host.store.pinSkillHome({ threadId: claudeThread, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: claudeHome });
  host.store.pinSkillHome({ threadId: codexThread, botId: bot.id, hostId: "host-home", providerId: "codex", homePath: codexHome });

  expect(await resolve("claude-code", claudeThread)).toEqual([]);
  expect(await resolve("claude-code", claudeThread)).toEqual([]);
  expect(await resolve("codex", codexThread)).toEqual([]);

  expect(hostCalls.map((call) => [call.method, call.input])).toEqual([
    ["adoptSessions", { providerId: "claude-code", homePath: claudeHome }],
    ["adoptSessions", { providerId: "codex", homePath: codexHome }],
  ]);
  expect(host.store.skillHomePin(claudeThread)?.homePath).toBe(claudeHome);
});

it("still starts a stale-pinned Claude thread in the default home when session carry-over fails, and retries next turn", async () => {
  const { host, createBot, createConversation, resolve } = await scope({ failHost: true });
  const bot = await createBot(["skill-alpha"]);
  const threadId = await createConversation(bot.id);
  host.store.pinSkillHome({ threadId, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: `/remote-skill-homes/${bot.id}/claude` });

  expect(await resolve("claude-code", threadId)).toEqual([]);
  expect(await resolve("claude-code", threadId)).toEqual([]);
  expect(host.harness.inspection.logEntries.filter((entry) => entry.level === "warn" && entry.message.includes("Could not carry"))).toHaveLength(2);
});

it("does not treat a Claude pin on an ancestor as an isolated Devin home", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const parentId = await createConversation(bot.id);
  host.store.pinSkillHome({ threadId: parentId, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: `/remote-skill-homes/${bot.id}/claude` });
  const child = makeThreadResponse({ id: "devin-child", projectId: "project", parentThreadId: parentId, createdAt: host.store.skillHomesEnabledAt() - 1 });
  host.threads.set(child.id, child);

  expect(await resolve("acp-devin", child.id)).toEqual([]);
  expect(host.store.skillHomePin(child.id)).toMatchObject({ homePath: "" });
});

it("inherits the ancestor bot's isolated home in child and grandchild threads", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const parentId = await createConversation(bot.id);
  const [parentEnv] = await resolve("acp-devin", parentId);
  const child = makeThreadResponse({ id: "skill-child", projectId: "project", parentThreadId: parentId, createdAt: Date.now() });
  const grandchild = makeThreadResponse({ id: "skill-grandchild", projectId: "project", parentThreadId: child.id, createdAt: Date.now() });
  host.threads.set(child.id, child);
  host.threads.set(grandchild.id, grandchild);

  // Resolving the grandchild first proves the owner walk crosses both parents
  // without persisting inherited bindings during configuration lookup.
  expect(await resolve("acp-devin", grandchild.id)).toEqual([expect.objectContaining({ value: parentEnv!.value })]);
  expect(host.store.owner(child.id)).toBeNull();
  expect(host.store.owner(grandchild.id)).toBeNull();
  expect(await resolve("acp-devin", child.id)).toEqual([expect.objectContaining({ value: parentEnv!.value })]);
  expect(host.store.owner(child.id)).toBeNull();
  expect(host.store.skillHomePin(child.id)?.homePath).toBe(parentEnv!.value);
  expect(host.store.skillHomePin(grandchild.id)?.homePath).toBe(parentEnv!.value);
});

it("keeps descendants of a pinned isolated thread isolated even when their timestamps predate the migration", async () => {
  const { host, createBot, createConversation, resolve } = await scope();
  const bot = await createBot(["skill-alpha"]);
  const parentId = await createConversation(bot.id);
  const [parentEnv] = await resolve("acp-devin", parentId);
  const oldAt = host.store.skillHomesEnabledAt() - 1;
  const child = makeThreadResponse({ id: "old-skill-child", projectId: "project", parentThreadId: parentId, createdAt: oldAt });
  const grandchild = makeThreadResponse({ id: "old-skill-grandchild", projectId: "project", parentThreadId: child.id, createdAt: oldAt });
  host.threads.set(child.id, child);
  host.threads.set(grandchild.id, grandchild);

  expect(await resolve("acp-devin", grandchild.id)).toEqual([expect.objectContaining({ value: parentEnv!.value })]);
  expect(host.store.skillHomePin(grandchild.id)?.homePath).toBe(parentEnv!.value);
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
