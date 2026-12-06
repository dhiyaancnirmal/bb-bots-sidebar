// Quiet Main (docs/quiet-main-posture.md): the lead → Main digest gate, bot_raise "decide", and the
// stalled-lead watchdog, through the real plugin on the SDK fake host. No live sends.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { DIGEST_AFTER_USER_MS, DIGEST_MAX_ITEMS, DIGEST_WINDOW_MS, digestVerdict, formatDigest, hasPassMarker } from "../lib/main-digest";
import { blockerAlreadyTold, blockerKind, LEAD_STALL_MS, leadStalled, resolvesBlocker } from "../lib/worker-board";
import { HELD_REASON, laneDecision } from "../lib/message-lanes";

vi.mock("../lib/github-pr", async (original) => ({ ...await original<typeof import("../lib/github-pr")>(), readGithubPullRequest: vi.fn(async () => null) }));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Sent = { threadId: string; mode: string; senderThreadId?: string; visible: string; agentOnly: string };

/** Main (the Chief of Staff), an Eng Lead and a Design Lead, each with one conversation, and a peer orchestrator thread with no bot. */
async function setup() {
  const host = await backend(); hosts.push(host);
  const now = Date.now();
  const chief = await host.create("Chief of Staff"), eng = await host.create("Eng Lead"), design = await host.create("Design Lead");
  for (const bot of [chief, eng, design]) {
    host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project", status: "idle", createdAt: now - 10 * HOUR }));
    host.store.bind(bot.id, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: bot.id });
  }
  host.threads.set("thr_peer", makeThreadResponse({ id: "thr_peer", projectId: "project", status: "active", createdAt: now - HOUR }));
  const rpc = host.pluginRpcHandlers;
  rpc.set("tasks/listAllTasks", () => ({ tasks: [] }));
  rpc.set("tasks/listTaskThreads", () => ({ taskThreads: [] }));
  rpc.set("tasks/labelsByProject", () => ({}));
  host.harness.inspection.sdk.stub("threads.list", async ({ threadIds, parentThreadId, archived = false }: { threadIds?: string[]; parentThreadId?: string; archived?: boolean }) =>
    [...host.threads.values()].filter((thread) => !!thread.archivedAt === archived && (!threadIds || threadIds.includes(thread.id)) && (!parentThreadId || thread.parentThreadId === parentThreadId)));
  const sent: Sent[] = [];
  let failSends = false;
  host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; mode: string; senderThreadId?: string; input: { text: string; visibility?: string }[] }) => {
    if (failSends) throw new Error("HTTP 503: BB is restarting");
    sent.push({ threadId: args.threadId, mode: args.mode, senderThreadId: args.senderThreadId, visible: args.input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("\n"), agentOnly: args.input.filter((part) => part.visibility === "agent-only").map((part) => part.text).join("\n") });
    return { ok: true, delivery: args.mode === "steer-if-active" ? "sent" : "queued", queuedMessage: { id: `q${sent.length}`, waitingOn: null } };
  });
  // Read on every call: host.reload() replaces the plugin and its handles.
  const behavior = { runCli: (...args: Parameters<typeof host.harness.behavior.runCli>) => host.harness.behavior.runCli(...args), callAgentTool: (...args: Parameters<typeof host.harness.behavior.callAgentTool>) => host.harness.behavior.callAgentTool(...args), callRpc: (...args: Parameters<typeof host.harness.behavior.callRpc>) => host.harness.behavior.callRpc(...args) };
  const message = (from: string | null, to: string, text: string, ...flags: string[]) => behavior.runCli(["message", to, text, ...flags, "--json"], from ? { threadId: from } : {});
  const receipt = async (...args: Parameters<typeof message>) => {
    const result = await message(...args);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout) as { delivery: string; outcome: string; repeats?: number; waiting?: number };
  };
  const digestCli = async (...flags: string[]) => JSON.parse((await behavior.runCli(["digest", ...flags, "--json"])).stdout) as { items?: { text: string; repeats: number }[]; flushed?: number };
  const raise = async (threadId: string, input: Record<string, unknown>) => JSON.parse(await behavior.callAgentTool("bot_raise", input, { threadId, projectId: "project" }) as string);
  const counts = async () => Object.fromEntries((((await behavior.callRpc("bots_list", null)) as { raiseCounts: { botId: string; decide?: number; stuck: number }[] }).raiseCounts).map((row) => [row.botId, { decide: row.decide ?? 0, stuck: row.stuck }]));
  const reply = async (threadId: string, patch: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: host.threads.get(threadId)!, input: { blocks: [{ type: "text", text: "Go with option 2.", mentions: [] }], text: "Go with option 2." }, initiator: "user", senderThreadId: null, ...patch }));
  const db = { prepare: (sql: string) => host.bb.storage.database().prepare(sql) };
  /** Moves every held relay back in time, as if the window had passed. */
  const age = (ms: number) => db.prepare("UPDATE bot_digest_items SET queued_at = queued_at - ? WHERE flushed_at IS NULL").run(ms);
  return { host, chief, eng, design, sent, message, receipt, digestCli, raise, counts, reply, db, age, setFailSends: (value: boolean) => { failSends = value; } };
}

describe("the digest rule", () => {
  it("holds only a routine relay from an agent to Main", () => {
    const base = { urgent: false, toBotId: "main", mainBotId: "main", senderThreadId: "thr_eng", fromBotId: "eng", text: "GRAIL-767 stalled 5h" };
    expect(digestVerdict(base)).toEqual({ hold: true });
    expect(digestVerdict({ ...base, fromBotId: null })).toEqual({ hold: true });
    expect(digestVerdict({ ...base, urgent: true })).toEqual({ hold: false, reason: "urgent" });
    expect(digestVerdict({ ...base, toBotId: "design" })).toEqual({ hold: false, reason: "not-main" });
    expect(digestVerdict({ ...base, mainBotId: null })).toEqual({ hold: false, reason: "no-main" });
    expect(digestVerdict({ ...base, senderThreadId: null })).toEqual({ hold: false, reason: "no-sender" });
    expect(digestVerdict({ ...base, fromBotId: "main" })).toEqual({ hold: false, reason: "from-main" });
    for (const text of ["Landed: GRAIL-712 #1192 merged", "milestone - wave 1 shipped", "[landing] three PRs in", "Decide: which pricing page?", "Stuck: no Stripe keys", "  [flush]"]) {
      expect(hasPassMarker(text), text).toBe(true);
      expect(digestVerdict({ ...base, text })).toEqual({ hold: false, reason: "marker" });
    }
    // Mentioning a milestone mid-sentence is still routine.
    expect(hasPassMarker("GRAIL-712: on track for the milestone")).toBe(false);
  });

  it("groups by sender in order, shows repeats, and keeps every relay whole", () => {
    const item = (id: string, sender: string, fromBotId: string | null, text: string, queuedAt: number, repeats = 1) => ({ id, toBotId: "main", threadId: "main", fromBotId, senderThreadId: sender, text, repeats, queuedAt, lastAt: queuedAt });
    const long = `GRAIL-9: ${"x".repeat(5000)}`;
    const digest = formatDigest([
      item("b", "thr_design", "design", "DES-4 picker in review", 2),
      item("a", "thr_eng", "eng", "GRAIL-767 stalled 5h", 1, 3),
      item("c", "thr_eng", "eng", "line one\nline two", 3),
      item("d", "thr_peer", null, long, 4),
    ], (botId) => ({ eng: "Eng Lead", design: "Design Lead" })[botId] ?? null);
    expect(digest.visible.split("\n").slice(0, 10)).toEqual([
      "**Digest** · 6 routine updates from 3 senders, held so you wake once",
      "", "**Eng Lead**", "- GRAIL-767 stalled 5h (×3)", "- line one", "  line two",
      "", "**Design Lead**", "- DES-4 picker in review",
      "",
    ]);
    expect(digest.visible).toContain(long);
    expect(digest.agentOnly).toMatch(/^\[bot digest\]/);
    expect(digest.agentOnly).toContain("- Eng Lead: bb bots message 'eng' '<reply>' --thread 'thr_eng'");
    expect(digest.agentOnly).toContain("- Agent thr_peer: bb bots message 'thr_peer' '<reply>'");
  });
});

describe("lead → Main digest gate", () => {
  it("holds routine relays from leads and peer threads without waking Main, folding repeats into one line", async () => {
    const { chief, eng, sent, receipt, digestCli } = await setup();
    expect(await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h")).toMatchObject({ delivery: "held", outcome: "held", repeats: 1, waiting: 1 });
    expect(await receipt(eng.id, chief.id, "GRAIL-767   stalled 5h ")).toMatchObject({ delivery: "held", repeats: 2, waiting: 1 });
    expect(await receipt("thr_peer", chief.id, "Orchestrator sweep: 3 PRs green")).toMatchObject({ delivery: "held", waiting: 2 });
    expect(sent).toEqual([]);
    expect((await digestCli()).items).toEqual([
      expect.objectContaining({ text: "GRAIL-767 stalled 5h", repeats: 2 }),
      expect.objectContaining({ text: "Orchestrator sweep: 3 PRs green", repeats: 1 }),
    ]);
  });

  it("says what happened and how to send now, in plain text", async () => {
    const { host, chief, eng } = await setup();
    await host.harness.behavior.runCli(["message", chief.id, "GRAIL-1 ok"], { threadId: eng.id });
    const result = await host.harness.behavior.runCli(["message", chief.id, "GRAIL-1 ok"], { threadId: eng.id });
    expect(result.stdout).toBe(`Held for Chief of Staff's digest (1 routine message waiting; this one 2×). It is delivered within 30 minutes, when Dhiyaan writes there, or with the next message that goes straight through. To send now: --urgent <reason>, or start the message with Landed:, Milestone:, Shipped:, Decide:.`);
  });

  it("never holds a relay to another bot, Dhiyaan's own CLI call, or Main's own message", async () => {
    const { chief, eng, design, sent, receipt } = await setup();
    expect(await receipt(eng.id, design.id, "Need the avatar spec")).toMatchObject({ delivery: "queued" });
    expect(await receipt(null, chief.id, "From the terminal")).toMatchObject({ delivery: "queued" });
    expect(await receipt(chief.id, eng.id, "Ship it")).toMatchObject({ delivery: "queued" });
    expect(sent.map((entry) => entry.threadId)).toEqual([design.id, chief.id, eng.id]);
  });

  it("lets --urgent steer straight in, from a bot or a peer thread, then delivers what was held right behind it", async () => {
    const { host, chief, eng, sent, receipt, digestCli } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    host.threads.set(chief.id, { ...host.threads.get(chief.id)!, status: "active" });
    expect(await receipt("thr_peer", chief.id, "Prod deploy is failing", "--urgent", "stop-work")).toMatchObject({ outcome: "steered" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatchObject({ threadId: chief.id, mode: "steer-if-active", senderThreadId: "thr_peer" });
    expect(sent[0]!.visible).not.toContain("GRAIL-767");
    expect(sent[1]).toMatchObject({ threadId: chief.id, mode: "queue-if-active", senderThreadId: eng.id });
    expect(sent[1]!.visible).toContain("- GRAIL-767 stalled 5h");
    expect((await digestCli()).items).toEqual([]);
    // The steer the plugin sent is the only kind BB lets into a running turn; a plain `bb thread tell` from the peer waits.
    const steer = { attempt: "join-turn" as const, initiator: "agent" as const, senderThreadId: "thr_peer", queuedMessages: [], experimental_submission: undefined };
    const blocks = [{ type: "text", text: sent[0]!.visible, mentions: [] }, { type: "text", text: sent[0]!.agentOnly, mentions: [], visibility: "agent-only" }];
    expect(laneDecision({ ...steer, originPluginId: "bots-sidebar", input: { blocks } } as never, "bots-sidebar", false)).toEqual({ action: "proceed" });
    expect(laneDecision({ ...steer, originPluginId: null, input: { blocks: [blocks[0]] } } as never, "bots-sidebar", false)).toEqual({ action: "wait", reason: HELD_REASON });
  });

  it("sends a landing or milestone now, carrying everything held in the same message so Main wakes once", async () => {
    const { chief, eng, design, sent, receipt, digestCli } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    await receipt(design.id, chief.id, "DES-4 picker in review");
    expect(await receipt(eng.id, chief.id, "Landed: GRAIL-712 #1192 merged")).toMatchObject({ delivery: "queued" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.visible).toMatch(/^\*\*From Eng Lead\*\*\n\nLanded: GRAIL-712 #1192 merged\n+---\n\n\*\*Digest\*\* · 2 routine updates/);
    expect(sent[0]!.visible).toContain("- DES-4 picker in review");
    expect(sent[0]!.agentOnly).toContain("[bot digest]");
    expect((await digestCli()).items).toEqual([]);
  });

  it("puts held relays back when the pass-through send fails, so nothing is dropped", async () => {
    const { chief, eng, sent, message, receipt, digestCli, setFailSends } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    setFailSends(true);
    expect((await message(eng.id, chief.id, "Milestone: wave 1 done")).exitCode).toBe(1);
    expect((await digestCli()).items).toEqual([expect.objectContaining({ text: "GRAIL-767 stalled 5h" })]);
    setFailSends(false);
    expect(sent).toEqual([]);
  });

  it("delivers the digest once the window passes, as one queued message, and keeps it on a failed send", async () => {
    const { host, chief, eng, design, sent, receipt, age, digestCli, setFailSends } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    await receipt(design.id, chief.id, "DES-4 picker in review");
    await host.harness.behavior.runSchedule("main-digest");
    expect(sent).toEqual([]);
    age(DIGEST_WINDOW_MS);
    setFailSends(true);
    await host.harness.behavior.runSchedule("main-digest");
    expect((await digestCli()).items).toHaveLength(2);
    setFailSends(false);
    await host.harness.behavior.runSchedule("main-digest");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId: chief.id, mode: "queue-if-active", senderThreadId: eng.id });
    expect(sent[0]!.visible).toContain("**Eng Lead**\n- GRAIL-767 stalled 5h");
    expect(sent[0]!.visible).toContain("**Design Lead**\n- DES-4 picker in review");
    await host.harness.behavior.runSchedule("main-digest");
    expect(sent).toHaveLength(1);
    // A delivered relay is not held twice: the same words start a new digest.
    expect(await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h")).toMatchObject({ delivery: "held", repeats: 1 });
  });

  it("keeps held relays across a plugin restart and delivers them after it", async () => {
    const { host, chief, eng, sent, receipt, age } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    await host.reload();
    host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; mode: string; senderThreadId?: string; input: { text: string; visibility?: string }[] }) => {
      sent.push({ threadId: args.threadId, mode: args.mode, senderThreadId: args.senderThreadId, visible: args.input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("\n"), agentOnly: "" });
      return { ok: true, delivery: "queued", queuedMessage: { id: "q", waitingOn: null } };
    });
    age(DIGEST_WINDOW_MS);
    await host.harness.behavior.runSchedule("main-digest");
    expect(sent).toEqual([expect.objectContaining({ threadId: chief.id, visible: expect.stringContaining("- GRAIL-767 stalled 5h") })]);
  });

  it(`goes at once when ${DIGEST_MAX_ITEMS} relays are held`, async () => {
    const { chief, eng, sent, receipt } = await setup();
    for (let index = 0; index < DIGEST_MAX_ITEMS; index++) await receipt(eng.id, chief.id, `GRAIL-${index} update`);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.visible).toContain(`${DIGEST_MAX_ITEMS} routine updates`);
  });

  it("follows Dhiyaan's own message to Main, and `bb bots digest --flush` sends on demand", async () => {
    const { chief, eng, sent, receipt, reply, digestCli } = await setup();
    await receipt(eng.id, chief.id, "GRAIL-767 stalled 5h");
    // An agent's or the plugin's own send to Main is not his turn.
    await reply(chief.id, { senderThreadId: eng.id, initiator: "agent" });
    await reply(chief.id);
    expect(sent).toEqual([]);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: DIGEST_AFTER_USER_MS + 2000 });
    expect(sent[0]).toMatchObject({ threadId: chief.id, mode: "queue-if-active" });
    await receipt(eng.id, chief.id, "GRAIL-768 in review");
    expect(await digestCli("--flush")).toEqual({ flushed: 1 });
    expect(sent).toHaveLength(2);
    expect(await digestCli("--flush")).toEqual({ flushed: 0 });
  });

  it("still counts a held relay as asking the Chief, so stuck is allowed afterwards", async () => {
    const { chief, eng, receipt, raise } = await setup();
    await receipt(eng.id, chief.id, "OPS-2: blocked on DNS, can you get the registrar login?");
    expect(await raise(eng.id, { action: "stuck", taskKey: "OPS-2", tried: "Two registrars", needed: "Registrar login" })).toMatchObject({ marked: "stuck" });
  });
});

describe("bot_raise decide", () => {
  const card = { action: "decide", taskKey: "GRAIL-712", question: "Which checkout should gifting use?", options: ["Stripe Checkout", "Our own form"], recommendation: "Stripe Checkout: ships this week", context: "Our own form needs PCI review." };

  it("shows a red decision on the bot's row with a card to end the turn with, once per task", async () => {
    const { eng, raise, counts } = await setup();
    const first = await raise(eng.id, card);
    expect(first).toMatchObject({ marked: "decide", taskKey: "GRAIL-712", id: expect.stringMatching(/^decide_/) });
    expect(first.card).toBe([
      "**Decision needed · GRAIL-712:** Which checkout should gifting use?", "", "Our own form needs PCI review.", "",
      "1. Stripe Checkout", "2. Our own form", "", "**Recommended:** Stripe Checkout: ships this week",
    ].join("\n"));
    expect((await counts())[eng.id]).toEqual({ decide: 1, stuck: 0 });
    // Raising it again, even reworded, returns the open card instead of a second red.
    const again = await raise(eng.id, { ...card, taskKey: "grail-712", question: "Checkout for gifting?" });
    expect(again).toMatchObject({ id: first.id, note: expect.stringMatching(/Already waiting/) });
    expect((await counts())[eng.id]).toEqual({ decide: 1, stuck: 0 });
    // Another task, or a lane-level call, is its own card.
    await raise(eng.id, { ...card, taskKey: "GRAIL-713" });
    await raise(eng.id, { ...card, taskKey: null, lane: "Billing" });
    expect((await raise(eng.id, { ...card, taskKey: null, lane: "billing" })).note).toMatch(/Already waiting/);
    expect((await counts())[eng.id]).toEqual({ decide: 3, stuck: 0 });
  });

  it("refuses a card without a question, 2–4 distinct options, or a task or lane, and from an agent", async () => {
    const { host, eng, raise } = await setup();
    await expect(raise(eng.id, { ...card, options: ["Only one"] })).rejects.toThrow();
    await expect(raise(eng.id, { ...card, options: ["a", "b", "c", "d", "e"] })).rejects.toThrow();
    await expect(raise(eng.id, { ...card, options: ["Same", "same"] })).rejects.toThrow(/differ/);
    await expect(raise(eng.id, { ...card, question: null })).rejects.toThrow(/question/);
    await expect(raise(eng.id, { ...card, taskKey: null })).rejects.toThrow(/taskKey .* or a lane/);
    await expect(raise(eng.id, { ...card, taskKey: "not a key" })).rejects.toThrow(/BB Task key/);
    host.threads.set("agent-1", makeThreadResponse({ id: "agent-1", projectId: "project", parentThreadId: eng.id }));
    await expect(raise("agent-1", card)).rejects.toThrow(/agent reports to its bot/);
    // done and stuck still need a task key.
    await expect(raise(eng.id, { action: "stuck", tried: "x", needed: "y" })).rejects.toThrow(/BB Task key/);
  });

  it("clears when Dhiyaan replies in that bot's conversation or marks it seen, survives a restart, and can be raised anew after", async () => {
    const { host, chief, eng, design, raise, counts, reply } = await setup();
    await raise(eng.id, card);
    await raise(design.id, { ...card, taskKey: "DES-4" });
    await host.reload();
    expect(await counts()).toEqual({ [eng.id]: { decide: 1, stuck: 0 }, [design.id]: { decide: 1, stuck: 0 } });
    // An agent or the plugin writing there is not his answer; his reply to another bot clears nothing here.
    await reply(eng.id, { senderThreadId: chief.id, initiator: "agent" });
    await reply(eng.id, { originPluginId: "bots-sidebar" });
    await reply(chief.id);
    expect((await counts())[eng.id]).toEqual({ decide: 1, stuck: 0 });
    await reply(eng.id);
    expect(await counts()).toEqual({ [design.id]: { decide: 1, stuck: 0 } });
    expect(await host.harness.behavior.callRpc("raises_mark_seen", { botId: design.id })).toEqual({ cleared: 1 });
    expect(await counts()).toEqual({});
    expect((await raise(eng.id, card)).note).toMatch(/Counted as a red decision/);
  });
});

describe("stalled-lead watchdog", () => {
  it("is quiet for a working lead, a lead waiting on a question, and an idle one", () => {
    const now = 10 * HOUR;
    const lead = { status: "active", pendingInteraction: false, lastEventAt: now - LEAD_STALL_MS, now };
    expect(leadStalled(lead)).toBe(true);
    expect(leadStalled({ ...lead, lastEventAt: now - LEAD_STALL_MS + 1 })).toBe(false);
    expect(leadStalled({ ...lead, pendingInteraction: true })).toBe(false);
    expect(leadStalled({ ...lead, status: "idle" })).toBe(false);
  });

  it("tells Main once per stall episode, from the stalled thread, and again only after it makes progress and stalls anew", async () => {
    const { host, chief, eng, design, sent } = await setup();
    const now = Date.now();
    host.threads.set(eng.id, { ...host.threads.get(eng.id)!, status: "active" });
    host.turnEvents.set(eng.id, [{ type: "item/completed", seq: 41, createdAt: now - 2 * HOUR }, { type: "item/started", seq: 42, createdAt: now - 47 * MINUTE }]);
    // Design Lead is active and logging; Main itself is never watched.
    host.threads.set(design.id, { ...host.threads.get(design.id)!, status: "active" });
    host.turnEvents.set(design.id, [{ type: "item/started", seq: 9, createdAt: now - MINUTE }]);
    host.threads.set(chief.id, { ...host.threads.get(chief.id)!, status: "active" });
    host.turnEvents.set(chief.id, [{ type: "item/started", seq: 3, createdAt: now - 3 * HOUR }]);
    const watch = () => host.harness.behavior.runSchedule("lead-stall-watch");
    await watch();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadId: chief.id, mode: "queue-if-active", senderThreadId: eng.id });
    expect(sent[0]!.visible).toBe(`**Worker board**\n\nStalled: Eng Lead's conversation (${eng.id}) has been active for 47m with no new events. It may be wedged: check it with \`bb thread log ${eng.id}\`, and interrupt or restart it if it is.`);
    expect(sent[0]!.agentOnly).toMatch(/^\[worker board\] The bots-sidebar plugin's stall watchdog/);
    await watch(); await watch();
    expect(sent).toHaveLength(1);
    // Progress resumes: a new event, so no stall, and the episode is forgotten.
    host.turnEvents.set(eng.id, [...host.turnEvents.get(eng.id)!, { type: "item/completed", seq: 43, createdAt: Date.now() }]);
    await watch();
    expect(sent).toHaveLength(1);
    // It wedges again later: one new alert.
    host.turnEvents.set(eng.id, [...host.turnEvents.get(eng.id)!, { type: "item/started", seq: 44, createdAt: Date.now() - 31 * MINUTE }]);
    await watch(); await watch();
    expect(sent).toHaveLength(2);
  });

  it("watches the board's lead threads too, never alerts on an unreadable log, and is off with the sweep", async () => {
    const { host, chief, sent, db } = await setup();
    const now = Date.now();
    db.prepare("INSERT INTO worker_stages(task_id, thread_id, task_key, stage, ticks, reason, lead_thread_id, notified_stage, changed_at, swept_at) VALUES ('t1', 'w1', 'GRAIL-1', 'working', 0, '', 'thr_orch', 'working', ?, ?)").run(now, now);
    host.threads.set("thr_orch", makeThreadResponse({ id: "thr_orch", projectId: "project", status: "active", title: "Eng orchestrator" }));
    host.harness.inspection.sdk.stub("threads.events.list", async () => { throw new Error("HTTP 503"); });
    await host.harness.behavior.runSchedule("lead-stall-watch");
    expect(sent).toEqual([]);
    host.harness.inspection.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) => threadId === "thr_orch" ? [{ type: "item/started", seq: 5, createdAt: now - HOUR }] : []);
    await host.harness.behavior.setSettings({ workerBoardSweep: false });
    await host.harness.behavior.runSchedule("lead-stall-watch");
    expect(sent).toEqual([]);
    await host.harness.behavior.setSettings({ workerBoardSweep: true });
    await host.harness.behavior.runSchedule("lead-stall-watch");
    expect(sent).toEqual([expect.objectContaining({ threadId: chief.id, senderThreadId: "thr_orch", visible: expect.stringContaining("Stalled: Eng orchestrator (thr_orch) has been active for 60m") })]);
  });
});

describe("Blocked flap rule", () => {
  const ack = { blocker: "stalled", prNumber: null, commitAt: 1_000, at: 5_000 };
  const row = { stage: "blocked" as const, reason: "stalled 7h, no PR", prNumber: null, lastCommitAt: 1_000 };
  it("treats a stall of any age as the same blocker until a commit, a PR or a different block", () => {
    expect(blockerKind("stalled 13h, no PR")).toBe("stalled");
    expect(blockerKind("thread in error")).toBe("thread in error");
    expect(blockerAlreadyTold(ack, row)).toBe(true);
    expect(blockerAlreadyTold(ack, { ...row, lastCommitAt: null })).toBe(true);
    expect(blockerAlreadyTold(ack, { ...row, lastCommitAt: 2_000 })).toBe(false);
    expect(blockerAlreadyTold({ ...ack, commitAt: null }, { ...row, lastCommitAt: 4_000 })).toBe(true);
    expect(blockerAlreadyTold({ ...ack, commitAt: null }, { ...row, lastCommitAt: 6_000 })).toBe(false);
    expect(blockerAlreadyTold(ack, { ...row, prNumber: 1200 })).toBe(false);
    expect(blockerAlreadyTold(ack, { ...row, reason: "thread in error" })).toBe(false);
    expect(blockerAlreadyTold(null, row)).toBe(false);
    expect(blockerAlreadyTold(ack, { ...row, stage: "working" })).toBe(false);
  });
  it("settles a blocker on any stage but Working", () => {
    expect(resolvesBlocker("working")).toBe(false);
    expect(resolvesBlocker("blocked")).toBe(false);
    for (const stage of ["watching", "ready", "holding", "done", "cancelled"] as const) expect(resolvesBlocker(stage)).toBe(true);
  });
});
