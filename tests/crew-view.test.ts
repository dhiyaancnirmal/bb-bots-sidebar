import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
async function setup() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Captain");
  const at = 1_000_000;
  const root = Object.assign(makeThreadResponse({ id: "root", projectId: "project", providerId: "acp-devin", environmentId: "env-root", createdAt: at, updatedAt: at + 10, status: "active", runtime: { displayStatus: "active" } }), { environmentHostId: "host-home" });
  const child = Object.assign(makeThreadResponse({ id: "child", parentThreadId: "root", projectId: "project", providerId: "swe", environmentId: "env-child", createdAt: at + 20, updatedAt: at + 30, status: "active", runtime: { displayStatus: "active" } }), { environmentHostId: "host-home" });
  const waiting = Object.assign(makeThreadResponse({ id: "waiting", parentThreadId: "child", projectId: "project", providerId: "swe", environmentId: "env-waiting", createdAt: at + 40, updatedAt: at + 50, status: "idle", runtime: { displayStatus: "idle" } }), { environmentHostId: "host-home", hasPendingInteraction: true });
  const error = Object.assign(makeThreadResponse({ id: "error", parentThreadId: "root", projectId: "project", providerId: "claude-code", environmentId: "env-error", createdAt: at + 60, updatedAt: at + 70, status: "error", runtime: { displayStatus: "error" } }), { environmentHostId: "host-home" });
  for (const thread of [root, child, waiting, error]) host.threads.set(thread.id, thread);
  host.store.bind("root", bot.id);
  host.executionOptions.set("root", { model: "swe-2-1-max", permissionMode: "auto", reasoningLevel: "high", serviceTier: "standard" });
  host.executionOptions.set("child", { model: "swe-2-flash", permissionMode: "auto", reasoningLevel: "medium", serviceTier: "standard" });
  return { host, bot, root, child, waiting, error };
}

describe("crew_view", () => {
  it("maps bots to ordered roots and nested live workers with host, project, model, elapsed time, and status", async () => {
    const { host, bot } = await setup();
    const view = await host.harness.behavior.callRpc("crew_view", null) as any;
    expect(view.truncated).toBe(false);
    const captain = view.bots.find((row: any) => row.botId === bot.id);
    expect(captain).toMatchObject({ name: "Captain", status: "waiting", primaryThreadId: "root", crewCount: 3, waitingCount: 1, errorCount: 1 });
    expect(captain.roots).toHaveLength(1);
    const root = captain.roots[0];
    expect(root).toMatchObject({ threadId: "root", hostId: "host-home", hostName: "Execution machine", projectId: "project", projectName: "Project project", providerId: "acp-devin", model: "swe-2-1-max", status: "working" });
    expect(root.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(root.children.map((row: any) => row.threadId).sort()).toEqual(["child", "error"]);
    const child = root.children.find((row: any) => row.threadId === "child");
    expect(child).toMatchObject({ model: "swe-2-flash", hostName: "Execution machine", status: "working" });
    expect(child.children[0]).toMatchObject({ threadId: "waiting", status: "waiting", parentThreadId: "child" });
    expect(root.children.find((row: any) => row.threadId === "error")).toMatchObject({ status: "error" });
  });

  it("uses manual root order for the primary thread and enriches environment PR badges when the optional plugin answers", async () => {
    const { host, bot } = await setup();
    const second = Object.assign(makeThreadResponse({ id: "second-root", projectId: "project", providerId: "codex", environmentId: "env-second", createdAt: 2_000_000, status: "idle", runtime: { displayStatus: "idle" } }), { environmentHostId: "host-home" });
    host.threads.set(second.id, second);
    host.store.bind("second-root", bot.id);
    host.store.mutate(bot.id, (current) => ({ ...current, threadOrder: ["second-root", "root"] }));
    host.pluginRpcHandlers.set("bb--github-pr-status/pullRequests", (input) => {
      expect(input).toEqual({ keys: expect.arrayContaining(["env-root", "env-second"]) });
      return { "env-root": { outcome: "available", pullRequest: { number: 42, title: "Ship crews", url: "https://example.test/pr/42", state: "open" } } };
    });
    const view = await host.harness.behavior.callRpc("crew_view", null) as any;
    const captain = view.bots.find((row: any) => row.botId === bot.id);
    expect(captain.primaryThreadId).toBe("second-root");
    const root = captain.roots.find((row: any) => row.threadId === "root");
    expect(root.pullRequest).toEqual({ number: 42, title: "Ship crews", url: "https://example.test/pr/42", state: "open" });
    expect(captain.roots.find((row: any) => row.threadId === "second-root").pullRequest).toBeNull();
  });

  it("keeps empty bots and omits archived/detached or unowned threads without failing when PR data is unavailable", async () => {
    const { host, bot } = await setup();
    const empty = await host.create("Empty");
    const detached = makeThreadResponse({ id: "detached", parentThreadId: "root", projectId: "project" });
    host.threads.set(detached.id, detached);
    host.store.reassign("detached", [], null, null);
    const view = await host.harness.behavior.callRpc("crew_view", null) as any;
    expect(view.bots.map((row: any) => row.botId)).toEqual(expect.arrayContaining([bot.id, empty.id]));
    expect(view.bots.find((row: any) => row.botId === empty.id)).toMatchObject({ status: "idle", primaryThreadId: null, crewCount: 0, roots: [] });
    expect(JSON.stringify(view.bots.find((row: any) => row.botId === bot.id))).not.toContain("detached");
  });
});
