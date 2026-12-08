// Regression coverage for BOT-75: recurring error elimination, deadline degradation, and N+1 cache contracts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { bot as baseBot } from "./fixtures";
import { createProviderSkillHomes } from "../lib/provider-skill-homes";
import { registerProviderEnv } from "../lib/provider-env";
import { createBotStore } from "../lib/bot-store";
import { createMessageLanes } from "../lib/message-lanes-server";
import { createRoutines } from "../lib/routines-server";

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

  it("unions awaitingIds across coalesced orders in either arrival order, tracks distinct groups, and stops retries on dispose", async () => {
    vi.useFakeTimers();
    try {
      let releaseFirst!: () => void;
      let holdFirst = true;
      let listCalls = 0;
      let visibleRows: { id: string; state: string; groupWithNext: boolean; initiator: string; senderThreadId: string | null; originPluginId: string | null; sendAt: number | null; content: unknown[]; model: string; reasoningLevel: string; permissionMode: string; serviceTier: string }[] = [];
      const row = (id: string) => ({
        id, state: "queued", groupWithNext: false, initiator: "plugin", senderThreadId: "bot-a",
        originPluginId: "bots-sidebar", sendAt: null, content: [], model: "m", reasoningLevel: "medium",
        permissionMode: "accept-edits", serviceTier: "standard",
      });

      const fake = createFakePluginHost({
        pluginId: "bots-sidebar",
        agentSkillIds: ["bots-sidebar"],
        sdk: {
          threads: {
            queuedMessages: {
              list: async () => {
                listCalls += 1;
                if (holdFirst) {
                  holdFirst = false;
                  await new Promise<void>((resolve) => { releaseFirst = resolve; });
                }
                return visibleRows;
              },
              reorder: async () => visibleRows,
              setGroupBoundary: async () => visibleRows,
            },
            queue: { list: async () => [] },
          },
        },
      });
      disposers.push(() => fake.harness.lifecycle.dispose());
      const lanes = createMessageLanes(fake.bb);

      // Start an active pass so subsequent calls queue into pendingOrders.
      const first = fake.harness.behavior.emitThreadEvent("message.queued", {
        entry: { id: "seed", threadId: "t1", state: "queued" } as never,
      });
      // Queue plain order(t1, 0), then scheduleOrder(["g1"]), then plain order(t1, 0), then scheduleOrder(["g2"]).
      const plainBefore = fake.harness.behavior.emitThreadEvent("message.queued", {
        entry: { id: "p1", threadId: "t1", state: "queued" } as never,
      });
      lanes.scheduleOrder("t1", ["g1"]);
      await vi.advanceTimersByTimeAsync(0);
      const plainAfter = fake.harness.behavior.emitThreadEvent("message.queued", {
        entry: { id: "p2", threadId: "t1", state: "queued" } as never,
      });
      lanes.scheduleOrder("t1", ["g2"]);
      await vi.advanceTimersByTimeAsync(0);

      // Release first pass: all four callers coalesce into one trailing pass (call #2).
      releaseFirst();
      await Promise.all([first, plainBefore, plainAfter]);
      expect(listCalls).toBe(2);

      // Neither g1 nor g2 is visible yet -> 100ms retry fires (call #3); reveal only g1.
      visibleRows = [row("g1")];
      await vi.advanceTimersByTimeAsync(100);
      expect(listCalls).toBe(3);

      // g2 is still missing -> must NOT stop early just because g1 reappeared (call #4).
      await vi.advanceTimersByTimeAsync(100);
      expect(listCalls).toBe(4);

      // Dispose before next 100ms retry fires -> no further polling after dispose.
      await fake.harness.lifecycle.dispose();
      disposers.pop();
      await vi.advanceTimersByTimeAsync(500);
      expect(listCalls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("worker-board mid-scan unarchive and short TTL", () => {
  it("refuses to cache a closed task when thread.unarchived fires mid-scan and expires entries after 60s with unchanged updatedAt", async () => {
    const host = await startBackend();
    const lead = await host.create("Lead");
    host.threads.set("lead-chat", makeThreadResponse({ id: "lead-chat", projectId: "project", title: "Lead", status: "idle" }));
    host.store.bind("lead-chat", lead.id);
    host.threads.set("closed-w", makeThreadResponse({ id: "closed-w", projectId: "project", parentThreadId: "lead-chat", status: "idle", archivedAt: 1000 }));

    let releaseThreads!: () => void;
    let holdClosedList = true;
    host.harness.inspection.sdk.stub("threads.list", async ({ threadIds, archived = false }: { threadIds?: string[]; archived?: boolean } = {}) => {
      const snapshot = [...host.threads.values()];
      if (holdClosedList && !archived && threadIds?.includes("closed-w")) {
        holdClosedList = false;
        await new Promise<void>((resolve) => { releaseThreads = resolve; });
      }
      return snapshot.filter((row) => Boolean(row.archivedAt) === archived && (!threadIds || threadIds.includes(row.id)));
    });

    const scanned: string[] = [];
    host.installedPlugins.push({ id: "tasks", enabled: true });
    host.pluginRpcHandlers.set("tasks/listAllTasks", () => ({
      tasks: [
        { id: "t-closed", key: "BOT-9", title: "Closed", status: "done", projectKey: "BOT", labelIds: [], updatedAt: "2026-12-01T00:00:00.000Z" },
      ],
    }));
    host.pluginRpcHandlers.set("tasks/listTaskThreads", (input) => {
      const { taskId } = input as { taskId: string };
      scanned.push(taskId);
      return { taskThreads: [{ threadId: "closed-w" }] };
    });
    host.pluginRpcHandlers.set("tasks/labelsByProject", () => ({}));

    const board = () => host.harness.behavior.runCli(["board", "--json"], { threadId: "lead-chat", projectId: "project" });

    // Start scan while closed-w is still archived; unarchive mid-scan before liveThreads resolves.
    const inflight = board();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reopened = { ...host.threads.get("closed-w")!, archivedAt: null, status: "active" as const };
    host.threads.set("closed-w", reopened);
    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: reopened });
    releaseThreads();
    await inflight;

    // Even if re-archived before the next scan, the mid-scan unarchive prevented caching the stale snapshot.
    scanned.length = 0;
    await board();
    expect(scanned).toEqual(["t-closed"]);

    // Archive closed-w cleanly, mark reopen reported, confirm warm hit within 60s, then expire past 60s with same updatedAt.
    host.threads.set("closed-w", { ...reopened, archivedAt: 2000, status: "idle" });
    host.bb.storage.database().prepare("UPDATE worker_reopened SET reported_at = 2000 WHERE thread_id = 'closed-w'").run();
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow);
    try {
      scanned.length = 0;
      await board();
      expect(scanned).toEqual(["t-closed"]);

      scanned.length = 0;
      await board();
      expect(scanned).toEqual([]);

      nowSpy.mockReturnValue(realNow + 61_000);
      scanned.length = 0;
      await board();
      expect(scanned).toEqual(["t-closed"]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("routines sweep lock ordering and reconcile freshness", () => {
  function makeSerial() {
    const locks = new Map<string, Promise<unknown>>();
    return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      const prev = locks.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(fn);
      locks.set(key, next);
      try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
    };
  }

  it("reads allMainConversations inside serial(HOLDS) so sweep cannot revert a concurrent harness switch", async () => {
    const fake = createFakePluginHost({
      pluginId: "bots-sidebar",
      agentSkillIds: ["bots-sidebar"],
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "project", providerId: "claude-code", environmentId: null }),
          defaultExecutionOptions: async () => ({ model: "claude-sonnet", reasoningLevel: "medium", permissionMode: "accept-edits" }),
        },
      },
    });
    disposers.push(() => fake.harness.lifecycle.dispose());

    const store = createBotStore(fake.bb);
    store.save({ ...baseBot, id: "bot_1", name: "Atlas", linkedProjectIds: ["project"] });
    store.routines.routines.insert({ automationId: "auto_1", botId: "bot_1", projectId: "project", quietEnabled: false });

    let currentMain = "thr_old";
    let targetThreadId = "thr_old";
    let releaseSwitch!: () => void;
    let holdSwitch = true;
    const events: string[] = [];

    const bridge = {
      availability: async () => ({ available: true as const }),
      get: async () => {
        if (holdSwitch) {
          holdSwitch = false;
          events.push("switch:hold");
          await new Promise<void>((resolve) => { releaseSwitch = resolve; });
        }
        return {
          id: "auto_1", name: "Daily", enabled: true,
          trigger: { triggerType: "cron", cron: "0 9 * * *" },
          execution: { mode: "agent", prompt: "hi", targetThreadId, providerId: "claude-code", model: "claude-sonnet", reasoningLevel: "medium", permissionMode: "accept-edits", environment: { type: "project-default" } },
        };
      },
      update: async ({ execution }: { execution?: { targetThreadId?: string } }) => {
        if (execution?.targetThreadId) {
          targetThreadId = execution.targetThreadId;
          events.push(`update:${targetThreadId}`);
        }
      },
      pause: async () => undefined,
      resume: async () => undefined,
      delete: async () => undefined,
      create: async () => ({ id: "new" }),
      runNow: async () => undefined,
    };

    const routines = createRoutines(fake.bb, {
      store,
      bridge: bridge as never,
      publish: () => undefined,
      serial: makeSerial(),
      mainConversation: async () => currentMain,
      allMainConversations: async () => {
        events.push(`allMain:${currentMain}`);
        return new Map([["bot_1", currentMain]]);
      },
      personalProjectId: async () => "personal",
      roleOf: async () => null,
      onRoutineThread: () => undefined,
    });

    // Harness switch holds HOLDS while moving targetThreadId from thr_old -> thr_new.
    const retarget = routines.retargetMain("bot_1", "thr_new");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sweeping = routines.sweep();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // sweep() must not snapshot allMainConversations before retargetMain releases HOLDS.
    expect(events).toEqual(["switch:hold"]);

    currentMain = "thr_new";
    releaseSwitch();
    await Promise.all([retarget, sweeping]);
    expect(targetThreadId).toBe("thr_new");
    expect(events).toEqual(["switch:hold", "update:thr_new", "allMain:thr_new"]);
  });

  it("re-reads store.get across awaits in reconcile and never overwrites a done check-back to cancelled on 404", async () => {
    const fake = createFakePluginHost({ pluginId: "bots-sidebar", agentSkillIds: ["bots-sidebar"] });
    disposers.push(() => fake.harness.lifecycle.dispose());

    const store = createBotStore(fake.bb);
    store.save({ ...baseBot, id: "bot_1", name: "Atlas", sectionId: "sec_paused", linkedProjectIds: ["project"] });
    store.save({ ...baseBot, id: "bot_2", name: "Nova", sectionId: null, linkedProjectIds: ["project"] });
    store.routines.holds.add("section", "sec_paused", null);
    store.routines.holds.add("bot", "bot_2", null);
    store.routines.routines.insert({ automationId: "auto_r1", botId: "bot_1", projectId: "project", quietEnabled: false });
    store.routines.checkBacks.insert({ id: "cb_1", botId: "bot_2", threadId: "t2", projectId: "project", automationId: "auto_cb1", dueAt: Date.now() + 60_000, createdAt: Date.now(), note: "check", condition: null });

    const pausedAutomations: string[] = [];
    const bridge = {
      availability: async () => ({ available: true as const }),
      get: async () => {
        // Move bot_1 out of the paused section while bridge.get is in flight.
        store.save({ ...store.require("bot_1"), sectionId: null, updatedAt: Date.now() + 10 });
        return {
          id: "auto_r1", name: "Daily", enabled: true,
          trigger: { triggerType: "cron", cron: "0 9 * * *" },
          execution: { mode: "agent", prompt: "hi" },
        };
      },
      pause: async ({ automationId }: { automationId: string }) => {
        pausedAutomations.push(automationId);
        if (automationId === "auto_cb1") {
          // Check-back finishes and its one-shot automation disappears while bridge.pause is in flight.
          store.routines.checkBacks.setStatus("cb_1", "done", ["pending"]);
          throw new Error("HTTP 404: Automation not found");
        }
      },
      resume: async () => undefined,
      update: async () => undefined,
      delete: async () => undefined,
      create: async () => ({ id: "new" }),
      runNow: async () => undefined,
    };

    const routines = createRoutines(fake.bb, {
      store,
      bridge: bridge as never,
      publish: () => undefined,
      serial: makeSerial(),
      mainConversation: async () => null,
      personalProjectId: async () => "personal",
      roleOf: async () => null,
      onRoutineThread: () => undefined,
    });

    await routines.reconcile();
    // bot_1 moved out of sec_paused during bridge.get -> must NOT pause its routine.
    expect(pausedAutomations).not.toContain("auto_r1");
    expect(store.routines.routines.get("auto_r1")?.pausedByHold).toBe(false);
    // cb_1 transitioned to done before 404 landed -> must stay done, NOT cancelled.
    expect(store.routines.checkBacks.get("cb_1")?.status).toBe("done");
  });
});
