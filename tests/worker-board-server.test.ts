import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID, project } from "./backend-fixture";
import { readGithubPullRequest } from "../lib/github-pr";
import { leadMessageSenders } from "../lib/worker-board-server";

vi.mock("../lib/github-pr", async (original) => ({ ...await original<typeof import("../lib/github-pr")>(), readGithubPullRequest: vi.fn(async () => null) }));

const HOUR = 60 * 60 * 1000;
const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Task = { id: string; projectId: string; key: string; title: string; status: string; labelIds: string[] };

async function setup() {
  const host = await backend(); instances.push(host);
  const now = Date.now();
  const tasks: Task[] = [
    { id: "task-712", projectId: "tp", key: "GRAIL-712", title: "Gifting", status: "in_progress", labelIds: [] },
    { id: "task-38", projectId: "tp", key: "CONF-38", title: "Media Viewer baseline", status: "in_progress", labelIds: [] },
  ];
  const attached: Record<string, string[]> = { "task-712": ["w1"], "task-38": ["w2"] };
  host.threads.set("lead", makeThreadResponse({ id: "lead", projectId: PERSONAL_ID, createdAt: now, updatedAt: now, latestAttentionAt: now }));
  host.threads.set("w1", Object.assign(makeThreadResponse({ id: "w1", projectId: "project", parentThreadId: "lead", environmentId: "env-1", status: "idle", createdAt: now, updatedAt: now, latestAttentionAt: now }), { environmentProviderId: "git-worktree" }));
  host.threads.set("w2", Object.assign(makeThreadResponse({ id: "w2", projectId: "project", environmentId: "env-2", status: "idle", createdAt: now - 5 * HOUR, updatedAt: now - 3 * HOUR, latestAttentionAt: now - 3 * HOUR }), { environmentProviderId: "git-worktree" }));
  let pr: Record<string, unknown> = { number: 1192, title: "Gifting", state: "open", url: "https://github.com/o/r/pull/1192", checks: { state: "passing" }, review: { state: "none" }, mergeability: { state: "mergeable", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }, attention: "ready_to_merge" };
  const statusUpdates: { taskId: string; status: string }[] = [];
  const rpc = host.pluginRpcHandlers;
  rpc.set("tasks/listAllTasks", () => ({ tasks: tasks.filter((task) => !["done", "canceled"].includes(task.status)) }));
  rpc.set("tasks/getTask", (input) => ({ task: tasks.find((task) => task.id === (input as { taskId: string }).taskId) ?? null }));
  rpc.set("tasks/listTaskThreads", (input) => ({ taskThreads: (attached[(input as { taskId: string }).taskId] ?? []).map((threadId) => ({ threadId })) }));
  rpc.set("tasks/labelsByProject", () => ({ tp: [] }));
  rpc.set("tasks/updateTask", (input) => {
    const { taskId, status } = input as { taskId: string; status: string };
    statusUpdates.push({ taskId, status }); tasks.find((task) => task.id === taskId)!.status = status; return {};
  });
  rpc.set("bb--github-pr-status/pullRequests", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, key === "env-1" ? { outcome: "available", pullRequest: pr } : { outcome: "absent" }])));
  rpc.set("bb--git/status", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, { outcome: "available", workspace: {
    workingTree: { hasUncommittedChanges: false },
    mergeBase: { hasCommittedUnmergedChanges: key === "env-2", squashMergeCheckComplete: true, commits: [{ authoredAt: "2026-12-03T17:00:00Z" }] },
  } }])));
  const sent: { threadId: string; mode: string; sender?: string | undefined; text: string }[] = [];
  host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; mode: string; senderThreadId?: string; input: { text: string; visibility?: string }[] }) => {
    sent.push({ threadId: args.threadId, mode: args.mode, sender: args.senderThreadId, text: args.input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("\n") });
    return { ok: true, delivery: "queued" };
  });
  host.harness.inspection.sdk.stub("threads.output", async () => ({ output: "Pushed the fix; CI is running." }));
  // w2's dispatch said "Report to thr_lead0000"; a later message moved it to thr_lead0001 (newest wins).
  host.turnEvents.set("w2", [
    { type: "client/turn/requested", seq: 1, data: { requestId: "r1", input: [{ type: "text", text: "## Additional instructions\n\nReport to thr_lead0000.", mentions: [] }] } },
    { type: "client/turn/requested", seq: 2, data: { requestId: "r2", input: [{ type: "text", text: "Correction: report to thr_lead0001 instead.", mentions: [] }] } },
  ]);
  const archived: string[] = [];
  host.harness.inspection.sdk.stub("threads.archive", async ({ threadId }: { threadId: string }) => {
    archived.push(threadId); const row = host.threads.get(threadId)!; host.threads.set(threadId, { ...row, archivedAt: Date.now() }); return row;
  });
  const deleted: string[] = [];
  host.harness.inspection.sdk.stub("environments.delete", async ({ environmentId }: { environmentId: string }) => { deleted.push(environmentId); return { ok: true }; });
  // The fixture's list ignores environmentId; the worktree check asks who else uses the environment.
  host.harness.inspection.sdk.stub("threads.list", async ({ environmentId, threadIds }: { environmentId?: string; threadIds?: string[] }) =>
    [...host.threads.values()].filter((thread) => !thread.archivedAt && (!environmentId || thread.environmentId === environmentId) && (!threadIds || threadIds.includes(thread.id))));
  const sweep = () => host.harness.behavior.runSchedule("worker-board");
  const board = async () => JSON.parse((await host.harness.behavior.runCli(["board", "--json"])).stdout) as { rows: { task: string; stage: string; ticks: number; reason: string; pr: number | null; lead: string | null; lastCommitAt: string | null }[] };
  return { host, tasks, sent, archived, deleted, statusUpdates, sweep, board, setPr: (next: Record<string, unknown>) => { pr = { ...pr, ...next }; } };
}

describe("worker board sweep", () => {
  it("wakes each lead once per sweep, only for changes that need it, and closes merged work", async () => {
    const { sent, archived, deleted, statusUpdates, sweep, setPr, board } = await setup();

    // w1's lead is its parent. w2's "Report to" names a thread that is gone and it has no bot, so it has
    // no lead; Watching steps alone wake nobody.
    await sweep();
    expect((await board()).rows.find((row) => row.task === "CONF-38")).toMatchObject({ stage: "blocked", lead: null, reason: "stalled 3h, no PR", lastCommitAt: "2026-12-03T17:00:00.000Z" });
    await sweep();
    await sweep();
    expect(sent).toEqual([]);
    expect(statusUpdates).toEqual([]);

    await sweep();
    // Ready wakes the lead once, in queue mode, as a message from the worker (BB draws an agent's row,
    // never the user's bubble); the Watching steps it never heard ride along as one line.
    expect(sent.map((message) => [message.threadId, message.mode, message.sender])).toEqual([["lead", "queue-if-active", "w1"]]);
    expect(sent[0]!.text).toBe("**Worker board**\n\nReady for review: GRAIL-712 #1192 (PR clean).");
    expect(statusUpdates).toEqual([{ taskId: "task-712", status: "in_review" }]);

    sent.length = 0;
    setPr({ state: "merged" });
    await sweep();
    expect(archived).toEqual(["w1"]);
    expect(deleted).toEqual([]);
    expect(statusUpdates.at(-1)).toEqual({ taskId: "task-712", status: "done" });
    expect(sent.map((message) => message.text)).toEqual(["**Worker board**\n\nDone: GRAIL-712 #1192 (#1192 merged; worktree clean and merged, safe to remove)."]);
    // Archived just before the message, the worker is still its sender.
    expect(sent[0]!.sender).toBe("w1");

    // Closed and reported: the row leaves the board and later sweeps stay quiet.
    sent.length = 0;
    await sweep();
    expect(sent).toEqual([]);
    expect((await board()).rows.map((row) => row.task)).toEqual(["CONF-38"]);
  });

  it("drops back to Working on a failing check and climbs again from 1/3", async () => {
    const { sweep, setPr, board } = await setup();
    await sweep(); await sweep();
    expect((await board()).rows[0]).toMatchObject({ task: "GRAIL-712", stage: "watching", ticks: 2 });
    setPr({ checks: { state: "failing" } });
    await sweep();
    expect((await board()).rows[0]).toMatchObject({ stage: "working", reason: "checks failing" });
    setPr({ checks: { state: "passing" } });
    // Reading the board never counts a tick; the next sweep does.
    expect((await board()).rows[0]).toMatchObject({ stage: "watching", ticks: 0 });
    await sweep();
    expect((await board()).rows[0]).toMatchObject({ stage: "watching", ticks: 1 });
  });

  it("closes a canceled task's worker and keeps a worktree with unmerged commits", async () => {
    const { host, tasks, archived, sweep } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    const sent: string[] = [];
    host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; input: { text: string; visibility?: string }[] }) => { if (args.threadId === "thr_lead0001") sent.push(args.input[0]!.text); return { ok: true, delivery: "queued" }; });
    await sweep();
    expect(sent).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (stalled 3h, no PR).\nUnparented: w2 CONF-38 Media Viewer baseline."]);
    sent.length = 0;
    tasks[1]!.status = "canceled";
    await sweep();
    expect(archived).toContain("w2");
    expect(sent).toEqual(["**Worker board**\n\nCancelled: CONF-38 w2 (task canceled; worktree kept: commits not in the base branch)."]);
  });

  it("lists an unparented task worker to its lead once", async () => {
    const { host, sent, sweep } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    const now = Date.now();
    host.threads.set("w2", { ...host.threads.get("w2")!, updatedAt: now, latestAttentionAt: now });

    await sweep();
    expect(sent.map((message) => [message.threadId, message.text])).toEqual([["thr_lead0001", "**Worker board**\n\nUnparented: w2 CONF-38 Media Viewer baseline."]]);

    sent.length = 0;
    await sweep();
    expect(sent).toEqual([]);
  });

  it("lists a reopened finished worker once instead of archiving it again", async () => {
    const { host, tasks, sent, archived, sweep } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    await sweep();
    sent.length = 0;
    tasks[1]!.status = "done";

    await sweep();
    expect(archived).toEqual(["w2"]);
    sent.length = 0;

    host.threads.set("w2", { ...host.threads.get("w2")!, archivedAt: null });
    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: host.threads.get("w2")! });
    archived.length = 0;
    await sweep();
    expect(archived).toEqual([]);
    expect(sent.map((message) => [message.threadId, message.text])).toEqual([["thr_lead0001", "**Worker board**\n\nReopened and idle: w2 CONF-38."]]);

    sent.length = 0;
    await sweep();
    expect(archived).toEqual([]);
    expect(sent.filter((message) => message.threadId === "thr_lead0001")).toEqual([]);
  });

  it("does nothing when the sweep is turned off", async () => {
    const { host, sent, sweep } = await setup();
    await host.harness.behavior.setSettings({ workerBoardSweep: false });
    await sweep();
    expect(sent).toEqual([]);
  });

  it("reads a PR named only in the title from GitHub, and lists untracked children of the lead once", async () => {
    const { host, sent, sweep, board } = await setup();
    host.projects.splice(0, host.projects.length, { ...project(), gitRemoteUrl: "git@github.com:o/r.git" });
    const w1 = host.threads.get("w1")!;
    host.threads.set("w1", { ...w1, title: "#1188 Drawer fix" });
    host.pluginRpcHandlers.set("bb--github-pr-status/pullRequests", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, { outcome: "absent" }])));
    vi.mocked(readGithubPullRequest).mockImplementation(async (repo, number) => repo === "o/r" && number === 1188
      ? { facts: { number, url: null, state: "merged", checks: "passing", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", review: "none" }, mergedAt: Date.now(), lastCommitAt: Date.UTC(2026, 11, 3, 16, 0) }
      : null);
    const now = Date.now();
    host.threads.set("loose", makeThreadResponse({ id: "loose", projectId: "project", parentThreadId: "lead", title: "Battles (design)", status: "idle", createdAt: now, updatedAt: now, latestAttentionAt: now }));
    expect((await board()).rows[0]).toMatchObject({ task: "GRAIL-712", stage: "done", pr: 1188, lastCommitAt: "2026-12-03T17:00:00.000Z" });
    await sweep();
    expect(sent.map((message) => message.text)).toEqual([expect.stringMatching(/^\*\*Worker board\*\*\n\nDone: GRAIL-712 #1188 \(#1188 merged; worktree .*\)\.\nUntracked: loose Battles \(design\)\.$/)]);
    // Later messages to the same lead do not repeat it.
    sent.length = 0;
    host.threads.set("w3", Object.assign(makeThreadResponse({ id: "w3", projectId: "project", parentThreadId: "lead", environmentId: "env-3", status: "error", createdAt: now, updatedAt: now, latestAttentionAt: now }), { environmentProviderId: "git-worktree" }));
    host.pluginRpcHandlers.set("tasks/listTaskThreads", (input) => ({ taskThreads: ({ "task-712": ["w1"], "task-38": ["w2", "w3"] } as Record<string, string[]>)[(input as { taskId: string }).taskId]!.map((threadId) => ({ threadId })) }));
    await sweep();
    expect(sent.map((message) => message.text)).toEqual(["**Worker board**\n\nBlocked: CONF-38 w3 (thread in error)."]);
  });

  it("asks for a title-named PR's project again on the next read after the lookup fails", async () => {
    const { host, board } = await setup();
    const w1 = host.threads.get("w1")!;
    host.threads.set("w1", { ...w1, title: "#1188 Drawer fix" });
    host.pluginRpcHandlers.set("bb--github-pr-status/pullRequests", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, { outcome: "absent" }])));
    vi.mocked(readGithubPullRequest).mockImplementation(async (repo, number) => repo === "o/r" && number === 1188
      ? { facts: { number, url: null, state: "merged", checks: "passing", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", review: "none" }, mergedAt: Date.now(), lastCommitAt: null }
      : null);
    host.projects.splice(0, host.projects.length);
    expect((await board()).rows[0]).toMatchObject({ task: "GRAIL-712", stage: "working" });
    host.projects.push({ ...project(), gitRemoteUrl: "git@github.com:o/r.git" });
    expect((await board()).rows[0]).toMatchObject({ task: "GRAIL-712", stage: "done", pr: 1188 });
  });

  it("tells the lead about a blocker once across Blocked ↔ Working nudge flaps, again after new progress, and keeps a worker with a working subagent", async () => {
    const { host, tasks, sent, archived, sweep, setPr } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    await sweep();
    expect(sent.map((message) => message.text)).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (stalled 3h, no PR).\nUnparented: w2 CONF-38 Media Viewer baseline."]);
    sent.length = 0;
    const w2 = host.threads.get("w2")!;
    // The lead nudges w2 (Working), it stalls again with nothing new: "stalled 4h", "5h"… are the same blocker.
    for (const hours of [3, 4, 5]) {
      host.threads.set("w2", { ...w2, status: "active" });
      await sweep();
      host.threads.set("w2", { ...w2, updatedAt: Date.now() - hours * HOUR, latestAttentionAt: Date.now() - hours * HOUR });
      await sweep();
    }
    // (w1 meanwhile climbs to Ready and tells its own lead.)
    const toW2Lead = () => sent.filter((message) => message.threadId === "thr_lead0001").map((message) => message.text);
    expect(toW2Lead()).toEqual([]);
    expect((await host.harness.behavior.runCli(["board", "--json"])).stdout).toContain("stalled 5h, no PR");
    // A new commit is progress: the next stall is a new blocker and the lead hears about it.
    const committedAt = new Date(Date.now() - 3 * HOUR).toISOString();
    host.pluginRpcHandlers.set("bb--git/status", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, { outcome: "available", workspace: {
      workingTree: { hasUncommittedChanges: false },
      mergeBase: { hasCommittedUnmergedChanges: true, squashMergeCheckComplete: true, commits: [{ authoredAt: committedAt }] },
    } }])));
    host.threads.set("w2", { ...w2, status: "active" });
    await sweep();
    host.threads.set("w2", w2);
    await sweep();
    expect(toW2Lead()).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (stalled 3h, no PR)."]);
    // A worker whose subagent still works is not archived with it.
    sent.length = 0;
    host.threads.set("sub", makeThreadResponse({ id: "sub", projectId: "project", parentThreadId: "w1", status: "active" }));
    setPr({ state: "merged" });
    await sweep();
    expect(archived).toEqual([]);
    expect(tasks[0]!.status).toBe("done");
    expect(sent.map((message) => message.text)).toEqual(["**Worker board**\n\nDone: GRAIL-712 #1192 (#1192 merged; worker kept open: it has working or tracked subagents)."]);
  });
});

describe("Blocked: a new blocker or a new lead is news (Sol P1-4)", () => {
  it("tells the lead when a still-Blocked worker's stall becomes a thread error, and again for a different error, but not the same one", async () => {
    const { host, sent, sweep } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    const toLead = () => sent.filter((message) => message.threadId === "thr_lead0001").map((message) => message.text);
    await sweep();
    expect(toLead()).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (stalled 3h, no PR).\nUnparented: w2 CONF-38 Media Viewer baseline."]);
    const w2 = host.threads.get("w2")!;
    host.threads.set("w2", { ...w2, status: "error" });
    host.turnEvents.set("w2", [...host.turnEvents.get("w2")!, { type: "system/error", seq: 10, data: { message: "rate limited" } }]);
    await sweep();
    expect(toLead().at(-1)).toBe("**Worker board**\n\nBlocked: CONF-38 w2 (thread in error).");
    await sweep();
    expect(toLead()).toHaveLength(2);
    // Another error (a newer system/error event) is a new blocker.
    host.turnEvents.set("w2", [...host.turnEvents.get("w2")!, { type: "system/error", seq: 11, data: { message: "auth expired" } }]);
    await sweep();
    expect(toLead()).toHaveLength(3);
  });

  it("tells the new lead about a worker handed over while it stays Blocked", async () => {
    const { host, sent, sweep } = await setup();
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    await sweep();
    expect(sent.filter((message) => message.threadId === "thr_lead0001")).toHaveLength(1);
    host.threads.set("thr_lead0002", makeThreadResponse({ id: "thr_lead0002", projectId: PERSONAL_ID }));
    host.turnEvents.set("w2", [...host.turnEvents.get("w2")!, { type: "client/turn/requested", seq: 3, data: { requestId: "r3", input: [{ type: "text", text: "Report to thr_lead0002 from now on.", mentions: [] }] } }]);
    await sweep();
    expect(sent.filter((message) => message.threadId === "thr_lead0002").map((message) => message.text)).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (stalled 3h, no PR)."]);
    await sweep();
    expect(sent.filter((message) => message.threadId === "thr_lead0002")).toHaveLength(1);
  });

  it("alerts when a pre-upgrade Blocked row with no board_alert_acks transitions from stalled to thread in error, while keeping the same stall quiet", async () => {
    const { host, sent, sweep } = await setup();
    const db = host.bb.storage.database();
    const beforeUpgrade = Date.now() - HOUR;
    host.threads.set("thr_lead0001", makeThreadResponse({ id: "thr_lead0001", projectId: PERSONAL_ID }));
    // Pre-upgrade state: already notified as Blocked (stalled) on main, before board_alert_acks existed.
    db.prepare("INSERT INTO worker_stages(task_id, thread_id, task_key, stage, ticks, reason, pr_number, lead_thread_id, notified_stage, notified_ticks, changed_at, swept_at, closed_at) VALUES ('task-38', 'w2', 'CONF-38', 'blocked', 0, 'stalled 2h, no PR', NULL, 'thr_lead0001', 'blocked', 0, ?, ?, NULL)").run(beforeUpgrade, beforeUpgrade);
    db.prepare("INSERT INTO worker_untracked_reported(thread_id, reported_at) VALUES ('w2', ?)").run(beforeUpgrade);
    const toLead = () => sent.filter((message) => message.threadId === "thr_lead0001").map((message) => message.text);
    // Transition directly from stalled → thread in error before any post-upgrade sweep has seeded board_alert_acks.
    host.threads.set("w2", { ...host.threads.get("w2")!, status: "error" });
    host.turnEvents.set("w2", [...host.turnEvents.get("w2")!, { type: "system/error", seq: 10, data: { message: "rate limited" } }]);
    await sweep();
    expect(toLead()).toEqual(["**Worker board**\n\nBlocked: CONF-38 w2 (thread in error)."]);
    expect(db.prepare("SELECT fingerprint FROM board_alert_acks WHERE key = 'blocked:thr_lead0001:task-38:w2'").get()).toEqual({
      fingerprint: expect.stringContaining('"blocker":"thread in error"'),
    });
    // The recorded ack suppresses repeats of the same error.
    await sweep();
    expect(toLead()).toHaveLength(1);
    // And a pre-upgrade stalled row that is still only stalled stays suppressed without re-alerting on upgrade.
    db.prepare("DELETE FROM board_alert_acks").run();
    db.prepare("UPDATE worker_stages SET reason = 'stalled 2h, no PR', notified_stage = 'blocked', swept_at = ? WHERE task_id = 'task-38' AND thread_id = 'w2'").run(beforeUpgrade);
    host.threads.set("w2", { ...host.threads.get("w2")!, status: "idle" });
    await sweep();
    expect(toLead()).toHaveLength(1);
  });
});

describe("lead message sender", () => {
  it("lists workers in the message's order and never the lead itself", () => {
    const rows = [{ threadId: "done", stage: "done" as const }, { threadId: "ready", stage: "ready" as const }, { threadId: "blocked", stage: "blocked" as const }];
    expect(leadMessageSenders(rows, "lead")).toEqual(["blocked", "ready", "done"]);
    // A worker that is its own lead cannot send to itself: the sweep falls back to the stand-in.
    expect(leadMessageSenders([{ threadId: "lead", stage: "ready" }], "lead")).toEqual([]);
  });
});

describe("worker board delivery (BOT-55)", () => {
  it("still notifies the lead when a listed worker is deleted before delivery", async () => {
    const { host, tasks, sweep, setPr } = await setup();
    host.threads.get("w2")!.parentThreadId = "lead";
    tasks[1]!.labelIds.push("needs-you");
    host.pluginRpcHandlers.set("tasks/labelsByProject", () => ({ tp: [{ id: "needs-you", name: "his-call" }] }));
    const delivered: { sender: string; text: string }[] = [];
    host.harness.inspection.sdk.stub("threads.send", async (args: { senderThreadId: string; input: { text: string }[] }) => {
      if (!host.threads.has(args.senderThreadId)) throw new Error("HTTP 400: Sender thread is invalid");
      delivered.push({ sender: args.senderThreadId, text: args.input[0]!.text });
      return { ok: true, delivery: "sent" };
    });
    // Dhiyaan deletes w1 right after the sweep archives it, while w2 is being archived.
    host.harness.inspection.sdk.stub("threads.archive", async ({ threadId }: { threadId: string }) => {
      const worker = { ...host.threads.get(threadId)!, archivedAt: Date.now() };
      host.threads.set(threadId, worker);
      if (threadId === "w2") host.threads.delete("w1");
      return worker;
    });
    await sweep();
    delivered.length = 0;
    tasks[1]!.status = "canceled";
    setPr({ state: "merged" });
    await sweep();
    // One message carries both rows, from the worker that still exists.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.sender).toBe("w2");
    expect(delivered[0]!.text).toContain("GRAIL-712");
    expect(delivered[0]!.text).toContain("CONF-38");
    await sweep();
    expect(delivered).toHaveLength(1);
  });

  it("retries a lead message BB refused on the next sweep, even after its worker is archived", async () => {
    const { host, setPr, sweep } = await setup();
    const delivered: string[] = [];
    let refuse = true;
    host.harness.inspection.sdk.stub("threads.send", async (args: { input: { text: string }[] }) => {
      if (refuse) throw new Error("HTTP 503: unavailable");
      delivered.push(args.input[0]!.text);
      return { ok: true, delivery: "sent" };
    });
    await sweep();
    setPr({ state: "merged" });
    await sweep();
    expect(host.threads.get("w1")!.archivedAt).not.toBeNull();
    expect(delivered).toEqual([]);
    refuse = false;
    await sweep();
    expect(delivered).toEqual([expect.stringContaining("Done: GRAIL-712")]);
    // Accepted once: later sweeps stay quiet.
    await sweep();
    expect(delivered).toHaveLength(1);
  });
});
