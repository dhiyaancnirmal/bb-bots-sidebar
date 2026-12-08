import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { BEHIND_REASON, HELD_REASON, lanePlan, type LaneGroup, type LaneMove, type LaneOp } from "../lib/message-lanes";
import { BOT_MESSAGE_MARKER } from "../lib/plugin-messages";

type Entry = ReturnType<typeof makeQueueEntry>;
const typed = (id: string, extra: Partial<Entry> = {}) => makeQueueEntry({ id, threadId: "busy", ...extra });
const agent = (id: string, extra: Partial<Entry> = {}) => makeQueueEntry({ id, threadId: "busy", initiator: "agent", senderThreadId: "thr_sender", ...extra });
// A plugin send without a sender is initiator "user" (BOT-39): only originPluginId tells it from him.
const pluginNoSender = (id: string) => makeQueueEntry({ id, threadId: "busy", origin: "plugin", originPluginId: "bots-sidebar" });
const notice = (id: string) => makeQueueEntry({ id, threadId: "busy", initiator: "system" });

/**
 * BB's queue as measured on the dev instance (docs/spikes/BOT-49.md): a reorder puts the row right
 * before `next`, checked against `previous`, and clears every group. A group boundary needs the ids from
 * the head through the boundary, in order, and makes them one turn. BB refuses a group whose rows differ
 * in sender thread or execution options (bb-app 0.50.1, applyQueuedThreadMessageGroupBoundary).
 */
const ENVELOPE = ["senderThreadId", "model", "reasoningLevel", "permissionMode", "serviceTier"] as const;
function apply(rows: Entry[], op: LaneOp): Entry[] {
  if (op.kind === "move") {
    const rest = rows.filter((row) => row.id !== op.queuedMessageId);
    const at = rest.findIndex((row) => row.id === op.nextQueuedMessageId);
    expect(at, "next row exists").toBeGreaterThanOrEqual(0);
    expect(at ? rest[at - 1]!.id : null, "previous row matches").toBe(op.previousQueuedMessageId);
    rest.splice(at, 0, rows.find((row) => row.id === op.queuedMessageId)!);
    return rest.map((row) => ({ ...row, groupWithNext: false }));
  }
  const end = rows.findIndex((row) => row.id === op.groupBoundaryQueuedMessageId);
  expect(rows.slice(0, end + 1).map((row) => row.id), "expected grouped prefix").toEqual(op.expectedGroupedPrefixQueuedMessageIds);
  if (rows.slice(0, end + 1).some((row) => ENVELOPE.some((key) => row[key] !== rows[0]![key]))) {
    throw new Error("HTTP 409: Queued messages from different senders cannot be grouped");
  }
  return rows.map((row, index) => ({ ...row, groupWithNext: index < end }));
}
const NOW = 1_000;
const laidOut = (rows: Entry[]) => lanePlan(rows, "bots-sidebar", NOW).reduce(apply, rows);
const ids = (rows: Entry[]) => rows.map((row) => row.id);
/** The rows BB sends as the next turn: the grouped prefix. */
const nextTurn = (rows: Entry[]) => ids(rows.slice(0, rows.findIndex((row) => !row.groupWithNext) + 1));

describe("queue lanes", () => {
  it("puts every typed row ahead of bot, agent, plugin and core rows, each lane in arrival order, one turn each", () => {
    const rows = laidOut([agent("a1"), pluginNoSender("p1"), typed("u1"), notice("s1"), agent("a2"), typed("u2")]);
    expect(ids(rows)).toEqual(["u1", "u2", "a1", "p1", "s1", "a2"]);
    expect(nextTurn(rows)).toEqual(["u1"]);
    expect(lanePlan(rows, "bots-sidebar", NOW)).toEqual([]);
  });

  it("starts three waiting agent messages as one turn, and breaks the group up when his arrives", () => {
    const theirs = laidOut([agent("a1"), agent("a2"), agent("a3")]);
    expect(nextTurn(theirs)).toEqual(["a1", "a2", "a3"]);
    expect(theirs.map((row) => row.senderThreadId)).toEqual(["thr_sender", "thr_sender", "thr_sender"]);
    const his = laidOut([...theirs, typed("u1")]);
    expect(ids(his)).toEqual(["u1", "a1", "a2", "a3"]);
    expect(nextTurn(his)).toEqual(["u1"]);
    expect(nextTurn(laidOut(his.slice(1)))).toEqual(["a1", "a2", "a3"]);
  });

  it("chunks only what BB can group: one sender thread with the same model and options, in arrival order", () => {
    const other = (id: string) => agent(id, { senderThreadId: "thr_other" });
    const senders = laidOut([agent("a1"), agent("a2"), other("b1"), other("b2"), agent("a3")]);
    expect(nextTurn(senders)).toEqual(["a1", "a2"]);
    expect(nextTurn(laidOut(senders.slice(2)))).toEqual(["b1", "b2"]);
    expect(nextTurn(laidOut([agent("a1"), pluginNoSender("p1"), pluginNoSender("p2")]))).toEqual(["a1"]);
    expect(nextTurn(laidOut([pluginNoSender("p1"), pluginNoSender("p2")]))).toEqual(["p1", "p2"]);
    expect(lanePlan([agent("a1"), agent("a2", { model: "another-model" })], "bots-sidebar", NOW)).toEqual([]);
  });

  it("groups only rows ready now, moves a row scheduled for later last, and groups nothing while a row is dispatching", () => {
    const moved = laidOut([agent("a1"), agent("a2"), agent("later", { state: "scheduled", sendAt: NOW + 60_000 }), agent("a3")]);
    expect(ids(moved)).toEqual(["a1", "a2", "a3", "later"]);
    expect(nextTurn(laidOut(moved))).toEqual(["a1", "a2", "a3"]);
    expect(lanePlan([agent("a0", { state: "claimed" }), agent("a1"), agent("a2")], "bots-sidebar", NOW)).toEqual([]);
    expect(ids(laidOut([agent("a0", { state: "claimed" }), agent("a1"), typed("u1")]))).toEqual(["a0", "u1", "a1"]);
  });

  it("clears dangling groupWithNext edges when chunk.length < 2 or after a valid chunk", () => {
    const cases: Entry[][] = [
      [agent("a1", { groupWithNext: true })],
      [agent("a1", { groupWithNext: true }), agent("later", { state: "scheduled", sendAt: NOW + 60_000 })],
      [agent("a1", { groupWithNext: true }), agent("dead", { state: "failed_exhausted", failureReason: "err" })],
      [agent("dead", { state: "failed_exhausted", failureReason: "err" }), agent("a1", { groupWithNext: true }), agent("later", { state: "scheduled", sendAt: NOW + 60_000 })],
      [typed("u1"), agent("a1", { groupWithNext: true }), agent("later", { state: "scheduled", sendAt: NOW + 60_000 })],
    ];
    for (const rows of cases) {
      expect(laidOut(rows).map((row) => row.groupWithNext)).toEqual(rows.map(() => false));
    }
    const trailing = laidOut([
      agent("a1", { groupWithNext: true }),
      agent("a2"),
      agent("b1", { senderThreadId: "thr_other", groupWithNext: true }),
      agent("later", { senderThreadId: "thr_other", state: "scheduled", sendAt: NOW + 60_000 }),
    ]);
    expect(trailing.map((row) => row.groupWithNext)).toEqual([true, false, false, false]);
  });
});

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

async function setup() {
  const host = await backend(); hosts.push(host);
  const thread = makeThreadResponse({ id: "busy", projectId: "project", status: "active" });
  host.threads.set("busy", thread);
  const reorders: LaneMove[] = [];
  const groups: LaneGroup[] = [];
  host.harness.inspection.sdk.stub("threads.queuedMessages.reorder", async ({ threadId, ...move }: LaneMove & { threadId: string }) => {
    reorders.push(move);
    host.queuedMessages.set(threadId, apply(host.queuedMessages.get(threadId) as Entry[], { kind: "move", ...move }));
    return host.queuedMessages.get(threadId);
  });
  host.harness.inspection.sdk.stub("threads.queuedMessages.setGroupBoundary", async ({ threadId, ...group }: LaneGroup & { threadId: string }) => {
    groups.push(group);
    host.queuedMessages.set(threadId, apply(host.queuedMessages.get(threadId) as Entry[], { kind: "group", ...group }));
    return host.queuedMessages.get(threadId);
  });
  const hook = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0]) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, project: { id: "project" }, ...overrides }));
  const queue = async (...rows: Entry[]) => {
    host.queuedMessages.set("busy", [...(host.queuedMessages.get("busy") as Entry[] ?? []), ...rows]);
    for (const entry of rows) await host.harness.behavior.emitThreadEvent("message.queued", { entry });
  };
  return { host, hook, queue, reorders, groups, run: host.harness.behavior.runCli.bind(host.harness.behavior) };
}

describe("dispatch hook", () => {
  it("holds a steer from an agent or a plugin until the turn ends, and lets his and core's through", async () => {
    const { hook } = await setup();
    const steer = { attempt: "join-turn" as const };
    expect(await hook({ ...steer, initiator: "agent", senderThreadId: "thr_sender" })).toEqual({ action: "wait", reason: HELD_REASON });
    expect(await hook({ ...steer, origin: "plugin", originPluginId: "another-plugin" })).toEqual({ action: "wait", reason: HELD_REASON });
    expect(await hook(steer)).toEqual({ action: "proceed" });
    expect(await hook({ ...steer, initiator: "system" })).toEqual({ action: "proceed" });
  });

  it("steers only an urgent bb bots message with a listed reason", async () => {
    const { host, hook, run } = await setup();
    const bot = await host.create("Beryl");
    host.store.bind("busy", bot.id);
    host.threads.set("thr_sender", makeThreadResponse({ id: "thr_sender", projectId: "project" }));
    const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
    host.harness.inspection.sdk.stub("threads.send", send);

    const refused = await run(["message", bot.id, "Stop", "--urgent", "asap"], { threadId: "thr_sender" });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("stop-work, blocking-question, conflict");
    expect(send).not.toHaveBeenCalled();

    const sent = await run(["message", bot.id, "Stop: main is frozen", "--urgent", "stop-work"], { threadId: "thr_sender" });
    expect(sent.exitCode).toBe(0);
    const [args] = send.mock.calls[0] as unknown as [{ mode: string; senderThreadId: string; input: { type: "text"; text: string; visibility?: "agent-only"; mentions: [] }[] }];
    expect(args.mode).toBe("steer-if-active");
    const agentOnly = args.input.find((part) => part.visibility === "agent-only")!;
    expect(agentOnly.text.startsWith(BOT_MESSAGE_MARKER)).toBe(true);

    const urgent = { attempt: "join-turn" as const, initiator: "agent" as const, senderThreadId: args.senderThreadId, origin: "plugin" as const, input: { blocks: args.input, text: "" } };
    expect(await hook({ ...urgent, originPluginId: "bots-sidebar" })).toEqual({ action: "proceed" });
    // The same words from anyone else, or typed by an agent, are not urgent.
    expect(await hook({ ...urgent, originPluginId: "another-plugin" })).toEqual({ action: "wait", reason: HELD_REASON });
    expect(await hook({ ...urgent, originPluginId: null, origin: null, input: { blocks: [{ ...agentOnly, visibility: undefined }], text: agentOnly.text } })).toEqual({ action: "wait", reason: HELD_REASON });
  });

  it("steers an urgent message into any running thread, and says where a plain one queued", async () => {
    const { host, hook, run } = await setup();
    host.threads.set("thr_sender", makeThreadResponse({ id: "thr_sender", projectId: "project" }));
    host.threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", projectId: "project", status: "active" }));
    const send = vi.fn(async (_args: { mode: string; input: { type: "text"; text: string; visibility?: "agent-only"; mentions: [] }[] }) => ({ ok: true as const, delivery: "sent" as const }));
    host.harness.inspection.sdk.stub("threads.send", send);

    const steered = await run(["message", "thr_worker", "Stop: wrong branch", "--urgent", "stop-work"], { threadId: "thr_sender" });
    expect(steered.stdout).toContain("Steered into the running turn of thread thr_worker.");
    const [args] = send.mock.calls[0]!;
    expect(args.mode).toBe("steer-if-active");
    expect(await hook({ attempt: "join-turn", initiator: "agent", senderThreadId: "thr_sender", origin: "plugin", originPluginId: "bots-sidebar", input: { blocks: args.input, text: "" } })).toEqual({ action: "proceed" });
    expect((await run(["message", "thr_worker", "Stop", "--urgent", "soon"], { threadId: "thr_sender" })).stderr).toContain("Unknown urgent reason");
    expect(send).toHaveBeenCalledOnce();

    host.harness.inspection.sdk.stub("threads.send", async () => ({ ok: true as const, delivery: "queued" as const, queuedMessage: makeQueueEntry({ id: "mine", threadId: "thr_worker" }) }));
    host.queuedMessages.set("thr_worker", [typed("u1", { threadId: "thr_worker" }), agent("a1", { threadId: "thr_worker" }), makeQueueEntry({ id: "mine", threadId: "thr_worker" })]);
    const queued = await run(["message", "thr_worker", "FYI: rebased", "--json"], { threadId: "thr_sender" });
    expect(JSON.parse(queued.stdout!)).toMatchObject({ threadId: "thr_worker", outcome: "queued", queuedBehind: 2 });
    expect((await run(["--help"])).stdout).toMatch(/thread-id[\s\S]*--urgent <reason> sends straight into the recipient's running turn/);
  });

  it("starts his waiting message before theirs, then lets theirs go", async () => {
    const { host, hook, queue } = await setup();
    const theirs = agent("a1");
    await queue(theirs, typed("u1"));
    expect(await hook({ queuedMessages: [theirs], initiator: "agent", senderThreadId: "thr_sender" })).toEqual({ action: "wait", reason: BEHIND_REASON });
    expect(await hook({ queuedMessages: [typed("u1")] })).toEqual({ action: "proceed" });

    const before = host.harness.inspection.recheckCount;
    host.queuedMessages.set("busy", [theirs]);
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: typed("u1", { state: "claimed" }) });
    expect(host.harness.inspection.recheckCount).toBe(before + 1);
    expect(await hook({ queuedMessages: [theirs], initiator: "agent", senderThreadId: "thr_sender" })).toEqual({ action: "proceed" });
  });

  it("does not hold theirs behind his message scheduled for later", async () => {
    const { hook, queue } = await setup();
    await queue(typed("later", { sendAt: Date.now() + 60_000 }));
    expect(await hook({ initiator: "agent", senderThreadId: "thr_sender" })).toEqual({ action: "proceed" });
  });
});

describe("held and unseen rows", () => {
  it("releases a lone held steer when the thread goes idle", async () => {
    const { host, hook } = await setup();
    const decision = await hook({ attempt: "join-turn", initiator: "agent", senderThreadId: "thr_sender" });
    expect(decision).toEqual({ action: "wait", reason: HELD_REASON });
    host.queuedMessages.set("busy", [agent("a1", { waitingOn: { kind: "plugin", pluginId: "bots-sidebar", reason: HELD_REASON } })]);
    const before = host.harness.inspection.recheckCount;
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...host.threads.get("busy")!, status: "idle" }, lastAssistantText: null });
    expect(host.harness.inspection.recheckCount).toBeGreaterThan(before);
  });

  it("holds theirs behind his row even when it entered the queue without a message.queued event", async () => {
    const { host, hook } = await setup();
    const theirs = agent("a1");
    host.queuedMessages.set("busy", [theirs, typed("u1")]);
    expect(await hook({ queuedMessages: [theirs], initiator: "agent", senderThreadId: "thr_sender" })).toEqual({ action: "wait", reason: BEHIND_REASON });
  });
});

describe("message.queued", () => {
  it("groups their rows into one turn, puts his first, then groups theirs again once his has gone", async () => {
    const { host, hook, queue } = await setup();
    const rows = () => host.queuedMessages.get("busy") as Entry[];
    await queue(agent("a1"), agent("a2"), agent("a3"));
    expect(nextTurn(rows())).toEqual(["a1", "a2", "a3"]);
    expect(await hook({ queuedMessages: rows(), initiator: "mixed", senderThreadId: "mixed" })).toEqual({ action: "proceed" });

    await queue(typed("u1"));
    expect(ids(rows())).toEqual(["u1", "a1", "a2", "a3"]);
    expect(nextTurn(rows())).toEqual(["u1"]);

    const [mine, ...theirs] = rows();
    host.queuedMessages.set("busy", theirs);
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: { ...mine!, state: "claimed" } });
    expect(nextTurn(rows())).toEqual(["a1", "a2", "a3"]);
  });
});
