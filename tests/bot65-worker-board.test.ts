import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function setup({ resolvableLead = true } = {}) {
  const host = await backend();
  hosts.push(host);
  const worker = "thr_worker001";
  const lead = "thr_thelead01";
  const tasks = [
    { id: "task-1", projectId: "tracker", key: "TEST-1", title: "Synthetic review", status: "in_progress", labelIds: [] },
  ];
  const attached = new Map([["task-1", worker]]);
  const now = Date.now();
  const thread = (id: string) => makeThreadResponse({
    id, status: "idle", projectId: PERSONAL_ID, createdAt: now, updatedAt: now, latestAttentionAt: now,
  });
  host.threads.set(worker, thread(worker));
  if (resolvableLead) host.threads.set(lead, thread(lead));
  const reportTo = (id: string, recipient: string) => host.turnEvents.set(id, [
    { type: "client/turn/requested", seq: 1, data: { requestId: "dispatch", input: [{ type: "text", text: `Report to ${recipient}.`, mentions: [] }] } },
  ]);
  reportTo(worker, lead);

  const rpc = host.pluginRpcHandlers;
  rpc.set("tasks/listAllTasks", (input) => ({
    tasks: tasks.filter((task) => (input as { statuses: string[] }).statuses.includes(task.status)),
  }));
  rpc.set("tasks/getTask", (input) => ({
    task: tasks.find((task) => task.id === (input as { taskId: string }).taskId) ?? null,
  }));
  rpc.set("tasks/listTaskThreads", (input) => ({
    taskThreads: [{ threadId: attached.get((input as { taskId: string }).taskId) }],
  }));
  rpc.set("tasks/labelsByProject", () => ({ tracker: [] }));

  const archived: string[] = [];
  host.harness.inspection.sdk.stub("threads.output", async () => ({ output: "Synthetic progress." }));
  function archive(id: string) {
    host.threads.set(id, { ...host.threads.get(id)!, archivedAt: Date.now() });
  }
  host.harness.inspection.sdk.stub("threads.archive", async ({ threadId }: { threadId: string }) => {
    archived.push(threadId);
    archive(threadId);
    return host.threads.get(threadId)!;
  });
  const messages: { recipient: string; text: string }[] = [];
  let refuse = false;
  let refused = 0;
  host.harness.inspection.sdk.stub("threads.send", async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
    if (refuse) {
      refused++;
      throw new Error("HTTP 503: temporary delivery failure");
    }
    messages.push({ recipient: threadId, text: input[0]!.text });
    return { ok: true, delivery: "queued" };
  });
  const sweep = () => host.harness.behavior.runSchedule("worker-board");
  const done = () => { tasks[0]!.status = "done"; };
  const setWorker = (overrides: Partial<ReturnType<typeof thread>>) => {
    host.threads.set(worker, { ...host.threads.get(worker)!, ...overrides });
  };
  const reopen = async () => {
    setWorker({ archivedAt: null });
    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: host.threads.get(worker)! });
  };
  const lines = (label: string) => messages.filter((message) => message.recipient === lead)
    .flatMap((message) => message.text.split("\n").filter((line) => line.startsWith(label)));
  return {
    host, worker, lead, tasks, attached, archived, messages, reportTo, thread, archive, sweep, done, setWorker, reopen, lines,
    refuse: (value: boolean) => { refuse = value; },
    refused: () => refused,
  };
}

describe("BOT-65 worker-board acceptance", () => {
  it("reports Unparented once after an ordinary send failure, then archives an idle Done worker without a PR once", async () => {
    const f = await setup();
    f.refuse(true);
    await f.sweep();
    expect(f.refused()).toBe(1);
    expect(f.messages).toEqual([]);
    f.refuse(false);
    await f.sweep();
    await f.sweep();
    expect(f.lines("Unparented:")).toHaveLength(1);
    f.done();
    await f.sweep();
    await f.sweep();
    expect(f.lines("Done:")).toEqual([expect.stringContaining("task marked done without a merged PR")]);
    expect(f.archived).toEqual([f.worker]);
  });

  it("reports two manual reopens once each and waits for idle without re-archiving", async () => {
    const f = await setup();
    await f.sweep();
    f.done();
    await f.sweep();
    expect(f.archived).toEqual([f.worker]);
    await f.reopen();
    f.setWorker({ status: "active" });
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(0);
    f.setWorker({ status: "idle" });
    f.refuse(true);
    await f.sweep();
    expect(f.refused()).toBe(1);
    f.refuse(false);
    await f.sweep();
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(1);
    f.setWorker({ status: "active" });
    await f.sweep();
    f.setWorker({ status: "idle" });
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(1);
    f.archive(f.worker); // The person manually archives the worker again.
    await f.reopen();
    await f.sweep();
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(2);
    expect(f.archived).toEqual([f.worker]);
    expect(f.host.threads.get(f.worker)?.archivedAt).toBeNull();
  });

  it.each(["pinned", "busy", "leads another open worker", "is a bot conversation"])("keeps a Done worker with protection: %s", async (protection) => {
    const f = await setup();
    if (protection === "pinned") f.setWorker({ pinnedAt: Date.now() });
    if (protection === "busy") f.setWorker({ status: "active" });
    if (protection === "leads another open worker") {
      const child = "thr_openchild1";
      f.host.threads.set(child, f.thread(child));
      f.tasks.push({ id: "task-2", projectId: "tracker", key: "TEST-2", title: "Open synthetic work", status: "in_progress", labelIds: [] });
      f.attached.set("task-2", child);
      f.reportTo(child, f.worker);
    }
    if (protection === "is a bot conversation") {
      const bot = await f.host.create();
      f.host.harness.inspection.sdk.stub("threads.spawn", async () => f.host.threads.get(f.worker)!);
      const created = await f.host.harness.behavior.callRpc("conversation_create", {
        botId: bot.id, request: request(PERSONAL_ID), makeMain: true,
      });
      expect(created).toMatchObject({ threadId: f.worker });
    }
    await f.sweep();
    f.done();
    await f.sweep();
    await f.sweep();
    expect(f.archived).toEqual([]);
    expect(f.host.threads.get(f.worker)?.archivedAt).toBeNull();
    expect(f.lines("Done:")).toHaveLength(1);
    if (protection === "busy") {
      f.setWorker({ status: "idle" });
      await f.sweep();
      await f.sweep();
      expect(f.archived).toEqual([f.worker]);
    }
  });

  it("archives a Done worker without a resolvable lead and reports its reopen when a lead becomes reachable", async () => {
    const f = await setup({ resolvableLead: false });
    await f.sweep();
    f.done();
    await f.sweep();
    expect(f.archived).toEqual([f.worker]);
    expect(f.messages).toEqual([]);
    await f.reopen();
    await f.sweep();
    expect(f.messages).toEqual([]);
    expect(f.archived).toEqual([f.worker]);
    f.host.threads.set(f.lead, f.thread(f.lead));
    await f.sweep();
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(1);
    expect(f.archived).toEqual([f.worker]);
  });
});

describe("BOT-65 regressions", () => {
  it("retries Unparented when the first message is refused on the sweep that archives the worker", async () => {
    const f = await setup({ resolvableLead: false });
    await f.sweep();
    f.host.threads.set(f.lead, f.thread(f.lead));
    f.done();
    f.refuse(true);
    await f.sweep();
    expect(f.refused()).toBe(1);
    expect(f.archived).toEqual([f.worker]);
    f.refuse(false);
    await f.sweep();
    expect(f.lines("Done:")).toHaveLength(1);
    expect(f.lines("Unparented:")).toHaveLength(1);
  });

  it("never re-archives a worker reopened while its close notification is pending", async () => {
    const f = await setup();
    await f.sweep();
    f.done();
    f.refuse(true);
    await f.sweep();
    expect(f.refused()).toBe(1);
    expect(f.archived).toEqual([f.worker]);
    await f.reopen();
    f.refuse(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 20)); // The next sweep is later than the unarchive event.
    await f.sweep();
    expect(f.lines("Reopened and idle:")).toHaveLength(1);
    expect(f.archived).toEqual([f.worker]);
    await f.sweep();
    expect(f.archived).toEqual([f.worker]);
    expect(f.host.threads.get(f.worker)?.archivedAt).toBeNull();
  });

  it("archives a worker whose task goes Done before its first scheduled sweep", async () => {
    const f = await setup();
    f.done();
    await f.sweep();
    await f.sweep();
    expect(f.archived).toEqual([f.worker]);
  });

  it("archives a Done worker in error because error is not running", async () => {
    const f = await setup();
    await f.sweep();
    f.setWorker({ status: "error" });
    f.done();
    await f.sweep();
    expect(f.archived).toEqual([f.worker]);
  });
});
