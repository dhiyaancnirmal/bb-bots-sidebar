import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
async function setup() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  const thread = makeThreadResponse({ id: "captain", projectId: "project" });
  host.threads.set(thread.id, thread);
  host.store.bind(thread.id, bot.id);
  return { host, bot, thread, run: host.harness.behavior.runCli.bind(host.harness.behavior) };
}
const json = (result: { stdout?: string }) => JSON.parse(result.stdout!);

describe("bots board and tasks CLI", () => {
  it("posts, reads, lists channels, and renders bounded human output", async () => {
    const { run } = await setup();
    const posted = json(await run(["board", "post", "Swarm is green", "--kind", "status", "--thread", "captain", "--json"]));
    expect(posted.message).toMatchObject({ kind: "status", body: "Swarm is green", authorBotId: expect.any(String), authorThreadId: "captain" });
    const read = json(await run(["board", "read", "general", "--kind", "status", "--json"]));
    expect(read.channel.slug).toBe("general");
    expect(read.messages.map((row: { id: string }) => row.id)).toEqual([posted.message.id]);
    const channels = json(await run(["board", "channels", "--json"]));
    expect(channels.channels.map((row: { slug: string }) => row.slug)).toEqual(["general", "decisions"]);
    const human = await run(["board", "read", "general"]);
    expect(human.stdout).toContain("ACTIVE CLAIMS");
    expect(human.stdout).toContain("Swarm is green");
  });

  it("claims and releases resources with owning-thread attribution and conflict output", async () => {
    const { host, run } = await setup();
    const otherBot = await host.create("Nova");
    host.threads.set("other", makeThreadResponse({ id: "other", projectId: "project" }));
    host.store.bind("other", otherBot.id);
    const claimed = json(await run(["board", "claim", "file:src/a.ts", "file", "Editing A", "--thread", "captain", "--ttl-ms", "60000", "--json"]));
    expect(claimed).toMatchObject({ status: "claimed", claim: { ownerThreadId: "captain", active: true } });
    const conflict = json(await run(["board", "claim", "file:src/a.ts", "file", "Collision", "--thread", "other", "--json"]));
    expect(conflict).toMatchObject({ status: "conflict", claim: { ownerThreadId: "captain" } });
    const claims = json(await run(["board", "claims", "--json"]));
    expect(claims.total).toBe(1);
    expect(claims.claims[0]).toMatchObject({ resourceKey: "file:src/a.ts", channelSlug: "general" });
    expect((await run(["board", "release", "--resource-key", "file:src/a.ts", "--thread", "other"])).exitCode).toBe(1);
    const released = json(await run(["board", "release", "--resource-key", "file:src/a.ts", "--thread", "captain", "--json"]));
    expect(released).toMatchObject({ changed: true, claim: { active: false } });
    expect((await run(["board", "claim", "lane:orphan", "lane", "No thread", "--json"])).exitCode).toBe(1);
    const forced = json(await run(["board", "claim", "lane:force", "lane", "Force release", "--thread", "captain", "--json"]));
    expect(forced.status).toBe("claimed");
    expect(json(await run(["board", "release", "--claim-id", forced.claim.id, "--force", "--json"]))).toMatchObject({ changed: true });
  });

  it("lists and resolves decisions, converting one into a provenance-linked task", async () => {
    const { host, thread, run } = await setup();
    const created = await host.harness.behavior.callRpc("board_decision", { title: "Use leases", summary: "Atomic ownership", authorThreadId: thread.id }) as { decision: { id: string } };
    const pending = json(await run(["board", "decisions", "--json"]));
    expect(pending.decisions.map((row: { id: string }) => row.id)).toEqual([created.decision.id]);
    const resolved = json(await run(["board", "resolve", created.decision.id, "converted", "--note", "Approved", "--task-priority", "p0", "--task-tag", "swarm,backend", "--json"]));
    expect(resolved.decision).toMatchObject({ status: "converted", resolutionNote: "Approved" });
    expect(resolved.task).toMatchObject({ sourceDecisionId: created.decision.id, priority: "p0", tags: ["swarm", "backend"] });
    expect((await run(["board", "resolve", created.decision.id, "approved"])).exitCode).toBe(1);
  });

  it("adds, filters, updates, and clears board tasks through JSON and human output", async () => {
    const { bot, run } = await setup();
    const added = json(await run(["tasks", "add", "Build swarm CLI", "--notes", "Board first", "--priority", "p1", "--tag", "swarm", "--project", "project", "--bot", bot.id, "--thread", "captain", "--json"]));
    expect(added.task).toMatchObject({ title: "Build swarm CLI", status: "triage", priority: "p1", projectId: "project", botId: bot.id, linkedThreadId: "captain" });
    const filtered = json(await run(["tasks", "list", "--status", "triage", "--priority", "p1", "--tag", "swarm", "--project", "project", "--json"]));
    expect(filtered.total).toBe(1);
    expect((await run(["tasks", "update", added.task.id, "--bot", "--unassigned"])).exitCode).toBe(1);
    const updated = json(await run(["tasks", "update", added.task.id, "--status", "done", "--priority", "p0", "--unassigned", "--no-thread", "--json"]));
    expect(updated.task).toMatchObject({ status: "done", priority: "p0", botId: null, linkedThreadId: null });
    const done = json(await run(["tasks", "list", "--status", "done", "--unassigned", "--json"]));
    expect(done.tasks.map((row: { id: string }) => row.id)).toEqual([added.task.id]);
    const human = await run(["tasks", "list"]);
    expect(human.stdout).toContain("Build swarm CLI");
    expect((await run(["tasks", "update", added.task.id, "--json"])).exitCode).toBe(1);
  });
});
