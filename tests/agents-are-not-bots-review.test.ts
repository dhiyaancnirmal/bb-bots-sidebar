// BOT-58 review of BOT-52: the reviewer's tests for four defects, plus one BOT-60 variant marked below.
import { afterEach, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import { avatar, backend, project, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(({ harness }) => harness.lifecycle.dispose()));
});

async function setup() {
  const host = await backend([project()], {
    experimental_callHostRpc({ input }) {
      const { botId, skillNames } = input as { botId: string; skillNames: string[] };
      return { root: `/skills/${botId}`, home: `/skills/${botId}/home`, linkedSkills: skillNames, platform: "linux", codexHome: "/home/user/.codex", claude: null };
    },
  });
  hosts.push(host);
  host.store.setState("segments_since", 1);
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: [{
      id: "skill-review", name: "review", description: null, filePath: "/skills/review/SKILL.md",
      manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const,
    }],
  }));
  return host;
}

type Host = Awaited<ReturnType<typeof setup>>;
type Thread = ReturnType<typeof makeThreadResponse>;

async function createBot(host: Host, name: string) {
  const bot = await host.harness.behavior.callRpc("bot_create", {
    name, role: "Review", hostId: "host-home", avatar, sectionId: null,
    linkedProjectIds: ["project"], soul: `PRIVATE SOUL FOR ${name}`, skillIds: ["skill-review"],
  }) as BotMetadata;
  await host.harness.behavior.callRpc("state_apply", {
    botId: bot.id,
    change: { target: "memory", action: "append", fact: `PRIVATE MEMORY FOR ${name}` },
  });
  return bot;
}

async function start(host: Host, bot: BotMetadata) {
  const { threadId } = await host.harness.behavior.callRpc("conversation_create", {
    botId: bot.id, request: request(),
  }) as { threadId: string };
  return threadId;
}


async function emitCreated(host: Host, thread: Thread) {
  host.threads.set(thread.id, thread);
  await host.harness.behavior.emitThreadEvent("thread.created", { thread });
}

function claim(host: Host, bot: BotMetadata) {
  return host.harness.behavior.callRpc("state_apply", {
    botId: bot.id, change: { target: "project", action: "own", projectId: "project" },
  });
}


function devin(host: Host, threadId: string) {
  return host.harness.behavior.resolveProviderEnv("acp-devin", {
    threadId, projectId: "project", hostId: "host-home",
  });
}

const fullTools = [
  "bot_read_skill", "bot_read_state", "bot_update_state",
  "memory_update", "memory_read", "memory_log", "memory_search",
];


it("gives an additional explicit bot conversation the full configuration on its first turn", async () => {
  const host = await setup();
  const bot = await createBot(host, "Harbor");
  await start(host, bot);
  const side = await start(host, bot);
  expect(host.initialConfigurations.find(({ threadId }) => threadId === side)?.tools)
    .toEqual(expect.arrayContaining(fullTools));
});

it("keeps a legacy project default empty when it was the bot's first linked thread", async () => {
  const host = await setup();
  const bot = await createBot(host, "Harbor");
  await claim(host, bot);
  const thread = makeThreadResponse({
    id: "old-project-chat", projectId: "project", createdAt: Date.now() + 10, status: "idle",
  });
  // Recreate a binding made by the pre-PR project-default route. Its binding exists,
  // but the thread_project_default table contains no row for it after upgrade.
  host.threads.set(thread.id, thread);
  host.store.setState("project_defaults_since", Number.MAX_SAFE_INTEGER);
  host.store.bind(thread.id, bot.id);
  expect((await host.turn(thread.id)).tools.map(({ name }) => name)).toEqual([]);
});

it("keeps a new handoff of a legacy project-default chat empty", async () => {
  const host = await setup();
  const bot = await createBot(host, "Harbor");
  await start(host, bot);
  await claim(host, bot);
  const source = makeThreadResponse({
    id: "old-project-chat", projectId: "project", createdAt: Date.now() + 10, status: "idle",
  });
  host.threads.set(source.id, source);
  host.store.setState("project_defaults_since", Number.MAX_SAFE_INTEGER);
  host.store.bind(source.id, bot.id);
  expect((await host.turn(source.id)).tools).toEqual([]);
  const cutover = Date.now() - 1_000;
  host.bb.storage.database().prepare("UPDATE thread_bound_at SET bound_at = ? WHERE thread_id = ?").run(cutover - 1, source.id);
  host.store.setState("project_defaults_since", cutover);
  const handoff = makeThreadResponse({
    id: "new-project-handoff", projectId: "project", status: "pending", createdAt: source.createdAt + 1,
    titleFallback: `Continue from @thread:${source.id}`,
  });
  await emitCreated(host, handoff);
  expect((await host.turn(handoff.id)).tools.map(({ name }) => name)).toEqual([]);
});

// Added in BOT-60: the same handoff when the legacy chat is the bot's first linked thread.
it("keeps a new handoff of a legacy project-default chat empty when it was the bot's first linked thread", async () => {
  const host = await setup();
  const bot = await createBot(host, "Harbor");
  await claim(host, bot);
  const source = makeThreadResponse({
    id: "old-project-chat", projectId: "project", createdAt: Date.now() + 10, status: "idle",
  });
  host.threads.set(source.id, source);
  host.store.setState("project_defaults_since", Number.MAX_SAFE_INTEGER);
  host.store.bind(source.id, bot.id);
  expect((await host.turn(source.id)).tools).toEqual([]);
  const cutover = Date.now() - 1_000;
  host.bb.storage.database().prepare("UPDATE thread_bound_at SET bound_at = ? WHERE thread_id = ?").run(cutover - 1, source.id);
  host.store.setState("project_defaults_since", cutover);
  const handoff = makeThreadResponse({
    id: "new-project-handoff", projectId: "project", status: "pending", createdAt: source.createdAt + 1,
    titleFallback: `Continue from @thread:${source.id}`,
  });
  await emitCreated(host, handoff);
  expect((await host.turn(handoff.id)).tools.map(({ name }) => name)).toEqual([]);
});

it("uses the assignee's Devin skills folder when moving a helper between bots", async () => {
  const host = await setup();
  const from = await createBot(host, "Harbor");
  const to = await createBot(host, "Jetty");
  const main = await start(host, from);
  await start(host, to);
  const helper = makeThreadResponse({
    id: "devin-helper", projectId: "project", status: "idle", providerId: "acp-devin",
    parentThreadId: main, createdAt: Date.now() + 10,
  });
  await emitCreated(host, helper);
  expect(await devin(host, helper.id)).toEqual([
    expect.objectContaining({ name: "HOME", value: `/skills/${from.id}/home` }),
  ]);
  await host.harness.behavior.callRpc("conversation_set_bot", { threadId: helper.id, botId: to.id });
  expect((await host.turn(helper.id)).tools.map(({ name }) => name)).toEqual(["bot_read_skill"]);
  expect(await devin(host, helper.id)).toEqual([
    expect.objectContaining({ name: "HOME", value: `/skills/${to.id}/home` }),
  ]);
});
