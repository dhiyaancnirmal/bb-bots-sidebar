// BOT-58 review of BOT-52: two defects, kept as their reviewer wrote them.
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
      return { root: `/skills/${botId}`, home: `/skills/${botId}/home`, linkedSkills: skillNames };
    },
  });
  hosts.push(host);
  host.store.setState("segments_since", 1);
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: [{
      id: "skill-review", name: "review", description: null, filePath: "/skills/review/SKILL.md",
      manageable: false, pluginId: null, provider: null, registrySkillId: null, scope: "bb-user" as const,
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


function claim(host: Host, bot: BotMetadata) {
  return host.harness.behavior.callRpc("state_apply", {
    botId: bot.id, change: { target: "project", action: "own", projectId: "project" },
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
