// BOT-96 regression suite: deterministic race-condition tests for check_back cancellation and
// busy-thread queueing. Models BB 0.51.0's queue lifecycle (claim -> message.dispatch -> wait /
// consume / drain-failure to failed_retrying -> failed_exhausted) through the plugin's public
// boundaries with zero test-only production seams.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, project, request } from "./backend-fixture";
import { installAutomations } from "./fake-automations";

type Host = Awaited<ReturnType<typeof backend>>;
type QueueEntry = ReturnType<typeof makeQueueEntry>;

const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function queueRows(host: Host, threadId: string): QueueEntry[] {
  return (host.queuedMessages.get(threadId) as QueueEntry[] | undefined) ?? [];
}

function setQueueRows(host: Host, threadId: string, rows: QueueEntry[]) {
  host.queuedMessages.set(threadId, rows);
}

function dueBlocks(automationId: string, prompt: string) {
  const text = `[bb automation due:${automationId}]\n\n${prompt}`;
  return { text, blocks: [{ type: "text" as const, text, mentions: [] }] };
}

function makeAutomationQueueRow(
  id: string,
  threadId: string,
  automationId: string,
  prompt: string,
  overrides: Partial<QueueEntry> = {},
): QueueEntry {
  const { blocks } = dueBlocks(automationId, prompt);
  return makeQueueEntry({
    id,
    threadId,
    origin: "plugin",
    originPluginId: "automations",
    initiator: "user",
    senderThreadId: null,
    content: blocks,
    state: "waiting",
    waitingOn: { kind: "plugin", pluginId: "bots-sidebar", reason: "held" },
    failureReason: null,
    ...overrides,
  });
}

async function setup() {
  const host = await backend([project()]);
  hosts.push(host);
  host.store.setState("segments_since", 1);
  const automations = installAutomations(host);
  const bot = await host.create("Flint");
  const rpc = host.harness.behavior.callRpc.bind(host.harness.behavior);
  const { threadId: conversation } = await rpc("conversation_create", {
    botId: bot.id,
    request: request(),
  }) as { threadId: string };

  const setStatus = (status: "idle" | "active") => {
    host.threads.set(conversation, { ...host.threads.get(conversation)!, status });
  };

  // Wire queue delete like BB 0.51.0 (404 when already absent; deletes even claimed rows).
  host.harness.inspection.sdk.stub("threads.queuedMessages.delete", async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
    const rows = queueRows(host, threadId);
    const index = rows.findIndex((row) => row.id === queuedMessageId);
    if (index < 0) throw Object.assign(new Error("HTTP 404: Queued message not found"), { status: 404 });
    rows.splice(index, 1);
    if (index > 0) rows[index - 1] = { ...rows[index - 1]!, groupWithNext: false };
    setQueueRows(host, threadId, rows);
    return { ok: true };
  });

  const scheduleCheckBack = async (note = "Check CI status", when = "in 5m") => {
    const raw = await host.harness.behavior.callAgentTool(
      "check_back",
      { when, note },
      { threadId: conversation, projectId: "project" },
    );
    const parsed = JSON.parse(String(raw)) as { id: string; note: string };
    const stored = [...automations.automations.values()].find((a) => a.execution.prompt.includes(note))!;
    return { checkBackId: parsed.id, automationId: stored.id, prompt: stored.execution.prompt };
  };

  const listCheckBacks = async () =>
    (await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { id: string; status: string; note: string }[] }).checkBacks;

  const cancel = (id: string) =>
    rpc("check_back_cancel", { id }) as Promise<{ id: string; status: string }>;

  const dispatchHook = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0]) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({
        thread: host.threads.get(conversation)!,
        project: { id: "project" },
        ...overrides,
      }),
    );

  /**
   * Simulates BB 0.51.0 `sendNextQueuedMessageIfPresent` draining a claimed group of rows
   * (including up to `maxRetries` retries so a lingering rejected row reaches `failed_exhausted`,
   * matching `setQueuedThreadMessageFailureReason` where a deleted row is a no-op).
   */
  const drainGroup = async (rowIds: string[], { maxAttempts = 4 } = {}) => {
    let lastDecision: Awaited<ReturnType<typeof dispatchHook>> | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const current = queueRows(host, conversation);
      const claimed = rowIds
        .map((id) => current.find((row) => row.id === id))
        .filter((row): row is QueueEntry => row !== undefined)
        .map((row) => ({ ...row, state: "claimed" as const }));
      if (claimed.length === 0) return { outcome: "absent" as const, attempts: attempt - 1, decision: lastDecision };
      const claimedMap = new Map(claimed.map((row) => [row.id, row]));
      setQueueRows(host, conversation, current.map((row) => claimedMap.get(row.id) ?? row));

      const blocks = claimed.flatMap((row) => row.content);
      const text = blocks.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n\n");
      const origins = new Set(claimed.map((row) => row.originPluginId));
      const initiators = new Set(claimed.map((row) => row.initiator));
      const senders = new Set(claimed.map((row) => row.senderThreadId));
      lastDecision = await dispatchHook({
        attempt: "start-turn",
        origin: claimed[0]!.origin,
        originPluginId: origins.size === 1 ? claimed[0]!.originPluginId : "mixed",
        initiator: initiators.size === 1 ? claimed[0]!.initiator : "mixed",
        senderThreadId: senders.size === 1 ? claimed[0]!.senderThreadId : "mixed",
        input: { blocks, text },
        queuedMessages: claimed,
      });

      const after = queueRows(host, conversation);
      if (lastDecision.action === "proceed") {
        // consumeClaimedRows deletes claimed rows only if all are still present.
        if (claimed.every((row) => after.some((r) => r.id === row.id))) {
          const drop = new Set(claimed.map((row) => row.id));
          setQueueRows(host, conversation, after.filter((row) => !drop.has(row.id)));
          return { outcome: "dispatched" as const, attempts: attempt, decision: lastDecision, dispatchedIds: claimed.map((r) => r.id) };
        }
        return { outcome: "claim-lost" as const, attempts: attempt, decision: lastDecision };
      }

      if (lastDecision.action === "wait") {
        // requeueClaimedQueuedThreadMessages: update surviving claimed rows to waitingOn plugin.
        const reason = lastDecision.reason;
        const waitingOn = { kind: "plugin" as const, pluginId: "bots-sidebar", reason };
        const claimIds = new Set(claimed.map((row) => row.id));
        setQueueRows(
          host,
          conversation,
          after.map((row) => claimIds.has(row.id) ? { ...row, state: "waiting" as const, waitingOn, failureReason: null } : row),
        );
        return { outcome: "waiting" as const, attempts: attempt, decision: lastDecision };
      }

      // action === "reject": mirrors releaseQueuedMessageClaims + setQueuedThreadMessageFailureReason
      // on claimed[0] (lines 139732 & 139915 of BB 0.51.0 start-server.js).
      const leadId = claimed[0]!.id;
      const failureReason = lastDecision.message;
      const claimIds = new Set(claimed.map((row) => row.id));
      const released = after.map((row) => claimIds.has(row.id) ? { ...row, state: "waiting" as const } : row);
      const leadIndex = released.findIndex((row) => row.id === leadId);
      if (leadIndex < 0) {
        // Row was deleted during message.dispatch: setQueuedThreadMessageFailureReason returns null!
        setQueueRows(host, conversation, released);
        return { outcome: "deleted-on-reject" as const, attempts: attempt, decision: lastDecision };
      }
      const nextState = attempt >= maxAttempts ? "failed_exhausted" as const : "failed_retrying" as const;
      released[leadIndex] = { ...released[leadIndex]!, state: nextState, failureReason };
      setQueueRows(host, conversation, released);
    }
    return { outcome: "failed_exhausted" as const, attempts: maxAttempts, decision: lastDecision };
  };

  /** Emits both `message.cancelled` and `experimental_thread.settled(cancelled)` like BB 0.51.0. */
  const emitCancelled = async (entry: QueueEntry) => {
    await host.harness.behavior.emitThreadEvent("message.cancelled", { entry });
    await host.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "cancelled",
      thread: host.threads.get(entry.threadId)!,
      entry,
    });
  };

  return {
    host, bot, rpc, conversation, automations,
    setStatus, scheduleCheckBack, listCheckBacks, cancel, dispatchHook, drainGroup, emitCancelled,
  };
}

describe("BOT-96: cancelled check-back queue cleanup and races", () => {
  it("cancel before enqueue: deletes automation and rejects late inline send with zero queued rows", async () => {
    const { host, conversation, automations, scheduleCheckBack, cancel, dispatchHook } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("Before enqueue");

    // Simulate BB failing to delete the schedule so automations still tries to send inline later.
    host.pluginRpcHandlers.set("automations/automations_delete", () => { throw new Error("transient delete failure"); });
    expect(await cancel(checkBackId)).toMatchObject({ status: "cancelled" });
    expect(automations.automations.has(automationId)).toBe(true);

    const { text, blocks } = dueBlocks(automationId, prompt);
    setQueueRows(host, conversation, []);
    const decision = await dispatchHook({
      attempt: "join-turn",
      origin: "plugin",
      originPluginId: "automations",
      initiator: "user",
      senderThreadId: null,
      input: { text, blocks },
      queuedMessages: [],
    });
    expect(decision).toEqual({ action: "reject", message: "This check-back was cancelled." });
    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("busy thread without cancel (thr_cdx5fpby7d root cause): held join-turn stays pending across prior turn settle, then runs when drained", async () => {
    const { host, conversation, automations, setStatus, scheduleCheckBack, listCheckBacks, dispatchHook, drainGroup } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("Check Wave 1 swarm");

    // Thread is actively running a turn when the check-back comes due (automations sends steer-if-active -> join-turn).
    setStatus("active");
    const { text, blocks } = dueBlocks(automationId, prompt);
    const joinDecision = await dispatchHook({
      attempt: "join-turn",
      origin: "plugin",
      originPluginId: "automations",
      initiator: "user",
      senderThreadId: null,
      input: { text, blocks },
      queuedMessages: [],
    });
    expect(joinDecision.action).toBe("wait");

    // Because it was held (queued), the check-back must remain pending (not firing!).
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("pending");
    const row = makeAutomationQueueRow("q_cb1", conversation, automationId, prompt);
    setQueueRows(host, conversation, [row]);
    await host.harness.behavior.emitThreadEvent("message.queued", { entry: row });

    // The previous turn finishes (thread.idle): check-back has NOT run yet, so it stays pending!
    await automations.settle(conversation, { text: "Finished earlier work." });
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("pending");

    // Queue drains the held check-back on the now-idle thread: it proceeds cleanly with zero failed_exhausted row!
    const drained = await drainGroup(["q_cb1"]);
    expect(drained.outcome).toBe("dispatched");
    expect(queueRows(host, conversation)).toEqual([]);
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("firing");

    await automations.settle(conversation, { text: "Swarm is healthy." });
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("done");
  });

  it("check-back held behind a queued user message stays pending until the user's turn finishes, then runs", async () => {
    const { host, conversation, automations, scheduleCheckBack, listCheckBacks, drainGroup } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("Wait behind user");

    const userRow = makeQueueEntry({
      id: "q_user",
      threadId: conversation,
      origin: null,
      originPluginId: null,
      initiator: "user",
      senderThreadId: null,
      content: [{ type: "text", text: "Answer me first", mentions: [] }],
      state: "waiting",
    });
    const cbRow = makeAutomationQueueRow("q_cb_behind", conversation, automationId, prompt);
    setQueueRows(host, conversation, [cbRow, userRow]);

    const held = await drainGroup(["q_cb_behind"]);
    expect(held.outcome).toBe("waiting");
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("pending");

    // User's turn runs and settles; queued check-back is still pending (not falsely done).
    setQueueRows(host, conversation, [cbRow]);
    await automations.settle(conversation, { text: "Answered user." });
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("pending");

    const ran = await drainGroup(["q_cb_behind"]);
    expect(ran.outcome).toBe("dispatched");
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("firing");
  });

  it("cancel after enqueue while thread is busy: removes already-enqueued due message immediately", async () => {
    const { host, conversation, setStatus, scheduleCheckBack, listCheckBacks, cancel, dispatchHook } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("After enqueue busy");

    setStatus("active");
    const { text, blocks } = dueBlocks(automationId, prompt);
    const joinDecision = await dispatchHook({
      attempt: "join-turn",
      origin: "plugin",
      originPluginId: "automations",
      initiator: "user",
      senderThreadId: null,
      input: { text, blocks },
      queuedMessages: [],
    });
    expect(joinDecision.action).toBe("wait");

    // Unrelated user message quoting the marker text must NOT be deleted.
    const humanQuote = makeQueueEntry({
      id: "q_human",
      threadId: conversation,
      origin: null,
      originPluginId: null,
      initiator: "user",
      senderThreadId: null,
      content: [{ type: "text", text: `Discussing [bb automation due:${automationId}] bug`, mentions: [] }],
      state: "waiting",
    });
    const dueRow = makeAutomationQueueRow("q_due", conversation, automationId, prompt);
    setQueueRows(host, conversation, [humanQuote, dueRow]);

    const result = await cancel(checkBackId);
    expect(result.status).toBe("cancelled");
    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("cancelled");
    expect(queueRows(host, conversation).map((r) => r.id)).toEqual(["q_human"]);
  });

  it("cancel during enqueue (between hook wait and DB commit): message.queued removes late-committed row immediately", async () => {
    const { host, conversation, setStatus, scheduleCheckBack, cancel, dispatchHook } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("During enqueue gap");

    setStatus("active");
    const { text, blocks } = dueBlocks(automationId, prompt);
    const joinDecision = await dispatchHook({
      attempt: "join-turn",
      origin: "plugin",
      originPluginId: "automations",
      initiator: "user",
      senderThreadId: null,
      input: { text, blocks },
      queuedMessages: [],
    });
    expect(joinDecision.action).toBe("wait");

    // Cancel finishes BEFORE BB commits the queued row (queue is still empty during cancel).
    expect(await cancel(checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);

    // Now BB commits the row and emits message.queued.
    const lateRow = makeAutomationQueueRow("q_late", conversation, automationId, prompt);
    setQueueRows(host, conversation, [lateRow]);
    await host.harness.behavior.emitThreadEvent("message.queued", { entry: lateRow });

    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("cancel during enqueue (row lands while slow automations_delete is in flight): cleaned up before cancel resolves", async () => {
    const { host, conversation, setStatus, scheduleCheckBack, cancel } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("During slow delete");
    setStatus("active");

    const origDelete = host.pluginRpcHandlers.get("automations/automations_delete")!;
    const deleteStarted = deferred();
    const releaseDelete = deferred();
    host.pluginRpcHandlers.set("automations/automations_delete", async (input) => {
      deleteStarted.resolve();
      await releaseDelete.promise;
      return origDelete(input);
    });

    const cancelling = cancel(checkBackId);
    await deleteStarted.promise;

    // Enqueue lands mid-delete without message.queued having run yet.
    setQueueRows(host, conversation, [makeAutomationQueueRow("q_mid", conversation, automationId, prompt)]);
    releaseDelete.resolve();

    expect(await cancelling).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("core wait after hook proceed: reverts firing -> pending on message.queued, and cancel before message.queued still cancels and removes row", async () => {
    const { host, conversation, scheduleCheckBack, listCheckBacks, cancel, dispatchHook } = await setup();

    // Case A: message.queued arrives before cancel (e.g. thread hit pending interaction after proceed).
    const first = await scheduleCheckBack("Core wait A");
    const firstInput = dueBlocks(first.automationId, first.prompt);
    expect(await dispatchHook({
      attempt: "start-turn",
      origin: "plugin",
      originPluginId: "automations",
      input: firstInput,
      queuedMessages: [],
    })).toEqual({ action: "proceed" });
    expect((await listCheckBacks()).find((cb) => cb.id === first.checkBackId)?.status).toBe("firing");

    const rowA = makeAutomationQueueRow("q_core_a", conversation, first.automationId, first.prompt, {
      waitingOn: { kind: "interaction" },
    });
    setQueueRows(host, conversation, [rowA]);
    await host.harness.behavior.emitThreadEvent("message.queued", { entry: rowA });
    expect((await listCheckBacks()).find((cb) => cb.id === first.checkBackId)?.status).toBe("pending");
    expect(await cancel(first.checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);

    // Case B: cancel runs BEFORE message.queued arrives while row is sitting un-claimed in queue.
    const second = await scheduleCheckBack("Core wait B");
    const secondInput = dueBlocks(second.automationId, second.prompt);
    expect(await dispatchHook({
      attempt: "start-turn",
      origin: "plugin",
      originPluginId: "automations",
      input: secondInput,
      queuedMessages: [],
    })).toEqual({ action: "proceed" });
    expect((await listCheckBacks()).find((cb) => cb.id === second.checkBackId)?.status).toBe("firing");

    const rowB = makeAutomationQueueRow("q_core_b", conversation, second.automationId, second.prompt, {
      waitingOn: { kind: "thread-busy" },
    });
    setQueueRows(host, conversation, [rowB]);
    expect(await cancel(second.checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);
    // Late message.queued afterwards is an error-free no-op.
    const emitResult = await host.harness.behavior.emitThreadEvent("message.queued", { entry: rowB });
    expect(emitResult.errors).toEqual([]);
    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("late out-of-order message.queued after row already dispatched does not revert a truly running check-back", async () => {
    const { host, conversation, scheduleCheckBack, listCheckBacks, cancel, dispatchHook } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("Already running");
    const input = dueBlocks(automationId, prompt);

    expect(await dispatchHook({
      attempt: "start-turn",
      origin: "plugin",
      originPluginId: "automations",
      input,
      queuedMessages: [],
    })).toEqual({ action: "proceed" });

    // Queue is empty because the row was already consumed by the running turn.
    const ghostRow = makeAutomationQueueRow("q_gone", conversation, automationId, prompt);
    setQueueRows(host, conversation, []);
    await host.harness.behavior.emitThreadEvent("message.queued", { entry: ghostRow });

    expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("firing");
    await expect(cancel(checkBackId)).rejects.toThrow(/running now/);
  });

  it("deterministic drain vs cancel race: whichever enters first wins cleanly with zero zombie rows", async () => {
    // Subcase 1: cancel enters first (paused in slow automations_delete) while drain awaits lock.
    {
      const { host, conversation, scheduleCheckBack, listCheckBacks, cancel, drainGroup } = await setup();
      const { checkBackId, automationId, prompt } = await scheduleCheckBack("Race cancel wins");
      const row = makeAutomationQueueRow("q_race_1", conversation, automationId, prompt);
      setQueueRows(host, conversation, [row]);

      const origDelete = host.pluginRpcHandlers.get("automations/automations_delete")!;
      const deleteStarted = deferred();
      const releaseDelete = deferred();
      host.pluginRpcHandlers.set("automations/automations_delete", async (input) => {
        deleteStarted.resolve();
        await releaseDelete.promise;
        return origDelete(input);
      });

      const cancelling = cancel(checkBackId);
      await deleteStarted.promise;
      const draining = drainGroup(["q_race_1"]);
      releaseDelete.resolve();

      const [cancelRes, drainRes] = await Promise.all([cancelling, draining]);
      expect(cancelRes.status).toBe("cancelled");
      expect(drainRes.outcome).toBe("deleted-on-reject");
      expect(queueRows(host, conversation)).toEqual([]);
      expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("cancelled");
    }

    // Subcase 2: drain enters first (paused inside queuedMessages.list for lane check) while cancel waits.
    {
      const { host, conversation, scheduleCheckBack, listCheckBacks, cancel, drainGroup } = await setup();
      const { checkBackId, automationId, prompt } = await scheduleCheckBack("Race drain wins");
      const row = makeAutomationQueueRow("q_race_2", conversation, automationId, prompt);
      setQueueRows(host, conversation, [row]);

      const listStarted = deferred();
      const releaseList = deferred();
      let gated = false;
      host.harness.inspection.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => {
        if (!gated) {
          gated = true;
          listStarted.resolve();
          await releaseList.promise;
        }
        return queueRows(host, threadId);
      });

      const draining = drainGroup(["q_race_2"]);
      await listStarted.promise;
      const cancelling = cancel(checkBackId);
      releaseList.resolve();

      const [drainRes, cancelSettled] = await Promise.all([draining, cancelling.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }))]);
      expect(drainRes.outcome).toBe("dispatched");
      expect(cancelSettled.ok).toBe(false);
      expect(queueRows(host, conversation)).toEqual([]);
      expect((await listCheckBacks()).find((cb) => cb.id === checkBackId)?.status).toBe("firing");
    }
  });

  it("stale admission on drain (cancelled, done, or paused bot): deletes queued row instead of leaving failed_exhausted zombie", async () => {
    const { host, bot, rpc, conversation, automations, scheduleCheckBack, cancel, drainGroup } = await setup();

    // 1. Cancelled check-back whose queued row survived (e.g. missed message.queued or restart mid-cancel).
    const cancelled = await scheduleCheckBack("Stale cancelled");
    expect(await cancel(cancelled.checkBackId)).toMatchObject({ status: "cancelled" });
    setQueueRows(host, conversation, [makeAutomationQueueRow("q_stale_cancel", conversation, cancelled.automationId, cancelled.prompt)]);
    const cancelDrain = await drainGroup(["q_stale_cancel"]);
    expect(cancelDrain.outcome).toBe("deleted-on-reject");
    expect(queueRows(host, conversation)).toEqual([]);

    // 2. Check-back already settled as `done` (recovery from pre-fix thr_cdx5fpby7d zombie state).
    const done = await scheduleCheckBack("Stale done");
    await automations.fire(done.automationId);
    await automations.settle(conversation, { text: "Done already." });
    setQueueRows(host, conversation, [makeAutomationQueueRow("q_stale_done", conversation, done.automationId, done.prompt)]);
    const doneDrain = await drainGroup(["q_stale_done"]);
    expect(doneDrain.outcome).toBe("deleted-on-reject");
    expect(queueRows(host, conversation)).toEqual([]);

    // 3. Cancelled check-back draining while the bot is paused: still removed cleanly!
    const pausedCancelled = await scheduleCheckBack("Stale while paused");
    expect(await cancel(pausedCancelled.checkBackId)).toMatchObject({ status: "cancelled" });
    await rpc("pause_set", { scope: "bot", targetId: bot.id, paused: true });
    setQueueRows(host, conversation, [makeAutomationQueueRow("q_stale_paused", conversation, pausedCancelled.automationId, pausedCancelled.prompt)]);
    const pausedDrain = await drainGroup(["q_stale_paused"]);
    expect(pausedDrain.outcome).toBe("deleted-on-reject");
    expect(queueRows(host, conversation)).toEqual([]);

    // 4. Transient delete failure on attempt 1 is retried and cleaned up on attempt 2 without reaching failed_exhausted.
    await rpc("pause_set", { scope: "bot", targetId: bot.id, paused: false });
    const flaky = await scheduleCheckBack("Stale flaky delete");
    expect(await cancel(flaky.checkBackId)).toMatchObject({ status: "cancelled" });
    setQueueRows(host, conversation, [makeAutomationQueueRow("q_stale_flaky", conversation, flaky.automationId, flaky.prompt)]);
    let failFirst = true;
    host.harness.inspection.sdk.stub("threads.queuedMessages.delete", async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      if (failFirst) { failFirst = false; throw new Error("HTTP 503: temporary"); }
      setQueueRows(host, threadId, queueRows(host, threadId).filter((r) => r.id !== queuedMessageId));
      return { ok: true };
    });
    const flakyDrain = await drainGroup(["q_stale_flaky"]);
    expect(flakyDrain.outcome).toBe("deleted-on-reject");
    expect(flakyDrain.attempts).toBe(2);
    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("grouped dispatch with one cancelled and one live check-back: removes only the cancelled row and lets the live row dispatch cleanly", async () => {
    // Test both orders: [live, cancelled] and [cancelled, live].
    for (const order of ["live-first", "cancelled-first"] as const) {
      const { host, conversation, scheduleCheckBack, listCheckBacks, cancel, drainGroup } = await setup();
      const live = await scheduleCheckBack(`Live ${order}`);
      const stale = await scheduleCheckBack(`Stale ${order}`);
      expect(await cancel(stale.checkBackId)).toMatchObject({ status: "cancelled" });

      const liveRow = makeAutomationQueueRow("q_live", conversation, live.automationId, live.prompt, { groupWithNext: order === "live-first" });
      const staleRow = makeAutomationQueueRow("q_stale", conversation, stale.automationId, stale.prompt, { groupWithNext: order === "cancelled-first" });
      const rows = order === "live-first" ? [liveRow, staleRow] : [staleRow, liveRow];
      setQueueRows(host, conversation, rows);

      // First drain removes only q_stale and holds q_live briefly (never marks q_live failed_retrying/failed_exhausted).
      const firstPass = await drainGroup(rows.map((r) => r.id));
      expect(firstPass.outcome).toBe("waiting");
      expect(firstPass.decision).toMatchObject({ action: "wait", recheckAt: expect.any(Number) });
      expect(queueRows(host, conversation)).toEqual([
        expect.objectContaining({ id: "q_live", state: "waiting", failureReason: null }),
      ]);
      expect((await listCheckBacks()).find((cb) => cb.id === live.checkBackId)?.status).toBe("pending");

      // Re-drain dispatches q_live alone.
      const secondPass = await drainGroup(["q_live"]);
      expect(secondPass.outcome).toBe("dispatched");
      expect(queueRows(host, conversation)).toEqual([]);
      expect((await listCheckBacks()).find((cb) => cb.id === live.checkBackId)?.status).toBe("firing");
    }
  });

  it("grouped dispatch of two live check-backs marks both firing and settles both done", async () => {
    const { host, conversation, automations, scheduleCheckBack, listCheckBacks, drainGroup } = await setup();
    const first = await scheduleCheckBack("Live one");
    const second = await scheduleCheckBack("Live two");
    setQueueRows(host, conversation, [
      makeAutomationQueueRow("q_1", conversation, first.automationId, first.prompt, { groupWithNext: true }),
      makeAutomationQueueRow("q_2", conversation, second.automationId, second.prompt, { groupWithNext: false }),
    ]);

    const drained = await drainGroup(["q_1", "q_2"]);
    expect(drained.outcome).toBe("dispatched");
    expect((await listCheckBacks()).map((cb) => cb.status)).toEqual(["firing", "firing"]);

    await automations.settle(conversation, { text: "Both handled." });
    expect((await listCheckBacks()).map((cb) => cb.status)).toEqual(["done", "done"]);
  });

  it("transient queue delete failure during cancel does not fail cancel; idempotent re-cancel cleans up lingering row", async () => {
    const { host, conversation, scheduleCheckBack, cancel } = await setup();
    const { checkBackId, automationId, prompt } = await scheduleCheckBack("Transient delete error");
    const row = makeAutomationQueueRow("q_flaky", conversation, automationId, prompt, { state: "failed_exhausted", failureReason: "This check-back was cancelled." });
    setQueueRows(host, conversation, [row]);

    let failOnce = true;
    host.harness.inspection.sdk.stub("threads.queuedMessages.delete", async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      if (failOnce) { failOnce = false; throw new Error("HTTP 503: busy"); }
      setQueueRows(host, threadId, queueRows(host, threadId).filter((r) => r.id !== queuedMessageId));
      return { ok: true };
    });

    expect(await cancel(checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation).map((r) => r.id)).toEqual(["q_flaky"]);

    // Retrying cancel cleans up the lingering row (including an existing failed_exhausted zombie).
    expect(await cancel(checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);
  });

  it("message.cancelled settles only the cancelled queued check-back, never an unrelated firing check-back or running routine", async () => {
    const { host, bot, rpc, conversation, automations, scheduleCheckBack, listCheckBacks, emitCancelled } = await setup();
    const activeCb = await scheduleCheckBack("Currently firing");
    const queuedCb = await scheduleCheckBack("Queued beside it");

    // Start activeCb so it is firing on the conversation.
    await automations.fire(activeCb.automationId);
    expect((await listCheckBacks()).find((cb) => cb.id === activeCb.checkBackId)?.status).toBe("firing");

    // User deletes queuedCb directly from BB's Queue drawer.
    const queuedRow = makeAutomationQueueRow("q_other", conversation, queuedCb.automationId, queuedCb.prompt);
    await emitCancelled(queuedRow);

    const afterCbDelete = await listCheckBacks();
    expect(afterCbDelete.find((cb) => cb.id === activeCb.checkBackId)?.status).toBe("firing");
    expect(afterCbDelete.find((cb) => cb.id === queuedCb.checkBackId)?.status).toBe("cancelled");

    // User also deletes an ordinary draft while a targeted routine is running: routine stays running.
    await automations.settle(conversation, { text: "Done." });
    const routine = await rpc("routine_create", {
      botId: bot.id,
      name: "Watch",
      prompt: "Check alerts.",
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      target: "main",
      quietEnabled: false,
    }) as { automationId: string };
    await automations.fire(routine.automationId);
    await emitCancelled(makeQueueEntry({ id: "q_draft", threadId: conversation, originPluginId: null, content: [{ type: "text", text: "draft", mentions: [] }] }));
    expect(host.store.routines.runs.runningForThread(conversation)?.automationId).toBe(routine.automationId);
  });

  it("queued check-back whose note quotes another check-back's due marker matches only its own header marker", async () => {
    const { host, conversation, scheduleCheckBack, cancel } = await setup();
    const first = await scheduleCheckBack("Target one");
    const second = await scheduleCheckBack(`Investigate [bb automation due:${first.automationId}]`);

    setQueueRows(host, conversation, [
      makeAutomationQueueRow("q_first", conversation, first.automationId, first.prompt),
      makeAutomationQueueRow("q_second", conversation, second.automationId, second.prompt),
    ]);

    expect(await cancel(first.checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation).map((r) => r.id)).toEqual(["q_second"]);
  });

  it("rejects check-back cancel on unknown id, ignores 404 thread on queue read, and warns without throwing on 503", async () => {
    const { host, conversation, scheduleCheckBack, cancel } = await setup();
    await expect(cancel("cb_missing")).rejects.toThrow(/no longer exists/);

    const warn = vi.spyOn(host.bb.log, "warn");
    const deletedThreadCb = await scheduleCheckBack("Deleted thread check-back");
    host.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => {
      throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
    });
    expect(await cancel(deletedThreadCb.checkBackId)).toMatchObject({ status: "cancelled" });
    expect(queueRows(host, conversation)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    const transientCb = await scheduleCheckBack("Transient list error check-back");
    host.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => {
      throw new Error("HTTP 503: temporary outage");
    });
    expect(await cancel(transientCb.checkBackId)).toMatchObject({ status: "cancelled" });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/503/));
  });

  it("fresh unrelated thread archive still cancels firing check-backs on that thread", async () => {
    const { host, conversation, automations, scheduleCheckBack, listCheckBacks } = await setup();
    const cb = await scheduleCheckBack("Will archive");
    await automations.fire(cb.automationId);
    const archived = makeThreadResponse({ ...host.threads.get(conversation)!, archivedAt: Date.now() });
    host.threads.set(conversation, archived);
    await host.harness.behavior.emitThreadEvent("thread.archived", { thread: archived });
    expect((await listCheckBacks()).find((row) => row.id === cb.checkBackId)?.status).toBe("cancelled");
  });
});
