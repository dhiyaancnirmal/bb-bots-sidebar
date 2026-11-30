import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { BOT_STORE_MIGRATIONS, createBotStore } from "../lib/bot-store";
import { SWARM_BOARD_MIGRATIONS } from "../lib/swarm-board";
import { avatar, backend, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });
async function setup() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  const first = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  const second = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  return { host, bot, first, second };
}
const call = (host: Awaited<ReturnType<typeof backend>>, method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<any>;
const tool = async (host: Awaited<ReturnType<typeof backend>>, name: string, input: unknown, threadId: string) =>
  JSON.parse(await host.harness.behavior.callAgentTool(name, input, { threadId, projectId: "project" }) as string);

it("migrates an existing latest-schema database additively, preserving bot and ownership rows", async () => {
  const host = createFakePluginHost({ pluginId: "bots-sidebar", agentSkillIds: ["bots-sidebar"] });
  try {
    const db = host.bb.storage.database();
    const firstSwarm = BOT_STORE_MIGRATIONS.indexOf(SWARM_BOARD_MIGRATIONS[0]!);
    expect(firstSwarm).toBeGreaterThan(0);
    host.bb.storage.migrate(db, BOT_STORE_MIGRATIONS.slice(0, firstSwarm));
    const sampleBot = {
      id: "bot_migration", name: "Migration", role: "Owner", avatar, hostId: "host-home", stateReady: true,
      legacyHomeProjectId: null, linkedProjectIds: ["project"], mainThreadId: null, hiddenUntilActivity: false,
      hiddenAt: null, threadOrder: [], sectionId: null, order: 0, soul: "Preserve me", agents: "", memory: "",
      settings: {}, stateHashes: { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null },
      updatedAt: 1, legacyProjectId: null,
    };
    db.prepare("INSERT INTO bots(id,data) VALUES (?,?)").run(sampleBot.id, JSON.stringify(sampleBot));
    db.prepare("INSERT INTO bot_project_owners(project_id,bot_id,assigned_at) VALUES (?,?,?)").run("project", sampleBot.id, 1);
    createBotStore(host.bb);
    expect((db.prepare("SELECT data FROM bots WHERE id = ?").get(sampleBot.id) as { data: string }).data).toContain("Preserve me");
    expect(db.prepare("SELECT project_id AS projectId FROM bot_project_owners").all()).toEqual([{ projectId: "project" }]);
    const channels = db.prepare("SELECT slug, project_id AS projectId FROM board_channels ORDER BY slug").all() as { slug: string; projectId: string | null }[];
    expect(channels).toEqual([{ slug: "decisions", projectId: null }, { slug: "general", projectId: null }]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'board_%' ORDER BY name").all() as { name: string }[];
    expect(tables.map((row) => row.name)).toEqual(["board_channels", "board_claims", "board_decisions", "board_messages", "board_tasks"]);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('board_channels_project_slug_unique','board_claims_one_active_resource') ORDER BY name").all() as { name: string }[];
    expect(indexes).toHaveLength(2);
    expect((db.prepare("SELECT COUNT(*) AS count FROM _bb_migrations").get() as { count: number }).count).toBe(BOT_STORE_MIGRATIONS.length);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("allows only one active global owner for colliding claims, even across channels", async () => {
  const { host, bot, first } = await setup();
  const otherBot = await host.create("Nova");
  const other = await call(host, "conversation_create", { botId: otherBot.id, request: request() }) as { threadId: string };
  const mine = await call(host, "board_claim", { channel: "general", resourceKey: "file:src/index.ts", scope: "file", summary: "Editing index", ttlMs: 60_000, ownerThreadId: first.threadId });
  expect(mine.status).toBe("claimed");
  expect(mine.claim).toMatchObject({ ownerBotId: bot.id, ownerThreadId: first.threadId, active: true });
  await call(host, "board_channel_create", { slug: "project-lane", name: "Project lane", projectId: "project" });
  const collision = await call(host, "board_claim", { channel: "project-lane", projectId: "project", resourceKey: "file:src/index.ts", scope: "file", summary: "Colliding", ttlMs: 60_000, ownerThreadId: other.threadId });
  expect(collision.status).toBe("conflict");
  expect(collision.claim).toMatchObject({ ownerBotId: bot.id, ownerThreadId: first.threadId, ownerLabel: "Atlas" });
  const rows = host.bb.storage.database().prepare("SELECT * FROM board_claims WHERE resource_key = ? AND released_at IS NULL").all("file:src/index.ts");
  expect(rows).toHaveLength(1);

  const globalChannels = await call(host, "board_channel_list", { projectId: null });
  expect(globalChannels.channels.map((row: any) => row.slug)).toEqual(["general", "decisions"]);
  const projectChannels = await call(host, "board_channel_list", { projectId: "project" });
  expect(projectChannels.channels.map((row: any) => row.slug)).toEqual(["project-lane"]);
  const archived = await call(host, "board_channel_archive", { channelId: projectChannels.channels[0].id });
  expect(archived.changed).toBe(true);
  expect((await call(host, "board_channel_archive", { channelId: projectChannels.channels[0].id })).changed).toBe(false);
  await expect(call(host, "board_post", { channel: "project-lane", projectId: "project", body: "Archived", authorThreadId: first.threadId })).rejects.toThrow(/archived/);
  expect((await call(host, "board_channel_list", { projectId: "project" })).channels).toEqual([]);
  expect((await call(host, "board_channel_list", { projectId: "project", includeArchived: true })).channels).toHaveLength(1);
});

it("lazily reaps expired leases and lets the owning bot release from another owned thread", async () => {
  const { host, first, second } = await setup();
  const claimed = await tool(host, "board_claim", { resourceKey: "task:swarm", scope: "task", summary: "Coordinate", ttlMs: 1000 }, first.threadId);
  expect(claimed.status).toBe("claimed");
  host.bb.storage.database().prepare("UPDATE board_claims SET expires_at = ? WHERE id = ?").run(Date.now() - 1, claimed.claim.id);
  const replacement = await tool(host, "board_claim", { resourceKey: "task:swarm", scope: "task", summary: "Take over", ttlMs: 60_000 }, second.threadId);
  expect(replacement.status).toBe("claimed");
  const history = host.bb.storage.database().prepare("SELECT id, released_at AS releasedAt FROM board_claims WHERE resource_key = ? ORDER BY created_at").all("task:swarm") as { id: string; releasedAt: number | null }[];
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({ id: claimed.claim.id });
  expect(history[0]!.releasedAt).not.toBeNull();

  const otherBot = await host.create("Nova");
  const other = await call(host, "conversation_create", { botId: otherBot.id, request: request() }) as { threadId: string };
  await expect(tool(host, "board_release", { claimId: replacement.claim.id }, other.threadId)).rejects.toThrow(/owning thread|same bot/);
  const released = await tool(host, "board_release", { resourceKey: "task:swarm" }, second.threadId);
  expect(released).toMatchObject({ changed: true, claim: { id: replacement.claim.id, active: false } });
  const again = await tool(host, "board_release", { claimId: replacement.claim.id }, first.threadId);
  expect(again.changed).toBe(false);
  const manual = await call(host, "board_release", { claimId: replacement.claim.id, force: true });
  expect(manual.changed).toBe(false);
  const privileged = await tool(host, "board_claim", { resourceKey: "lane:manual", scope: "lane", summary: "Manual release", ttlMs: 60_000 }, first.threadId);
  const forced = await call(host, "board_release", { claimId: privileged.claim.id, force: true });
  expect(forced).toMatchObject({ changed: true, claim: { active: false } });
});

it("runs the decision lifecycle and converts decisions into provenance-linked tasks atomically", async () => {
  const { host, bot, first } = await setup();
  const created = await tool(host, "board_decision", {
    title: "Use SQLite leases", summary: "Claims need one active owner.",
    options: [{ id: "sqlite", label: "SQLite lease" }, { id: "memory", label: "In memory" }],
  }, first.threadId);
  expect(created.decision).toMatchObject({ status: "pending", botId: bot.id, threadId: first.threadId });
  expect(created.message.kind).toBe("decision");
  const before = await tool(host, "board_read", { channel: "decisions", limit: 10 }, first.threadId);
  expect(before.decisions.map((row: any) => row.id)).toContain(created.decision.id);
  const converted = await tool(host, "board_resolve_decision", {
    decisionId: created.decision.id, status: "converted", resolutionNote: "Approved for wave 1",
    task: { priority: "p0", tags: ["swarm", "backend"] },
  }, first.threadId);
  expect(converted.decision).toMatchObject({ status: "converted", resolutionNote: "Approved for wave 1" });
  expect(converted.task).toMatchObject({ sourceDecisionId: created.decision.id, botId: bot.id, linkedThreadId: first.threadId, priority: "p0" });
  expect(converted.task.title).toBe("Use SQLite leases");
  await expect(tool(host, "board_resolve_decision", { decisionId: created.decision.id, status: "approved" }, first.threadId)).rejects.toThrow(/already converted/);
  const after = await tool(host, "board_read", { channel: "decisions", limit: 10 }, first.threadId);
  expect(after.decisions.map((row: any) => row.id)).not.toContain(created.decision.id);
});

it("validates, filters, updates, and clears board task fields", async () => {
  const { host, bot, first } = await setup();
  const created = await tool(host, "board_task_create", { title: "Build board", notes: "Backend first", priority: "p1", tags: ["swarm"] }, first.threadId);
  expect(created.task).toMatchObject({ projectId: "project", botId: bot.id, linkedThreadId: first.threadId, status: "triage" });
  const filtered = await tool(host, "board_task_list", { statuses: ["triage"], priorities: ["p1"], projectId: "project", tags: ["swarm"] }, first.threadId);
  expect(filtered.total).toBe(1);
  expect(filtered.tasks[0]).toMatchObject({ id: created.task.id, title: "Build board" });
  const updated = await tool(host, "board_task_update", { taskId: created.task.id, status: "done", priority: "p0", botId: null }, first.threadId);
  expect(updated.task).toMatchObject({ status: "done", priority: "p0", botId: null, linkedThreadId: first.threadId });
  expect(updated.task.updatedAt).toBeGreaterThanOrEqual(created.task.updatedAt);
  const done = await tool(host, "board_task_list", { statuses: ["done"], botId: null }, first.threadId);
  expect(done.tasks.map((row: any) => row.id)).toContain(created.task.id);
  await expect(call(host, "board_task_update", { taskId: created.task.id })).rejects.toThrow();
  await expect(call(host, "board_task_create", { title: "Bad project", projectId: "missing" })).rejects.toThrow(/existing project/);
});

it("rejects invalid RPC kinds, statuses, unexpected fields, and oversized typed JSON", async () => {
  const { host, first } = await setup();
  await expect(call(host, "board_post", { body: "bad", kind: "unsafe", authorThreadId: first.threadId })).rejects.toThrow();
  await expect(call(host, "board_post", { body: "x".repeat(4001), authorThreadId: first.threadId })).rejects.toThrow();
  await expect(call(host, "board_post", { body: "bad", refs: Array.from({ length: 21 }, (_, index) => ({ type: "file", label: `${index}` })), authorThreadId: first.threadId })).rejects.toThrow();
  await expect(call(host, "board_task_create", { title: "bad", status: "wrong" })).rejects.toThrow();
  await expect(call(host, "board_resolve_decision", { decisionId: "missing", status: "pending" })).rejects.toThrow();
  await expect(call(host, "board_claim", { resourceKey: "x", scope: "file", summary: "x", ownerThreadId: first.threadId, unexpected: true })).rejects.toThrow();
});

it("registers all native board tools and exposes them through inherited bot configuration", async () => {
  const { host, first } = await setup();
  const registered = host.harness.inspection.registrations.agentTools.map((row) => row.name);
  for (const name of ["board_post", "board_read", "board_claim", "board_release", "board_decision", "board_resolve_decision", "board_task_create", "board_task_list", "board_task_update"]) {
    expect(registered).toContain(name);
  }
  const inherited = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "child", parentThreadId: first.threadId }, project: { id: "project" } }));
  expect(inherited.tools.map((row) => row.name)).toEqual(expect.arrayContaining(["board_post", "board_task_update"]));
});
