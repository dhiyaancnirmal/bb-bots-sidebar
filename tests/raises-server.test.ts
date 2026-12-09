import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { REVIEW_BATCH_CONTEXT } from "../lib/raises";
import { readGithubPullRequest, readGithubPullRequestsForBranch } from "../lib/github-pr";

vi.mock("../lib/github-pr", async (original) => ({ ...await original<typeof import("../lib/github-pr")>(), readGithubPullRequest: vi.fn(async () => null), readGithubPullRequestsForBranch: vi.fn(async () => null) }));

const HOUR = 60 * 60 * 1000;
const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { vi.mocked(readGithubPullRequest).mockReset(); vi.mocked(readGithubPullRequestsForBranch).mockReset(); await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Sent = { threadId: string; mode: string; senderThreadId?: string; visible: string; agentOnly: string };

/**
 * The Chief of Staff, Grailstreet Lead and Design Lead, each with one conversation. GRAIL-712 has one
 * agent on the worker board (agent-712, started 3 hours ago, reporting to the Grailstreet Lead) whose PR
 * state a test sets.
 */
async function setup() {
  const host = await backend(); hosts.push(host);
  const now = Date.now();
  const chief = await host.create("Chief of Staff"), lead = await host.create("Grailstreet Lead"), design = await host.create("Design Lead");
  for (const bot of [chief, lead, design]) {
    host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project", status: "idle", createdAt: now - 10 * HOUR }));
    host.store.bind(bot.id, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: bot.id });
  }
  host.threads.set("agent-712", Object.assign(makeThreadResponse({ id: "agent-712", projectId: "project", parentThreadId: lead.id, environmentId: "env-712", status: "idle", createdAt: now - 3 * HOUR }), { environmentProviderId: "git-worktree" }));
  let prState: string | null = "open";
  let tasksReadable = true;
  const rpc = host.pluginRpcHandlers;
  rpc.set("tasks/listAllTasks", () => { if (!tasksReadable) throw new Error("Tasks offline"); return { tasks: [{ id: "t712", projectId: "tp", key: "GRAIL-712", title: "Gifting", status: "in_progress", labelIds: [] }] }; });
  rpc.set("tasks/listTaskThreads", (input) => ({ taskThreads: (input as { taskId: string }).taskId === "t712" ? [{ threadId: "agent-712" }] : [] }));
  rpc.set("tasks/labelsByProject", () => ({ tp: [] }));
  rpc.set("tasks/updateTask", () => ({}));
  rpc.set("bb--git/status", () => ({}));
  rpc.set("bb--github-pr-status/pullRequests", (input) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, prState === null ? { outcome: "absent" } : prState === "unknown" ? { outcome: "unavailable" } : { outcome: "available", pullRequest: {
    number: 1192, url: "https://github.com/o/r/pull/1192", state: prState, checks: { state: "passing" }, review: { state: "none" }, mergeability: { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" },
  } }])));
  host.harness.inspection.sdk.stub("threads.list", async ({ threadIds, parentThreadId, archived = false }: { threadIds?: string[]; parentThreadId?: string; archived?: boolean }) =>
    [...host.threads.values()].filter((thread) => !!thread.archivedAt === archived && (!threadIds || threadIds.includes(thread.id)) && (!parentThreadId || thread.parentThreadId === parentThreadId)));
  host.harness.inspection.sdk.stub("threads.output", async () => ({ output: "Pushed the fix." }));
  const sent: Sent[] = [];
  host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; mode: string; senderThreadId?: string; input: { text: string; visibility?: string }[] }) => {
    sent.push({ threadId: args.threadId, mode: args.mode, senderThreadId: args.senderThreadId, visible: args.input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("\n"), agentOnly: args.input.filter((part) => part.visibility === "agent-only").map((part) => part.text).join("\n") });
    return { ok: true, delivery: "queued", queuedMessage: { id: "q", waitingOn: null } };
  });
  const behavior = host.harness.behavior;
  const raise = async (threadId: string, input: Record<string, unknown>) => JSON.parse(await behavior.callAgentTool("bot_raise", input, { threadId, projectId: "project" }) as string);
  const review = async (threadId: string, input: Record<string, unknown>) => JSON.parse(await behavior.callAgentTool("bot_review_queue", input, { threadId, projectId: "project" }) as string);
  const done = (threadId: string, taskKey = "GRAIL-712", patch: Record<string, unknown> = {}) => raise(threadId, { action: "done", taskKey, summary: "Gifting ships", proof: "https://github.com/o/r/pull/1192", leftOut: "", ...patch });
  const counts = async () => Object.fromEntries((((await behavior.callRpc("bots_list", null)) as { raiseCounts: { botId: string; done: number; stuck: number }[] }).raiseCounts).map((row) => [row.botId, [row.done, row.stuck]]));
  const message = (from: string, to: string, text: string) => behavior.runCli(["message", to, text], { threadId: from });
  const dispatch = (threadId: string, patch: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: host.threads.get(threadId)!, input: { blocks: [{ type: "text", text: "Here is what to do.", mentions: [] }], text: "Here is what to do." }, initiator: "user", senderThreadId: null, ...patch }));
  const batch = () => behavior.runSchedule("review-batch");
  // The board learns about agent-712 on its first sweep.
  await behavior.runSchedule("worker-board");
  return {
    host, chief, lead, design, sent, raise, review, done, counts, message, dispatch, batch,
    setPr: (state: string | null) => { prState = state; }, setTasksReadable: (value: boolean) => { tasksReadable = value; },
    setAgentRunning: (running: boolean) => host.threads.set("agent-712", { ...host.threads.get("agent-712")!, status: running ? "active" : "idle" }),
  };
}

describe("who may raise", () => {
  it("gives the raise tool to every bot conversation, the review queue only to the Chief, and neither to a subagent", async () => {
    const { host, chief, lead } = await setup();
    const tools = async (threadId: string) => (await host.turn(threadId)).tools.map((tool) => tool.name);
    expect(await tools(lead.id)).toContain("bot_raise");
    expect(await tools(lead.id)).not.toContain("bot_review_queue");
    expect(await tools(chief.id)).toEqual(expect.arrayContaining(["bot_raise", "bot_review_queue"]));
    // An agent keeps only bot_read_skill (BOT-52).
    expect(await tools("agent-712")).toEqual(["bot_read_skill"]);
  });

  it("refuses an agent, even when it calls the tool directly, and a non-Chief using the review queue", async () => {
    const { setPr, done, review, lead } = await setup();
    setPr("merged");
    await expect(done("agent-712")).rejects.toThrow(/agent reports to its bot/);
    await expect(review(lead.id, { action: "list" })).rejects.toThrow(/Only the Chief of Staff/);
  });
});

describe("an agent bound to its bot by the owned-project default", () => {
  it("is the bot's thread but not its conversation: it cannot raise, and a user message there clears no red", async () => {
    const { host, setPr, done, raise, message, dispatch, lead, chief, counts } = await setup();
    const since = Date.now();
    host.store.setState("segments_since", since);
    // An agent started without --parent-thread in a project its bot owns: routing binds it to the bot.
    host.threads.set("routed-agent", makeThreadResponse({ id: "routed-agent", projectId: "project", status: "idle", createdAt: since + 10 }));
    host.store.bind("routed-agent", lead.id);
    setPr("merged");
    await expect(done("routed-agent")).rejects.toThrow(/agent reports to its bot/);
    await message(lead.id, chief.id, "OPS-2: blocked on DNS");
    await raise(lead.id, { action: "stuck", taskKey: "OPS-2", tried: "Two registrars", needed: "Registrar login" });
    await dispatch("routed-agent");
    expect((await counts())[lead.id]).toEqual([0, 1]);
    // The bot's conversation still raises.
    expect(await done(lead.id)).toMatchObject({ marked: "done" });
  });
});

describe("marking a task done", () => {
  it("refuses while anything in scope is left out, but not for out-of-scope notes", async () => {
    const { setPr, done, lead, counts } = await setup();
    setPr("merged");
    await expect(done(lead.id, "GRAIL-712", { leftOut: "Android gift cards not wired" })).rejects.toThrow(/finish that work, or ask Dhiyaan/i);
    await expect(done(lead.id, "GRAIL-712", { leftOut: undefined })).rejects.toThrow(/needs leftOut/);
    expect(await counts()).toEqual({});
    await done(lead.id, "GRAIL-712", { outOfScope: "iOS widgets were never part of it" });
    expect((await counts())[lead.id]).toEqual([1, 0]);
  });

  it("refuses while the board shows the task's pull request open or unreadable, and accepts it once merged", async () => {
    const { setPr, setTasksReadable, done, lead } = await setup();
    await expect(done(lead.id)).rejects.toThrow(/#1192 for this task is still open/);
    setPr("unknown");
    await expect(done(lead.id)).rejects.toThrow(/cannot read the state/);
    setPr("merged"); setTasksReadable(false);
    await expect(done(lead.id)).rejects.toThrow(/cannot read the state/);
    setTasksReadable(true);
    expect(await done(lead.id)).toMatchObject({ marked: "done", taskKey: "GRAIL-712" });
  });

  it("counts one green per task, whichever bot marks it, until a review sends it back", async () => {
    const { setPr, done, lead, design, chief, review, counts } = await setup();
    setPr("merged");
    const first = await done(lead.id, "grail-712");
    await expect(done(lead.id)).rejects.toThrow(/One green per task/);
    await expect(done(design.id)).rejects.toThrow(/One green per task/);
    expect((await counts())[lead.id]).toEqual([1, 0]);
    await review(chief.id, { action: "review", itemId: first.id, outcome: "sent_back", note: "Add the receipt email" });
    await done(lead.id);
    const { items } = await review(chief.id, { action: "list" });
    await review(chief.id, { action: "review", itemId: items[0].id, outcome: "accepted" });
    await expect(done(lead.id)).rejects.toThrow(/accepted in review/);
  });

  it("still refuses an open pull request after its worker is archived", async () => {
    const { host, lead, done } = await setup();
    await expect(done(lead.id)).rejects.toThrow(/#1192 for this task is still open/);
    const agent = host.threads.get("agent-712")!;
    host.threads.set(agent.id, { ...agent, archivedAt: Date.now() });
    await expect(done(lead.id)).rejects.toThrow(/#1192 for this task is still open/);
  });

  it("re-reads an open pull request on GitHub, so a merge the board's frozen row missed still counts (BOT-116)", async () => {
    const { host, lead, done } = await setup();
    // The worker merged and removed its worktree: BB's PR row stays "open" and the worker is archived.
    const agent = host.threads.get("agent-712")!;
    host.threads.set(agent.id, { ...agent, archivedAt: Date.now() });
    let github: "open" | "merged" = "open";
    vi.mocked(readGithubPullRequest).mockImplementation(async (repo, number) => repo === "o/r" && number === 1192
      ? { facts: { number, url: "https://github.com/o/r/pull/1192", state: github, checks: "passing", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", review: "none" }, mergedAt: github === "merged" ? Date.now() : null, lastCommitAt: null }
      : null);
    await expect(done(lead.id)).rejects.toThrow(/#1192 for this task is still open/);
    github = "merged";
    expect(await done(lead.id)).toMatchObject({ marked: "done", taskKey: "GRAIL-712" });
  });
  it("reads an unreadable pull request by its worker's branch, so a removed worktree does not block done (BOT-116)", async () => {
    const { host, setPr, done, lead } = await setup();
    // The worker merged and removed its worktree: BB's PR lookup can no longer read the workspace.
    setPr("unknown");
    host.harness.inspection.sdk.stub("environments.get", async () => ({ id: "env-712", projectId: "project", branchName: "bb/gifting", defaultBranch: "main" }) as never);
    host.harness.inspection.sdk.stub("projects.get", async () => ({ id: "project", gitRemoteUrl: "git@github.com:o/r.git" }) as never);
    const pr = (state: "open" | "merged") => ({ facts: { number: 1192, url: "https://github.com/o/r/pull/1192", state, checks: "passing" as const, mergeable: "MERGEABLE" as const, mergeStateStatus: "CLEAN", review: "none" as const }, mergedAt: null, lastCommitAt: null });
    await expect(done(lead.id)).rejects.toThrow(/cannot read the state/);
    vi.mocked(readGithubPullRequestsForBranch).mockImplementation(async (repo, branch) => repo === "o/r" && branch === "bb/gifting" ? [pr("merged"), pr("open")] : null);
    await expect(done(lead.id)).rejects.toThrow(/#1192 for this task is still open/);
    vi.mocked(readGithubPullRequestsForBranch).mockImplementation(async (repo, branch) => repo === "o/r" && branch === "bb/gifting" ? [pr("merged")] : null);
    expect(await done(lead.id)).toMatchObject({ marked: "done", taskKey: "GRAIL-712" });
  });
});

describe("marking a task stuck", () => {
  it("is refused until the bot has asked the Chief about that task since the work began", async () => {
    const { host, raise, message, lead, chief, counts } = await setup();
    const stuck = () => raise(lead.id, { action: "stuck", taskKey: "GRAIL-712", tried: "Two fixes for the payment webhook", needed: "Stripe live keys" });
    await expect(stuck()).rejects.toThrow(new RegExp(`bb bots message ${chief.id} "GRAIL-712: `));
    // A message about another task, or one sent before the work began, does not count.
    expect((await message(lead.id, chief.id, "CONF-38 is waiting on review")).exitCode).toBe(0);
    host.bb.storage.database().prepare("INSERT INTO bot_raises(id, bot_id, task_key, kind, thread_id, summary, raised_at) VALUES ('old', ?, 'GRAIL-712', 'escalation', ?, 'old', ?)").run(lead.id, lead.id, Date.now() - 5 * HOUR);
    await expect(stuck()).rejects.toThrow(/ask Chief of Staff about GRAIL-712 first/);
    expect((await message(lead.id, chief.id, "GRAIL-712: the webhook keeps failing; can you get the live keys?")).exitCode).toBe(0);
    expect(await stuck()).toMatchObject({ marked: "stuck" });
    expect(await stuck()).toMatchObject({ note: expect.stringMatching(/Already marked stuck/) });
    expect((await counts())[lead.id]).toEqual([0, 1]);
  });

  it("refuses a pre-work escalation before the first board sweep for a task", async () => {
    const { host, lead, chief, message, raise } = await setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - HOUR);
    const receipt = await message(lead.id, chief.id, "GRAIL-713: can we scope the receipt feature?");
    clock.mockRestore();
    expect(receipt.exitCode).toBe(0);
    host.threads.set("agent-713", makeThreadResponse({ id: "agent-713", projectId: "project", parentThreadId: lead.id, status: "idle", createdAt: now - 60000 }));
    host.pluginRpcHandlers.set("tasks/listAllTasks", () => ({ tasks: [{ id: "t713", projectId: "tp", key: "GRAIL-713", title: "Receipt feature", status: "in_progress", labelIds: [] }] }));
    host.pluginRpcHandlers.set("tasks/listTaskThreads", () => ({ taskThreads: [{ threadId: "agent-713" }] }));
    const outcome = await raise(lead.id, { action: "stuck", taskKey: "GRAIL-713", tried: "Two receipt implementations", needed: "Decide which template to use" }).catch((error: Error) => error.message);
    expect(outcome).toEqual(expect.stringMatching(/ask Chief of Staff about GRAIL-713 first/));
  });

  it("lets the Chief mark stuck without asking anyone or querying task work start", async () => {
    const { host, raise, chief } = await setup();
    const listAllTasks = vi.fn(() => { throw new Error("Chief stuck should not look up task start time"); });
    host.pluginRpcHandlers.set("tasks/listAllTasks", listAllTasks);
    expect(await raise(chief.id, { action: "stuck", taskKey: "OPS-1", tried: "Asked every lead", needed: "A decision on the budget" })).toMatchObject({ marked: "stuck" });
    expect(listAllTasks).not.toHaveBeenCalled();
  });
});

describe("the review batch to the Chief", () => {
  it("sends one message for every finished task once no agent is running, queued behind a busy Chief", async () => {
    const { setPr, done, lead, design, chief, batch, sent, setAgentRunning } = await setup();
    setPr("merged");
    await done(lead.id);
    await done(design.id, "DES-4", { summary: "New avatar picker", proof: "/tmp/picker.png" });
    setAgentRunning(true);
    await batch();
    expect(sent).toEqual([]);
    setAgentRunning(false);
    await batch();
    expect(sent).toHaveLength(1);
    // From the oldest item's thread, so BB draws an agent's message, never Dhiyaan's bubble (BOT-50).
    expect(sent[0]).toMatchObject({ threadId: chief.id, mode: "queue-if-active", senderThreadId: lead.id });
    expect(sent[0]!.visible).toContain("2 finished tasks are waiting");
    expect(sent[0]!.visible).toContain("GRAIL-712 · Grailstreet Lead: Gifting ships. Proof: https://github.com/o/r/pull/1192");
    expect(sent[0]!.visible).toContain("DES-4 · Design Lead: New avatar picker. Proof: /tmp/picker.png");
    expect(sent[0]!.agentOnly).toMatch(/not Dhiyaan typing/);
    // Already listed: no second message, and a new item waits for the two-hour gap.
    await batch();
    await done(design.id, "DES-5", { summary: "Dark mode", proof: "/tmp/dark.png" });
    await batch();
    expect(sent).toHaveLength(1);
  });

  it("sends after two hours even while an agent keeps running, and never sooner than two hours after the last", async () => {
    const { host, setPr, done, design, batch, sent, setAgentRunning } = await setup();
    setPr("merged");
    setAgentRunning(true);
    await done(design.id, "DES-4", { summary: "New avatar picker", proof: "/tmp/picker.png" });
    await batch();
    expect(sent).toEqual([]);
    const db = host.bb.storage.database();
    db.prepare("UPDATE bot_raises SET raised_at = raised_at - ?").run(2 * HOUR);
    await batch();
    expect(sent).toHaveLength(1);
    // The next batch waits two hours from this one, not from the item.
    await done(design.id, "DES-5", { summary: "Dark mode", proof: "/tmp/dark.png" });
    db.prepare("UPDATE bot_raises SET raised_at = raised_at - ? WHERE task_key = 'DES-5'").run(3 * HOUR);
    await batch();
    expect(sent).toHaveLength(1);
    db.prepare("UPDATE bot_raises SET notified_at = notified_at - ? WHERE notified_at IS NOT NULL").run(2 * HOUR);
    await batch();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.visible).toContain("1 finished task is waiting");
  });

  it("treats an agent waiting on a question as quiet, though its turn is still active", async () => {
    const { host, setPr, done, lead, batch, sent } = await setup();
    setPr("merged");
    await done(lead.id);
    host.threads.set("agent-712", Object.assign({ ...host.threads.get("agent-712")!, status: "active" as const }, { hasPendingInteraction: true }));
    await batch();
    expect(sent).toHaveLength(1);
  });

  it("still sends new work after a sweep that found nothing to send", async () => {
    const { setPr, done, lead, batch, sent } = await setup();
    await batch();
    setPr("merged");
    await done(lead.id);
    await batch();
    expect(sent).toHaveLength(1);
  });
});

describe("the Chief's review queue", () => {
  it("lists unreviewed items oldest first, records accepted, and sends a sent-back note to the bot as from the Chief", async () => {
    const { setPr, done, lead, design, chief, review, sent, counts } = await setup();
    setPr("merged");
    // Both in the same millisecond: ties keep the order they were raised in.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await done(lead.id);
    await done(design.id, "DES-4", { summary: "New avatar picker", proof: "/tmp/picker.png", outOfScope: "Animated avatars" });
    clock.mockRestore();
    const listed = await review(chief.id, { action: "list" });
    expect(listed.items.map((item: { taskKey: string; bot: string }) => [item.taskKey, item.bot])).toEqual([["GRAIL-712", "Grailstreet Lead"], ["DES-4", "Design Lead"]]);
    expect(listed.items[1]).toMatchObject({ proof: "/tmp/picker.png", outOfScope: "Animated avatars" });
    await expect(review(chief.id, { action: "review", itemId: listed.items[1].id, outcome: "sent_back" })).rejects.toThrow(/needs Dhiyaan's note/);
    expect(await review(chief.id, { action: "review", itemId: listed.items[0].id, outcome: "accepted" })).toMatchObject({ outcome: "accepted", remaining: 1 });
    expect(await review(chief.id, { action: "review", itemId: listed.items[1].id, outcome: "sent_back", note: "Keep the old colours" })).toMatchObject({ sentTo: design.id, remaining: 0 });
    expect(sent).toEqual([expect.objectContaining({ threadId: design.id, senderThreadId: chief.id, visible: expect.stringContaining("Dhiyaan sent DES-4 back in review: Keep the old colours") })]);
    await expect(review(chief.id, { action: "review", itemId: listed.items[1].id, outcome: "accepted" })).rejects.toThrow(/No unreviewed item/);
    // Reviewed items leave the bots' green counts.
    expect(await counts()).toEqual({});
  });

  it("keeps a sent-back item reviewable when the note cannot be delivered, so the note can be retried", async () => {
    const { host, setPr, done, lead, chief, review, counts } = await setup();
    setPr("merged");
    const item = await done(lead.id);
    const sendBack = () => review(chief.id, { action: "review", outcome: "sent_back", itemId: item.id, note: "Add the missing receipt email" });
    host.harness.inspection.sdk.stub("threads.send", async () => { throw new Error("temporary send failure"); });
    await expect(sendBack()).rejects.toThrow(/temporary send failure/);
    expect((await review(chief.id, { action: "list" })).total).toBe(1);
    expect((await counts())[lead.id]).toEqual([1, 0]);
    host.harness.inspection.sdk.stub("threads.send", async () => ({ ok: true, delivery: "queued", queuedMessage: { id: "retry", waitingOn: null } }));
    expect(await sendBack()).toMatchObject({ sentTo: lead.id, remaining: 0 });
    expect(await counts()).toEqual({});
  });
});

describe("clearing", () => {
  it("Mark seen clears a bot's green and red but keeps the green in the Chief's queue", async () => {
    const { host, setPr, done, raise, lead, chief, review, counts, message } = await setup();
    setPr("merged");
    await done(lead.id);
    await message(lead.id, chief.id, "OPS-2: blocked on DNS");
    await raise(lead.id, { action: "stuck", taskKey: "OPS-2", tried: "Two registrars", needed: "Registrar login" });
    expect((await counts())[lead.id]).toEqual([1, 1]);
    expect(await host.harness.behavior.callRpc("raises_mark_seen", { botId: lead.id })).toEqual({ cleared: 2 });
    expect(await counts()).toEqual({});
    expect((await review(chief.id, { action: "list" })).total).toBe(1);
  });

  it("opening the bot's conversation clears its unseen greens only, and leaves them in the Chief's queue", async () => {
    const { host, setPr, done, raise, lead, chief, review, counts, message } = await setup();
    setPr("merged");
    const item = await done(lead.id);
    await message(lead.id, chief.id, "OPS-2: blocked on DNS");
    await raise(lead.id, { action: "stuck", taskKey: "OPS-2", tried: "Two registrars", needed: "Registrar login" });
    expect((await counts())[lead.id]).toEqual([1, 1]);
    expect(await host.harness.behavior.callRpc("raises_conversation_opened", { threadId: lead.id, openedAt: Date.now() })).toEqual({ cleared: 1 });
    expect((await counts())[lead.id]).toEqual([0, 1]);
    expect(host.bb.storage.database().prepare("SELECT reviewed_at AS reviewedAt FROM bot_raises WHERE id = ?").get(item.id)).toEqual({ reviewedAt: null });
    expect((await review(chief.id, { action: "list" })).total).toBe(1);
  });

  it("clears red when Dhiyaan replies in that bot's conversation, not for agent or plugin sends or other bots", async () => {
    const { raise, lead, design, chief, counts, message, dispatch } = await setup();
    await message(lead.id, chief.id, "OPS-2: blocked on DNS");
    await raise(lead.id, { action: "stuck", taskKey: "OPS-2", tried: "Two registrars", needed: "Registrar login" });
    await dispatch(lead.id, { senderThreadId: chief.id, initiator: "agent" });
    await dispatch(lead.id, { originPluginId: "bots-sidebar" });
    // A drained re-send carries no origin: the batch's own words still mark it as the plugin's.
    await dispatch(lead.id, { originPluginId: null, input: { blocks: [{ type: "text", text: "**Review queue**", mentions: [] }, { type: "text", text: REVIEW_BATCH_CONTEXT, mentions: [], visibility: "agent-only" }], text: "**Review queue**" } });
    await dispatch(design.id);
    expect((await counts())[lead.id]).toEqual([0, 1]);
    await dispatch(lead.id);
    expect(await counts()).toEqual({});
  });

  it("clears red on a task once it is marked done", async () => {
    const { setPr, raise, done, lead, chief, counts, message } = await setup();
    await message(lead.id, chief.id, "GRAIL-712: webhook failing");
    await raise(lead.id, { action: "stuck", taskKey: "GRAIL-712", tried: "Retries", needed: "Keys" });
    setPr("merged");
    await done(lead.id);
    expect((await counts())[lead.id]).toEqual([1, 0]);
  });
});

describe("the bot's row", () => {
  it("is told to refresh when a sweep starts tracking an agent it leads, so its questions count without a sidebar change", async () => {
    const { host, lead } = await setup();
    const publish = vi.spyOn(host.bb.realtime, "publish");
    await host.harness.behavior.runSchedule("worker-board");
    expect(publish).not.toHaveBeenCalled();
    host.threads.set("agent-713", makeThreadResponse({ id: "agent-713", projectId: "project", parentThreadId: lead.id, status: "idle", createdAt: Date.now() }));
    host.pluginRpcHandlers.set("tasks/listTaskThreads", (input) => ({ taskThreads: (input as { taskId: string }).taskId === "t712" ? [{ threadId: "agent-712" }, { threadId: "agent-713" }] : [] }));
    await host.harness.behavior.runSchedule("worker-board");
    expect(publish).toHaveBeenCalled();
    const { agentLeads } = await host.harness.behavior.callRpc("bots_list", null) as { agentLeads: { threadId: string; botId: string }[] };
    expect(agentLeads).toContainEqual({ threadId: "agent-713", botId: lead.id });
  });
});
