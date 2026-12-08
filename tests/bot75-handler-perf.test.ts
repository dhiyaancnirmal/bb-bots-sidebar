// Regression coverage for BOT-75: recurring error elimination, deadline degradation, and N+1 cache contracts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { bot as baseBot } from "./fixtures";
import { createProviderSkillHomes } from "../lib/provider-skill-homes";
import { registerProviderEnv } from "../lib/provider-env";
import { createBotStore } from "../lib/bot-store";

vi.mock("../lib/github-pr", async (original) => ({
  ...await original<typeof import("../lib/github-pr")>(),
  readGithubPullRequest: vi.fn(async () => null),
}));

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((fn) => fn()));
});

async function startBackend() {
  const host = await backend();
  disposers.push(() => host.harness.lifecycle.dispose());
  return host;
}

describe("bot_read_skill structured errors and name resolution", () => {
  it("returns an isError tool result without calling skills.list when the bot has no selected skills", async () => {
    const host = await startBackend();
    const bot = await host.create("Orion");
    host.threads.set("conv", makeThreadResponse({ id: "conv", projectId: "project", title: "conv" }));
    host.store.bind("conv", bot.id);

    const listSpy = vi.fn(async () => ({ skills: [] }));
    host.harness.inspection.sdk.stub("skills.list", listSpy);

    const result = await host.harness.behavior.callAgentTool(
      "bot_read_skill",
      { skillId: "skill_deadbeef" },
      { threadId: "conv", projectId: "project" },
    );
    expect(result).toEqual({
      content: [{ type: "text", text: expect.stringMatching(/outside the bot's selection/i) }],
      isError: true,
    });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("resolves a unique selected skill by name and returns isError for unselected skills", async () => {
    const host = await startBackend();
    const bot = await host.create("Vega");
    host.store.save({ ...host.store.require(bot.id), skillIds: ["skill_abc123"] });
    host.threads.set("conv", makeThreadResponse({ id: "conv", projectId: "project", title: "conv" }));
    host.store.bind("conv", bot.id);

    host.harness.inspection.sdk.stub("skills.list", async () => ({
      skills: [
        { id: "skill_abc123", name: "deploy-check", description: "Checks deploys", filePath: "/home/u/.agents/skills/deploy-check/SKILL.md", manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const },
        { id: "skill_other9", name: "other-skill", description: "Other", filePath: "/home/u/.agents/skills/other-skill/SKILL.md", manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const },
      ],
    }));
    host.harness.inspection.sdk.stub("skills.getContent", async ({ skillId }: { skillId: string }) => ({
      skillId, path: "SKILL.md", content: "# Deploy check\n",
    }));
    host.harness.inspection.sdk.stub("skills.listFiles", async () => ({ files: [{ path: "SKILL.md", size: 15 }] }));

    const found = await host.harness.behavior.callAgentTool(
      "bot_read_skill",
      { skillId: "deploy-check" },
      { threadId: "conv", projectId: "project" },
    );
    expect(JSON.parse(String(found))).toMatchObject({ skill: "deploy-check", path: "SKILL.md", content: "# Deploy check\n" });

    const denied = await host.harness.behavior.callAgentTool(
      "bot_read_skill",
      { skillId: "other-skill" },
      { threadId: "conv", projectId: "project" },
    );
    expect(denied).toEqual({
      content: [{ type: "text", text: expect.stringMatching(/outside the bot's selection/i) }],
      isError: true,
    });
  });
});

describe("missing thread 404 resilience", () => {
  it("handles deleted threads without throwing in thread_bot, harness_context, and thread.created", async () => {
    const host = await startBackend();

    await expect(host.harness.behavior.callRpc("thread_bot", { threadId: "deleted-thread" }))
      .resolves.toMatchObject({ botId: null });
    await expect(host.harness.behavior.callRpc("harness_context", { threadId: "deleted-thread" }))
      .resolves.toBeNull();

    const orphanFork = makeThreadResponse({
      id: "fork-of-deleted",
      projectId: "project",
      sourceThreadId: "deleted-source",
      title: "Fork",
    });
    host.threads.set(orphanFork.id, orphanFork);
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.created", { thread: orphanFork });
    expect(errors).toEqual([]);
  });
});

describe("provider-skill-homes SWR and outer deadline budget", () => {
  it("serves warm views without calling skills.list, refreshes stale views in background, and degrades under slow hosts", async () => {
    let clock = 1_000_000;
    let listCalls = 0;
    let releaseHost!: () => void;
    let holdHost = false;
    let hostCalls = 0;

    const fake = createFakePluginHost({
      pluginId: "bots-sidebar",
      agentSkillIds: ["bots-sidebar"],
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "project", createdAt: clock }),
        },
        skills: {
          list: async () => {
            listCalls += 1;
            return {
              skills: [{
                id: "skill-1", name: "alpha", description: "Alpha",
                filePath: "/home/u/.agents/skills/alpha/SKILL.md",
                manageable: false, pluginId: null, providers: [], registrySkillId: null, scope: "bb-user" as const,
              }],
            };
          },
        },
      },
    });
    disposers.push(() => fake.harness.lifecycle.dispose());

    const store = createBotStore(fake.bb);
    store.setState("skill_homes_enabled_at", clock - 10_000);
    store.save({ ...baseBot, id: "bot_1", name: "Nova", hostId: "host-a", skillIds: ["skill-1"], updatedAt: clock - 10_000 });

    const hostClient = {
      call: async (_method: "prepareSkillHome", input: { botId: string; skillNames: string[] }) => {
        hostCalls += 1;
        if (holdHost) await new Promise<void>((resolve) => { releaseHost = resolve; });
        return {
          root: `/homes/${input.botId}`,
          home: `/homes/${input.botId}/home`,
          linkedSkills: input.skillNames,
          codexHome: "/home/u/.codex",
          claude: { configDir: `/homes/${input.botId}/claude`, secureStorageDir: "" },
        };
      },
    };

    const skillHomes = createProviderSkillHomes({
      bb: fake.bb,
      store,
      skillBot: async () => "bot_1",
      now: () => clock,
      refreshMs: 60_000,
      deadlineMs: 30,
      hostClient: hostClient as never,
    });
    registerProviderEnv(
      fake.bb,
      [
        skillHomes,
        { providerIds: () => ["acp-devin"], resolve: async () => [{ name: "BB_CLI", value: "/opt/bb/bb", reason: "fast contributor" }] },
      ],
      { deadlineMs: 50 },
    );

    // Cold slow host degrades within deadline while preserving fast sibling entries.
    holdHost = true;
    const degraded = await fake.harness.behavior.resolveProviderEnv("acp-devin", {
      threadId: "thr-1", projectId: "project", hostId: "host-a",
    });
    expect(degraded).toEqual([{ name: "BB_CLI", value: "/opt/bb/bb", reason: "fast contributor" }]);

    // Late host reply warms the cache for the next turn without extra skills.list RPCs.
    holdHost = false;
    releaseHost();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listsAfterWarm = listCalls;
    const warm = await fake.harness.behavior.resolveProviderEnv("acp-devin", {
      threadId: "thr-1", projectId: "project", hostId: "host-a",
    });
    expect(warm).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "HOME", value: "/homes/bot_1/home" }),
      { name: "BB_CLI", value: "/opt/bb/bb", reason: "fast contributor" },
    ]));
    expect(listCalls).toBe(listsAfterWarm);
    expect(hostCalls).toBe(1);

    // Stale cache serves immediately while triggering one background refresh.
    clock += 61_000;
    holdHost = true;
    const stale = await fake.harness.behavior.resolveProviderEnv("acp-devin", {
      threadId: "thr-1", projectId: "project", hostId: "host-a",
    });
    expect(stale).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "HOME", value: "/homes/bot_1/home" }),
    ]));
    holdHost = false;
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseHost?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hostCalls).toBe(2);
  });
});

describe("worker-board closed-task cache and lead-stall-watch idle skip", () => {
  it("skips rescanning settled closed tasks until updatedAt changes or thread.unarchived fires", async () => {
    const host = await startBackend();
    const lead = await host.create("Lead");
    host.threads.set("lead-chat", makeThreadResponse({ id: "lead-chat", projectId: "project", title: "Lead", status: "idle" }));
    host.store.bind("lead-chat", lead.id);
    host.threads.set("open-w", makeThreadResponse({ id: "open-w", projectId: "project", parentThreadId: "lead-chat", status: "active" }));
    host.threads.set("closed-w", makeThreadResponse({ id: "closed-w", projectId: "project", parentThreadId: "lead-chat", status: "idle", archivedAt: 1000 }));

    let closedUpdatedAt = "2026-12-01T00:00:00.000Z";
    const scannedTaskIds: string[] = [];
    host.installedPlugins.push({ id: "tasks", enabled: true });
    host.pluginRpcHandlers.set("tasks/listAllTasks", () => ({
      tasks: [
        { id: "t-open", key: "BOT-1", title: "Open", status: "in_progress", projectKey: "BOT", labelIds: [], updatedAt: "2026-12-08T00:00:00.000Z" },
        { id: "t-closed", key: "BOT-2", title: "Closed", status: "done", projectKey: "BOT", labelIds: [], updatedAt: closedUpdatedAt },
      ],
    }));
    host.pluginRpcHandlers.set("tasks/listTaskThreads", (input) => {
      const { taskId } = input as { taskId: string };
      scannedTaskIds.push(taskId);
      return { taskThreads: [{ threadId: taskId === "t-open" ? "open-w" : "closed-w" }] };
    });
    host.pluginRpcHandlers.set("tasks/labelsByProject", () => ({}));

    const board = () => host.harness.behavior.runCli(["board", "--json"], { threadId: "lead-chat", projectId: "project" });

    // Cold scan visits both tasks.
    await board();
    expect(scannedTaskIds).toEqual(["t-open", "t-closed"]);

    // Warm scan skips settled closed task.
    scannedTaskIds.length = 0;
    await board();
    expect(scannedTaskIds).toEqual(["t-open"]);

    // Changing updatedAt invalidates the settled entry.
    closedUpdatedAt = "2026-12-08T01:00:00.000Z";
    scannedTaskIds.length = 0;
    await board();
    expect(scannedTaskIds).toEqual(["t-open", "t-closed"]);

    // Re-settled, then thread.unarchived evicts the closed task immediately.
    scannedTaskIds.length = 0;
    await board();
    expect(scannedTaskIds).toEqual(["t-open"]);

    const reopened = { ...host.threads.get("closed-w")!, archivedAt: null, status: "active" as const };
    host.threads.set("closed-w", reopened);
    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: reopened });
    scannedTaskIds.length = 0;
    await board();
    expect(scannedTaskIds).toEqual(["t-open", "t-closed"]);

    // lead-stall-watch skips threads.events.list when leads are idle.
    const eventsSpy = vi.fn(async () => ({ events: [], hasMore: false }));
    host.harness.inspection.sdk.stub("threads.events.list", eventsSpy);
    await host.harness.behavior.runSchedule("lead-stall-watch");
    expect(eventsSpy).not.toHaveBeenCalled();
  });
});

describe("message-lanes fast paths and routines empty-hold skip", () => {
  it("skips queuedMessages.list on empty thread.idle, coalesces message.queued bursts, ignores 404, and skips SDK calls on thread.active without holds", async () => {
    const host = await startBackend();
    const idleThread = makeThreadResponse({ id: "thr-idle", projectId: "project", status: "idle", queuedMessageCount: 0 });
    host.threads.set(idleThread.id, idleThread);

    let queueListCalls = 0;
    let releaseList!: () => void;
    let holdFirst = false;
    host.harness.inspection.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => {
      queueListCalls += 1;
      if (threadId === "missing-thr") throw new Error("HTTP 404: Thread not found");
      if (holdFirst) {
        holdFirst = false;
        await new Promise<void>((resolve) => { releaseList = resolve; });
      }
      return host.queuedMessages.get(threadId) ?? [];
    });

    // Empty thread.idle without held/typed state makes zero queuedMessages.list calls.
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: idleThread, lastAssistantText: "ok" });
    expect(queueListCalls).toBe(0);

    // 5 concurrent message.queued events coalesce into 1 active + 1 trailing pass (2 total).
    holdFirst = true;
    const burst = Array.from({ length: 5 }, (_, i) =>
      host.harness.behavior.emitThreadEvent("message.queued", {
        entry: { id: `q${i}`, threadId: idleThread.id, state: "queued" } as never,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseList();
    await Promise.all(burst);
    expect(queueListCalls).toBeLessThanOrEqual(2);

    // 404 on a vanished thread neither throws nor records errors.
    const vanished = await host.harness.behavior.emitThreadEvent("message.queued", {
      entry: { id: "q-gone", threadId: "missing-thr", state: "queued" } as never,
    });
    expect(vanished.errors).toEqual([]);

    // thread.active with zero pause holds skips threads.get / threads.stop.
    const getSpy = vi.fn(async () => idleThread);
    host.harness.inspection.sdk.stub("threads.get", getSpy);
    await host.harness.behavior.emitThreadEvent("thread.active", { thread: { ...idleThread, status: "active" } });
    expect(getSpy).not.toHaveBeenCalled();
  });
});
