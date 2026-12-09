// BOT-109: a check-back never outlives its conversation. Archiving or deleting the thread cancels its
// pending check-backs and deletes their BB automations; the start-up/periodic sweep heals ones left behind
// while the plugin missed the event; and a check-back that still fires on a closed thread is refused.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, project, request } from "./backend-fixture";
import { installAutomations } from "./fake-automations";

type Host = Awaited<ReturnType<typeof backend>>;
type CheckBack = { id: string; botId: string; status: string; note: string };

const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function setup() {
  const host = await backend([project()]);
  hosts.push(host);
  host.store.setState("segments_since", 1);
  const automations = installAutomations(host);
  // Through the current host, so a reload in a test is followed.
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const conversation = async (botId: string) => (await rpc("conversation_create", { botId, request: request() }) as { threadId: string }).threadId;
  const flint = await host.create("Flint");
  const matcha = await host.create("Matcha");
  const flintThread = await conversation(flint.id);
  const matchaThread = await conversation(matcha.id);

  const schedule = async (threadId: string, note: string) => {
    const { id } = JSON.parse(String(await host.harness.behavior.callAgentTool("check_back", { when: "in 2h", note }, { threadId, projectId: "project" }))) as { id: string };
    const automationId = [...automations.automations.values()].find((a) => a.execution.prompt.includes(note))!.id;
    return { id, automationId };
  };
  const checkBacks = async (threadId: string) =>
    (await rpc("check_backs_list", { threadId }) as { checkBacks: CheckBack[] }).checkBacks;
  const statusOf = async (threadId: string, id: string) => (await checkBacks(threadId)).find((row) => row.id === id)?.status;
  const close = (threadId: string, field: "archivedAt" | "deletedAt") => {
    const closed = makeThreadResponse({ ...host.threads.get(threadId)!, [field]: Date.now() });
    host.threads.set(threadId, closed);
    return closed;
  };
  const queueRow = (id: string, threadId: string, automationId: string) => makeQueueEntry({
    id, threadId, origin: "plugin", originPluginId: "automations", initiator: "user", senderThreadId: null,
    content: [{ type: "text", text: `[bb automation due:${automationId}]\n\nCheck back`, mentions: [] }],
    state: "waiting", waitingOn: { kind: "core", reason: "thread-busy" } as never, failureReason: null,
  });
  return { host, automations, rpc, flint, matcha, flintThread, matchaThread, schedule, checkBacks, statusOf, close, queueRow };
}

describe("BOT-109: check-backs on archived or deleted conversations", () => {
  it("archiving a conversation cancels every pending check-back on it, across bots, and leaves other conversations alone", async () => {
    const { host, automations, rpc, matcha, flintThread, matchaThread, schedule, checkBacks, close, queueRow } = await setup();
    const flintOwn = await schedule(flintThread, "Flint: check the deploy");
    // The conversation moves to Matcha, who schedules one too: the thread now holds both bots' check-backs.
    await rpc("conversation_set_bot", { threadId: flintThread, botId: matcha.id });
    const matchaOnFlint = await schedule(flintThread, "Matcha: check CI");
    const elsewhere = await schedule(matchaThread, "Matcha: own conversation");
    // One of them already sits in the thread's queue (BB queued it behind a busy turn).
    host.queuedMessages.set(flintThread, [queueRow("q_flint", flintThread, flintOwn.automationId)]);
    const signals = host.harness.inspection.realtimeSignals.length;

    const { errors } = await host.harness.behavior.emitThreadEvent("thread.archived", { thread: close(flintThread, "archivedAt") });
    expect(errors).toEqual([]);

    await vi.waitFor(async () => expect((await checkBacks(flintThread)).map((row) => row.status)).toEqual(["cancelled", "cancelled"]));
    expect(new Set((await checkBacks(flintThread)).map((row) => row.botId)).size).toBe(2);
    expect(automations.automations.has(flintOwn.automationId)).toBe(false);
    expect(automations.automations.has(matchaOnFlint.automationId)).toBe(false);
    expect(host.queuedMessages.get(flintThread)).toEqual([]);
    expect(host.harness.inspection.realtimeSignals.length).toBeGreaterThan(signals);
    // Matcha's own conversation is untouched.
    expect((await checkBacks(matchaThread)).map((row) => row.status)).toEqual(["pending"]);
    expect(automations.automations.has(elsewhere.automationId)).toBe(true);
  });

  it("deleting a conversation cancels its pending check-backs; one BB could not delete stays pending until the sweep deletes it", async () => {
    const { host, automations, flintThread, schedule, statusOf, close } = await setup();
    const first = await schedule(flintThread, "First");
    const second = await schedule(flintThread, "Second");
    const warn = vi.spyOn(host.bb.log, "warn");
    const deleteAutomation = host.pluginRpcHandlers.get("automations/automations_delete")!;
    host.pluginRpcHandlers.set("automations/automations_delete", (input) => {
      if ((input as { automationId: string }).automationId === first.automationId) throw new Error("HTTP 503: automations restarting");
      return deleteAutomation(input);
    });

    await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: close(flintThread, "deletedAt") });

    await vi.waitFor(async () => expect(await statusOf(flintThread, second.id)).toBe("cancelled"));
    expect(automations.automations.has(second.automationId)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/503/));
    // Still armed in BB, so it is not marked cancelled yet: the next sweep finishes the job.
    expect(await statusOf(flintThread, first.id)).toBe("pending");
    host.pluginRpcHandlers.set("automations/automations_delete", deleteAutomation);
    await host.harness.behavior.runSchedule("routines-sweep");
    expect(await statusOf(flintThread, first.id)).toBe("cancelled");
    expect(automations.automations.has(first.automationId)).toBe(false);
  });

  it("the sweep cancels check-backs left pending on archived or deleted conversations, never on live ones or on a failed lookup", async () => {
    const { host, automations, rpc, flintThread, matchaThread, schedule, statusOf, close } = await setup();
    const third = (await rpc("conversation_create", { botId: (await host.create("Sable")).id, request: request() }) as { threadId: string }).threadId;
    const fourth = (await rpc("conversation_create", { botId: (await host.create("Onyx")).id, request: request() }) as { threadId: string }).threadId;
    const onArchived = await schedule(flintThread, "On archived");
    const onDeleted = await schedule(matchaThread, "On soft-deleted");
    const onGone = await schedule(third, "On purged");
    const onFlaky = await schedule(fourth, "On flaky lookup");
    const live = await (async () => {
      const botId = (await host.create("Live")).id;
      const threadId = (await rpc("conversation_create", { botId, request: request() }) as { threadId: string }).threadId;
      return { threadId, ...(await schedule(threadId, "On live")) };
    })();
    // Archived and deleted while the plugin was not listening: no event arrives.
    close(flintThread, "archivedAt");
    close(matchaThread, "deletedAt");
    host.threads.delete(third);
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === fourth) throw new Error("HTTP 503: server busy");
      const found = host.threads.get(threadId);
      if (!found) throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
      return found;
    });

    await host.harness.behavior.runSchedule("routines-sweep");

    expect(await statusOf(flintThread, onArchived.id)).toBe("cancelled");
    expect(await statusOf(matchaThread, onDeleted.id)).toBe("cancelled");
    expect(await statusOf(third, onGone.id)).toBe("cancelled");
    for (const gone of [onArchived, onDeleted, onGone]) expect(automations.automations.has(gone.automationId)).toBe(false);
    expect(await statusOf(fourth, onFlaky.id)).toBe("pending");
    expect(automations.automations.has(onFlaky.automationId)).toBe(true);
    expect(await statusOf(live.threadId, live.id)).toBe("pending");
    expect(automations.automations.has(live.automationId)).toBe(true);
  });

  it("a plugin start heals a check-back left pending on a conversation archived before the fix", async () => {
    const { host, automations, flintThread, schedule, statusOf, close } = await setup();
    const zombie = await schedule(flintThread, "Dec 7 follow-up");
    close(flintThread, "archivedAt");

    await host.reload();

    await vi.waitFor(async () => expect(await statusOf(flintThread, zombie.id)).toBe("cancelled"));
    expect(automations.automations.has(zombie.automationId)).toBe(false);
  });

  it("a check-back that fires on an archived conversation is refused, cancelled and its automation deleted", async () => {
    const { automations, flintThread, schedule, statusOf, close } = await setup();
    const raced = await schedule(flintThread, "Raced the archive");
    close(flintThread, "archivedAt");

    const { decision } = await automations.fire(raced.automationId);

    expect(decision).toEqual({ action: "reject", message: "This conversation is archived; its check-back was cancelled." });
    expect(await statusOf(flintThread, raced.id)).toBe("cancelled");
    await vi.waitFor(() => expect(automations.automations.has(raced.automationId)).toBe(false));
  });

  it("a queued check-back drained on a deleted conversation is cancelled and its queued row removed", async () => {
    const { host, automations, flintThread, schedule, statusOf, close, queueRow } = await setup();
    const queued = await schedule(flintThread, "Queued before delete");
    const row = { ...queueRow("q_deleted", flintThread, queued.automationId), state: "claimed" as const };
    host.queuedMessages.set(flintThread, [row]);
    const thread = close(flintThread, "deletedAt");
    const text = `[bb automation due:${queued.automationId}]\n\nCheck back`;

    const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({
        thread, project: { id: "project" }, attempt: "start-turn", origin: "plugin", originPluginId: "automations", initiator: "user",
        input: { text, blocks: [{ type: "text", text, mentions: [] }] }, queuedMessages: [row],
      }),
    );

    expect(decision).toEqual({ action: "reject", message: "This conversation is deleted; its check-back was cancelled." });
    expect(await statusOf(flintThread, queued.id)).toBe("cancelled");
    expect(host.queuedMessages.get(flintThread)).toEqual([]);
    await vi.waitFor(() => expect(automations.automations.has(queued.automationId)).toBe(false));
  });
});
