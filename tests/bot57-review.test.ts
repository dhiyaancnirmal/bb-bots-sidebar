import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import {
  makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse, makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID } from "./backend-fixture";
import { isTyped } from "../lib/message-lanes";

// BOT-57's review repros (PR #47). All but the failover one run BB 0.50.1's queue logic, read from a bb-app
// package (BOT57_BB_SERVER=<bb-app>/server/dist/start-server.js), with disposable in-memory storage;
// without it they are skipped. tests/message-lanes.test.ts covers the held-steer and unseen-row rules on the fake host.
const server = process.env.BOT57_BB_SERVER;
const core = server ? readFileSync(server, "utf8") : "";
function coreFunctions(names: string[], bindings: Record<string, unknown>) {
  const declarations = names.map((name) => {
    const start = core.match(new RegExp(`^(?:async )?function ${name}\\(`, "m"))?.index;
    if (start === undefined) throw new Error(`Missing BB function ${name}`);
    return core.slice(start, core.indexOf("\n}", start) + 2);
  });
  return new Function(...Object.keys(bindings), `${declarations.join("\n")}\nreturn { ${names.join(", ")} };`)(...Object.values(bindings));
}

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});
async function fixture() {
  const host = await backend();
  hosts.push(host);
  const thread = makeThreadResponse({ id: "thr_review", projectId: "project", status: "active" });
  host.threads.set(thread.id, thread);
  const hook = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0]) =>
    host.harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({ thread: host.threads.get(thread.id)!, project: { id: thread.projectId }, ...overrides }),
    );
  return { host, thread, hook };
}

type Entry = ReturnType<typeof makeQueueEntry>;
const input = (text: string) => [{ type: "text" as const, text, mentions: [] }];
const agent = (threadId: string) => makeQueueEntry({
  id: "agent", threadId, state: "waiting", waitingOn: { kind: "thread-busy" },
  initiator: "agent", senderThreadId: "thr_sender", content: input("Worker report"),
});
const idleDrain = (rows: Entry[]) => {
  const stored = rows.map((row) => ({
    ...row,
    waitingOn: row.waitingOn ? JSON.stringify(row.waitingOn) : null,
    editHeldUntil: null,
  }));
  const deps = { db: { transaction: (transaction: (tx: unknown) => unknown) => transaction(null) }, hub: { notifyThread() {} } };
  const functions = coreFunctions([
    "queuedMessageGroupingEnvelopeMatches", "collectLeadGroupIds", "partitionQueuedMessageGroups",
    "isQueuedThreadMessageGroupEditHeld", "isQueuedMessageFailedState", "isIdleDrainableQueuedMessage",
    "isAutomaticQueuedThreadMessageGroupClaimAllowed", "claimNextQueuedThreadMessageGroup",
    "createAutomaticQueuedMessageGroupEligibility",
  ], {
    IDLE_DRAINABLE_WAIT_KINDS: ["thread-busy", "turn-starting", "stopping"],
    getActiveTurnId: () => null,
    parseStoredQueuedThreadMessageWaitingOn: (row: typeof stored[number]) => row.waitingOn === null ? null : JSON.parse(row.waitingOn),
    hasClaimedQueuedThreadMessages: () => false,
    listQueuedThreadMessages: () => stored,
    isThreadQueueAutoSendPaused: () => false,
    claimQueuedThreadMessagesInTransaction: (_tx: unknown, candidates: typeof stored) =>
      candidates.map((row) => ({ ...rows.find((entry) => entry.id === row.id)!, state: "claimed" })),
  });
  return functions.claimNextQueuedThreadMessageGroup(deps.db, deps.hub, rows[0]!.threadId,
    functions.createAutomaticQueuedMessageGroupEligibility(deps, {
      now: Date.now(), retryingFailure: false, thread: { id: rows[0]!.threadId, status: "idle" },
    })) as Entry[] | null;
};

it.skipIf(!server)("dispatches a user's explicit queue draft before a waiting agent report", async () => {
  const { host, thread, hook } = await fixture();
  const rows = [agent(thread.id)];
  host.queuedMessages.set(thread.id, rows);
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: rows[0]! });
  const emitted: unknown[] = [];
  const { createQueuedMessageForThread } = coreFunctions(["createQueuedMessageForThread"], {
    ensureThreadQueueIsWritable() {},
    resolvePromptAttachmentReferences: ({ input }: { input: unknown }) => input,
    buildExecutionOptions: () => rows[0],
    threadTargetHostId: () => null,
    resolveMessageSenderThreadId: () => null,
    getThread: () => thread,
    admitQueuedMessage: () => ({ hasProviderSession: true }),
    createQueuedThreadMessageInTransaction: (_tx: unknown, options: Partial<Entry>) => {
      const row = makeQueueEntry({ ...options, id: "user", initiator: "user", state: "waiting" });
      rows.push(row);
      return row;
    },
    isThreadQueueAutoSendPaused: () => false,
    captureUserMessageSentTelemetry() {},
    isActiveTurnMainRunIdle: () => false,
    toThreadQueuedMessage: (row: Entry) => row,
    emitPluginMessageQueued: (entry: unknown) => emitted.push(entry),
  });
  await createQueuedMessageForThread({
    db: { transaction: (transaction: (tx: unknown) => unknown) => transaction(null) },
    config: { dataDir: "/unused" },
    hub: { notifyThread() {} },
  }, { thread, payload: { input: input("Please address my message first") } });
  for (const entry of emitted as Entry[]) await host.harness.behavior.emitThreadEvent("message.queued", { entry });
  host.threads.set(thread.id, { ...thread, status: "idle" });
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: host.threads.get(thread.id)!, lastAssistantText: null });
  const claimed = idleDrain(rows)!;
  const decision = await hook({ attempt: "start-turn", queuedMessages: claimed });
  const first = decision.action === "proceed" ? claimed[0]?.id : "held";
  console.log({ queued: rows.map(({ id }) => id), explicitCreateEvents: emitted.length, first });
  expect(first).not.toBe("agent");
});

it.skipIf(!server)("resumes a lone held plain agent steer once the target goes idle", async () => {
  const { host, thread, hook } = await fixture();
  const row = agent(thread.id);
  const hold = await hook({ attempt: "join-turn", initiator: row.initiator, senderThreadId: row.senderThreadId });
  expect(hold.action).toBe("wait");
  if (hold.action !== "wait") throw new Error("Expected plain steer to be held");
  const held = { ...row, waitingOn: { kind: "plugin" as const, pluginId: "bots-sidebar", reason: hold.reason } };
  host.queuedMessages.set(thread.id, [held]);
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: held });
  const before = host.harness.inspection.recheckCount;
  host.threads.set(thread.id, { ...thread, status: "idle" });
  await host.harness.behavior.emitThreadEvent("thread.idle", { thread: host.threads.get(thread.id)!, lastAssistantText: null });
  const candidate = idleDrain([held]);
  const rechecked = host.harness.inspection.recheckCount > before;
  console.log({ waitingOn: held.waitingOn.kind, idleDrainCandidate: candidate, pluginRechecked: rechecked });
  expect(Boolean(candidate) || rechecked).toBe(true);
});

it("keeps an agent-authored failed turn out of the user's lane when switching harness", async () => {
  const { host } = await fixture();
  const bot = await host.create();
  host.store.mutate(bot.id, (current) => ({
    ...current, fallback: { providerId: "claude-code", model: "Claude Sonnet", reasoningLevel: "high", serviceTier: "standard", permissionMode: "full" },
  }));
  const source = makeThreadResponse({
    id: "thr_source", projectId: PERSONAL_ID, providerId: "pi", status: "error",
    environmentId: "env-source", queuedMessageCount: 0, title: "Synthetic conversation",
  });
  host.threads.set(source.id, source);
  host.store.bind(source.id, bot.id);
  host.turnEvents.set(source.id, [{
    seq: 10, type: "client/turn/requested", data: {
      requestId: "req-1", retryOfRequestId: null, initiator: "agent", senderThreadId: "thr_sender",
      input: input("Worker report, authored by another agent"),
    },
  }]);
  const emitted = await host.harness.behavior.emitThreadEvent("turn.failed", makeTurnFailedEvent({
    threadId: source.id, requestId: "req-1", rateLimits: null,
    errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: null },
  }));
  expect(emitted.errors).toEqual([]);
  const target = host.store.harnessLink(source.id, "next")!.threadId;
  const spawned = host.spawnInputs.find(({ threadId }) => threadId === target)!;
  const isUser = isTyped({ initiator: "user", senderThreadId: null, originPluginId: "bots-sidebar", content: spawned.input }, "bots-sidebar");
  console.log({ originalAuthor: "agent", replayClassifiedAsTyped: isUser });
  expect(isUser).toBe(false);
});

it.skipIf(!server)("keeps a typed message separate from a senderless plugin message in an existing BB group", async () => {
  const { host, thread, hook } = await fixture();
  const rows = [
    makeQueueEntry({ id: "user", threadId: thread.id, content: input("My own message"), state: "waiting", waitingOn: { kind: "thread-busy" } }),
    makeQueueEntry({ id: "plugin", threadId: thread.id, content: input("Plugin report"), origin: "plugin", originPluginId: "bots-sidebar", state: "waiting", waitingOn: { kind: "thread-busy" } }),
  ];
  host.queuedMessages.set(thread.id, rows);
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: rows[0]! });
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: rows[1]! });
  const { applyQueuedThreadMessageGroupBoundary } = coreFunctions([
    "applyQueuedThreadMessageGroupBoundary", "queuedMessageGroupingEnvelopeMatches", "stringArraysEqual",
  ], {
    listQueuedThreadMessages: () => rows,
    queuedThreadMessages: { id: "id" },
    eq: (_column: unknown, id: string) => id,
  });
  const result = applyQueuedThreadMessageGroupBoundary({
    update: () => ({
      set: ({ groupWithNext }: { groupWithNext: boolean }) => ({
        where: (id: string) => ({ run: () => { rows.find((row) => row.id === id)!.groupWithNext = groupWithNext; } }),
      }),
    }),
  }, ["user", "plugin"], thread.id, "plugin");
  expect(result.kind).toBe("updated");
  const another = agent(thread.id);
  rows.push(another);
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: another });
  host.threads.set(thread.id, { ...thread, status: "idle" });
  const claimed = idleDrain(rows)!;
  const decision = await hook({ attempt: "start-turn", queuedMessages: claimed });
  const dispatched = decision.action === "proceed" ? claimed.map(({ id }) => id) : [];
  console.log({ groupResult: result.kind, dispatched });
  expect(dispatched).toEqual(["user"]);
});

it.skipIf(!server)("groups ready same-sender reports while the user has a draft scheduled for tomorrow", async () => {
  const { host, thread, hook } = await fixture();
  const scheduled = makeQueueEntry({
    id: "tomorrow", threadId: thread.id, state: "scheduled", waitingOn: { kind: "time" },
    sendAt: Date.now() + 86_400_000, content: input("Tomorrow's draft"),
  });
  const rows = [scheduled];
  host.queuedMessages.set(thread.id, rows);
  await host.harness.behavior.emitThreadEvent("message.queued", { entry: scheduled });
  for (const id of ["report-1", "report-2", "report-3"]) {
    const report = { ...agent(thread.id), id, content: input(id) };
    rows.push(report);
    await host.harness.behavior.emitThreadEvent("message.queued", { entry: report });
  }
  host.threads.set(thread.id, { ...thread, status: "idle" });
  const turns: string[][] = [];
  for (let i = 0; i < 3; i++) {
    const claimed = idleDrain(rows);
    if (!claimed) break;
    expect(await hook({ attempt: "start-turn", queuedMessages: claimed })).toEqual({ action: "proceed" });
    turns.push(claimed.map(({ id }) => id));
    for (const { id } of claimed) rows.splice(rows.findIndex((row) => row.id === id), 1);
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: claimed[0]! });
  }
  console.log({ pending: rows.map(({ id }) => id), turns });
  expect(turns).toEqual([["report-1", "report-2", "report-3"]]);
});
