import { afterEach, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import { avatar, backend, PERSONAL_ID, project, request } from "./backend-fixture";
import { MEMORY_TOOL_NAMES } from "../lib/memory/tools";

// BOT-52: only a bot's own conversation is the bot. An agent below it (started under the conversation or
// one of its agents, or bound to the bot on purpose) keeps the bot's skills and nothing else. A thread
// bound only because the bot owns its project gets nothing. Ownership itself stays in every case.
const SOUL = "Never write code. Never run workers. CHIEF-SOUL-MARK";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

async function chief() {
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      const input = call.input as { botId: string; skillNames: string[] };
      return { root: `/skill-homes/${input.botId}`, home: `/skill-homes/${input.botId}/home`, linkedSkills: input.skillNames, codexHome: "/home/user/.codex", claude: null };
    },
  });
  hosts.push(host);
  // After one-conversation-per-bot: only the bot's first thread and its harness switches are its conversation.
  host.store.setState("segments_since", 1);
  host.harness.inspection.sdk.stub("skills.list", async () => ({ skills: [{ id: "skill-chief", name: "chief", description: null, filePath: "/home/user/.agents/skills/chief/SKILL.md", manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const }] }));
  const bot = await host.harness.behavior.callRpc("bot_create", { name: "Chief", role: "Chief of Staff", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: SOUL, skillIds: ["skill-chief"] }) as BotMetadata;
  await host.harness.behavior.callRpc("state_apply", { botId: bot.id, change: { target: "project", action: "own", projectId: "project" } });
  const { threadId: conversation } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  return { host, bot, conversation };
}

const nothing = (config: { instructions: string | null; tools: unknown[]; skills: unknown[] }) => {
  expect(config.tools).toEqual([]); expect(config.skills).toEqual([]); expect(config.instructions ?? "").toBe("");
};
// An agent below the bot keeps bot_read_skill and nothing else: no instructions, SOUL, memory or state tools.
const skillsOnly = (config: { instructions: string | null; tools: { name: string }[]; skills: unknown[] }) => {
  expect(config.tools.map((tool) => tool.name)).toEqual(["bot_read_skill"]); expect(config.skills).toEqual([]);
  expect(config.instructions ?? "").not.toContain("CHIEF-SOUL-MARK"); expect(config.instructions ?? "").toBe("");
};
const devin = (host: Awaited<ReturnType<typeof backend>>, threadId: string) => host.harness.behavior.resolveProviderEnv("acp-devin", { threadId, projectId: "project", hostId: "host-home" });

it("case 1: the bot's own conversation gets the bot: instructions, state tools, skill home and Info tab preview", async () => {
  const { host, bot, conversation } = await chief();
  expect(host.initialConfigurations.find((entry) => entry.threadId === conversation)).toMatchObject({ tools: ["bot_read_skill", "bot_read_state", "bot_update_state", ...MEMORY_TOOL_NAMES, "bot_raise", "routine_no_update", "check_back"] });
  const config = await host.turn(conversation);
  expect(config.instructions).toContain("CHIEF-SOUL-MARK");
  expect(config.skills).toEqual(["bots-sidebar"]);
  expect(await devin(host, conversation)).toEqual([expect.objectContaining({ name: "HOME", value: `/skill-homes/${bot.id}/home` })]);
  expect(await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: conversation })).toMatchObject({ botId: bot.id, sections: [expect.objectContaining({ text: expect.stringContaining("CHIEF-SOUL-MARK") }), expect.anything()] });
});

it("case 2: an agent below the bot keeps bot_read_skill and nothing else, and its harness sees every host skill", async () => {
  const { host, bot, conversation } = await chief();
  const child = makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: conversation, createdAt: Date.now() + 1 });
  const grandchild = makeThreadResponse({ id: "worker-helper", projectId: "project", parentThreadId: "worker", createdAt: Date.now() + 1 });
  const fork = makeThreadResponse({ id: "fork", projectId: "project", sourceThreadId: conversation, status: "pending", createdAt: Date.now() + 1 });
  // A personal chat the picker assigns to the bot.
  const picked = makeThreadResponse({ id: "picked", projectId: PERSONAL_ID, status: "idle", createdAt: Date.now() + 1 });
  for (const thread of [child, grandchild, fork, picked]) {
    host.threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });
  }
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: picked.id, botId: bot.id });
  expect(host.store.owner(fork.id)).toBe(bot.id);
  expect(host.store.owner(child.id)).toBeNull();
  for (const thread of [child, grandchild, fork, picked]) {
    skillsOnly(await host.turn(thread.id));
    expect(await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: thread.id })).toEqual({ botId: bot.id, agentOf: bot.name, tools: ["bot_read_skill"], skills: [], sections: [] });
    // No skill view: a worker needs the skills its task names, not the bot's own selection.
    expect(await devin(host, thread.id)).toEqual([]);
    expect(host.store.skillHomePin(thread.id)).toBeNull();
    expect(JSON.parse(String(await host.harness.behavior.callAgentTool("bot_read_skill", {}, { threadId: thread.id, projectId: "project" })))).toBeTruthy();
    // A session configured before BOT-52 may still hold the state tools; they refuse an agent.
    await expect(host.harness.behavior.callAgentTool("bot_read_state", { target: "memory" }, { threadId: thread.id, projectId: "project" })).rejects.toThrow(/own conversation/);
    await expect(host.harness.behavior.callAgentTool("memory_read", {}, { threadId: thread.id, projectId: "project" })).rejects.toThrow(/own conversation/);
  }
});

it("case 3: a thread bound only because the bot owns its project gets nothing, on every harness", async () => {
  const { host, bot } = await chief();
  const agent = makeThreadResponse({ id: "grailstreet-agent", projectId: "project", status: "pending", originPluginId: null, createdAt: Date.now() + 1 });
  const helper = makeThreadResponse({ id: "grailstreet-helper", projectId: "project", parentThreadId: agent.id, createdAt: Date.now() + 1 });
  for (const thread of [agent, helper]) {
    host.threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });
  }
  // Ownership stays: the sidebar, the worker board and "which bot leads this agent" still see the bot.
  expect(host.store.owner(agent.id)).toBe(bot.id);
  for (const thread of [agent, helper]) {
    nothing(await host.turn(thread.id));
    expect(await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: thread.id })).toEqual({ botId: null, tools: [], skills: [], sections: [] });
    expect(await devin(host, thread.id)).toEqual([]);
    expect(host.store.skillHomePin(thread.id)).toBeNull();
  }
  // Choosing the bot for it on purpose makes it an agent below the bot.
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: agent.id, botId: null });
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: agent.id, botId: bot.id });
  skillsOnly(await host.turn(agent.id));
});

it("case 3 for a binding from before project defaults were recorded, even one pinned to the bot's home", async () => {
  const { host, bot } = await chief();
  // The 2026-12-04 Grailstreet agent: bound by the project default and pinned to the Chief's home by the earlier rule.
  host.store.setState("project_defaults_since", Number.MAX_SAFE_INTEGER);
  const pinned = makeThreadResponse({ id: "pinned-agent", projectId: "project", status: "idle", originPluginId: null, createdAt: Date.now() + 1 });
  host.threads.set(pinned.id, pinned);
  host.store.bind(pinned.id, bot.id);
  host.store.pinSkillHome({ threadId: pinned.id, botId: bot.id, hostId: "host-home", providerId: "acp-devin", homePath: `/skill-homes/${bot.id}/home` });
  nothing(await host.turn(pinned.id));
  expect(await devin(host, pinned.id)).toEqual([]);
});

it("a harness switch's new segment is the bot's conversation from its first turn", async () => {
  const { host, conversation } = await chief();
  host.threads.set(conversation, { ...host.threads.get(conversation)!, status: "idle", environmentId: "env", queuedMessageCount: 0 });
  host.timelines.set(conversation, [{ id: "m1", kind: "conversation", role: "user", text: "Plan the week", createdAt: 1, messageSeq: 1 }]);
  const { threadId } = await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: conversation, execution: { providerId: "codex", model: "gpt", reasoningLevel: "medium" } }) as { threadId: string };
  expect(host.initialConfigurations.find((entry) => entry.threadId === threadId)?.instructions).toContain("CHIEF-SOUL-MARK");
  expect((await host.turn(threadId)).instructions).toContain("CHIEF-SOUL-MARK");
});

it("case 3 before the bot has a conversation: the first project-default thread does not become the bot", async () => {
  const host = await backend([project()]);
  hosts.push(host);
  host.store.setState("segments_since", 1);
  const bot = await host.harness.behavior.callRpc("bot_create", { name: "Chief", role: "Chief of Staff", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: SOUL }) as BotMetadata;
  await host.harness.behavior.callRpc("state_apply", { botId: bot.id, change: { target: "project", action: "own", projectId: "project" } });
  const first = makeThreadResponse({ id: "first-agent", projectId: "project", status: "pending", originPluginId: null, createdAt: Date.now() + 1 });
  host.threads.set(first.id, first);
  await host.harness.behavior.emitThreadEvent("thread.created", { thread: first });
  expect(host.store.owner(first.id)).toBe(bot.id);
  nothing(await host.turn(first.id));
  // The bot's real conversation, started later, is still its conversation.
  const { threadId } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  expect((await host.turn(threadId)).instructions).toContain("CHIEF-SOUL-MARK");
  nothing(await host.turn(first.id));
});

it("case 3 survives a legacy binding under a parent outside the bot, and a handoff", async () => {
  const { host, bot } = await chief();
  host.store.setState("project_defaults_since", Number.MAX_SAFE_INTEGER);
  // The reported shape: started in the owned project by a thread that is not a bot.
  const lead = makeThreadResponse({ id: "outside-lead", projectId: "project", status: "idle", createdAt: 1 });
  const agent = makeThreadResponse({ id: "legacy-agent", projectId: "project", parentThreadId: lead.id, status: "idle", originPluginId: null, createdAt: Date.now() + 1 });
  for (const thread of [lead, agent]) host.threads.set(thread.id, thread);
  host.store.bind(agent.id, bot.id);
  nothing(await host.turn(agent.id));
  host.store.setState("project_defaults_since", 1);
  // A handoff of a recorded project-default thread stays nobody's agent.
  const recorded = makeThreadResponse({ id: "recorded-agent", projectId: "project", status: "pending", originPluginId: null, createdAt: Date.now() + 1 });
  host.threads.set(recorded.id, recorded);
  await host.harness.behavior.emitThreadEvent("thread.created", { thread: recorded });
  const handoff = makeThreadResponse({ id: "handoff-agent", projectId: "project", status: "pending", originPluginId: null, createdAt: Date.now() + 2, titleFallback: `Continue from @thread:${recorded.id}` });
  host.threads.set(handoff.id, handoff);
  await host.harness.behavior.emitThreadEvent("thread.created", { thread: handoff });
  expect(host.store.owner(handoff.id)).toBe(bot.id);
  nothing(await host.turn(handoff.id));
});
