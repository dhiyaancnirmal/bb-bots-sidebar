// A worker under a bot never opens a question dialog to Dhiyaan: the server answers it for the worker
// (go to your parent) and forwards the question to the parent. Top-level threads, the bot's own
// conversation, workers he talks to himself and bots set to allow it keep their dialogs.
import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import { avatar, backend, PERSONAL_ID, project, request } from "./backend-fixture";
import { FREE_TEXT_LIMIT, forwardedQuestion, parseDirectAskBots, userTypedAfterBrief, workerAnswer, workerResolution } from "../lib/worker-questions";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Question = { id: string; prompt: string; shortLabel?: string; multiSelect: boolean; allowFreeText: boolean; required: boolean; options?: { label: string; value: string; description?: string }[] };
const DB_QUESTION: Question = {
  id: "q1", prompt: "Which database should the cache use?", shortLabel: "Cache database", multiSelect: false, allowFreeText: true, required: true,
  options: [{ label: "SQLite", value: "q1:0", description: "Simpler" }, { label: "Postgres", value: "q1:1" }],
};

// The form BB's ask-user-question plugin opens for a Codex worker's AskUserQuestion call (BB 0.51.0).
const FORM_QUESTIONS = [{
  id: "q0", prompt: "Which database should the cache use?", shortLabel: "Database", multiSelect: false, allowFreeText: true,
  options: [{ value: "q0o0", label: "SQLite (Recommended)", description: "Simpler, one file." }, { value: "q0o1", label: "Postgres", description: "Matches production." }],
}];
function form(threadId: string, id = `pint_${threadId}`, pluginId = "ask-user-question", data: unknown = { questions: FORM_QUESTIONS }) {
  return {
    id, threadId, status: "pending" as const, statusReason: null, createdAt: 1, expiresAt: 2, resolvedAt: null, turnId: null,
    origin: { kind: "plugin" as const, pluginId, rendererId: pluginId },
    payload: { kind: "plugin" as const, title: "Database", data, presentation: { label: { pending: "Asking a question", completed: "Asked" }, icon: { glyph: "MessageQuestion" } } },
    resolution: null,
  };
}

function pending(threadId: string, questions: Question[] = [DB_QUESTION], id = `pint_${threadId}`) {
  return {
    id, threadId, status: "pending" as const, statusReason: null, createdAt: 1, expiresAt: null, resolvedAt: null, turnId: "turn-1",
    providerId: "codex", providerThreadId: "p", providerRequestId: "r",
    origin: { kind: "provider" as const, providerId: "codex", providerThreadId: "p", providerRequestId: "r" },
    payload: { kind: "user_question" as const, questions }, resolution: null,
  };
}

async function setup() {
  const host = await backend([project()]);
  hosts.push(host);
  host.store.setState("segments_since", 1);
  const bot = await host.harness.behavior.callRpc("bot_create", { name: "Pebble", role: "Orchestrator", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: ["project"], soul: "You are Pebble." }) as BotMetadata;
  const { threadId: conversation } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  const sends: { threadId: string; senderThreadId?: string; mode?: string; text: string }[] = [];
  const resolved: { threadId: string; interactionId: string; resolution: unknown }[] = [];
  let failSendTo: string | null = null;
  let failResolve = false;
  const responded: { threadId: string; interactionId: string; value: unknown }[] = [];
  const cancelled: string[] = [];
  let status: string = "pending";
  const stopped: string[] = [];
  host.harness.inspection.sdk.stub("threads.send", async (args: { threadId: string; senderThreadId?: string; mode?: string; input: { text: string }[] }) => {
    if (args.threadId === failSendTo) throw new Error("HTTP 409: Thread is archived");
    sends.push({ threadId: args.threadId, senderThreadId: args.senderThreadId, mode: args.mode, text: args.input.map((part) => part.text).join("\n") });
    return { ok: true, delivery: "queued" } as never;
  });
  host.harness.inspection.sdk.stub("threads.interactions.resolve", async (args: { threadId: string; interactionId: string; resolution: unknown }) => {
    if (failResolve) throw new Error("HTTP 409: Interaction is not pending");
    resolved.push(args);
    return {} as never;
  });
  host.harness.inspection.sdk.stub("threads.interactions.respond", async (args: { threadId: string; interactionId: string; value: unknown }) => {
    if (failResolve) throw new Error("HTTP 409: Interaction is not pending");
    responded.push(args);
    return {} as never;
  });
  host.harness.inspection.sdk.stub("threads.interactions.cancel", async ({ interactionId }: { interactionId: string }) => { cancelled.push(interactionId); return {} as never; });
  host.harness.inspection.sdk.stub("threads.interactions.get", async () => ({ status }) as never);
  host.harness.inspection.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => { stopped.push(threadId); return {} as never; });
  const add = async (thread: ReturnType<typeof makeThreadResponse>) => {
    host.threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });
    return thread;
  };
  const ask = async (thread: ReturnType<typeof makeThreadResponse>, questions?: Question[], id?: string) => {
    const { errors } = await host.harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction: pending(thread.id, questions, id) } as never);
    if (errors.length) throw errors[0];
  };
  const askForm = async (thread: ReturnType<typeof makeThreadResponse>, interaction = form(thread.id)) => {
    const { errors } = await host.harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction } as never);
    if (errors.length) throw errors[0];
  };
  return { host, bot, conversation, add, ask, askForm, sends, resolved, responded, cancelled, failSendTo: (id: string | null) => { failSendTo = id; }, failResolve: (value: boolean) => { failResolve = value; }, setStatus: (value: string) => { status = value; }, stopped };
}

const worker = (conversation: string, id = "thr_worker") => makeThreadResponse({ id, projectId: "project", parentThreadId: conversation, title: "Fix the cache", createdAt: Date.now() + 1 });
type Turn = { source: "spawn" | "tell"; initiator: "user" | "agent" | "system"; senderThreadId: string | null; originPluginId?: string; text: string };
const turnEvents = (turns: Turn[]) => turns.map((turn, index) => ({ type: "client/turn/requested", seq: index + 1, data: { ...turn, input: [{ type: "text", text: turn.text }] } }));

describe("a worker under a bot", () => {
  it("is answered for it: told to send its recommendation to its parent, and the parent gets the question", async () => {
    const { conversation, add, ask, sends, resolved } = await setup();
    const thread = await add(worker(conversation));
    await ask(thread);
    expect(sends).toEqual([{ threadId: conversation, senderThreadId: "thr_worker", mode: "queue-if-active", text: expect.stringContaining("Which database should the cache use?") }]);
    expect(sends[0]!.text).toContain("- SQLite: Simpler");
    expect(sends[0]!.text).toContain("bb thread tell 'thr_worker'");
    expect(resolved).toEqual([{ threadId: "thr_worker", interactionId: "pint_thr_worker", resolution: { kind: "user_answer", answers: { q1: { selected: [], freeText: workerAnswer(conversation, true) } } } }]);
    expect(workerAnswer(conversation, true)).toContain(`bb thread tell '${conversation}' --mode queue`);
  });

  it("applies to every level below the bot, forwarding to the direct parent", async () => {
    const { conversation, add, ask, sends, resolved } = await setup();
    const lead = await add(worker(conversation, "thr_lead"));
    const helper = await add(makeThreadResponse({ id: "thr_helper", projectId: "project", parentThreadId: lead.id, createdAt: Date.now() + 1 }));
    await ask(helper);
    expect(sends.map((send) => send.threadId)).toEqual(["thr_lead"]);
    expect(resolved).toHaveLength(1);
  });

  it("answers every question, even optional ones, and only once per interaction", async () => {
    const { conversation, add, ask, resolved } = await setup();
    const thread = await add(worker(conversation));
    const second = { ...DB_QUESTION, id: "q2", required: false, options: undefined };
    await ask(thread, [DB_QUESTION, second]);
    await ask(thread, [DB_QUESTION, second]);
    expect(resolved).toHaveLength(1);
    expect(Object.keys((resolved[0]!.resolution as { answers: object }).answers)).toEqual(["q1", "q2"]);
  });

  it("still answers when the forward fails, and tells the worker to send the question itself", async () => {
    const { conversation, add, ask, sends, resolved, failSendTo } = await setup();
    failSendTo(conversation);
    const thread = await add(worker(conversation));
    await ask(thread);
    expect(sends).toEqual([]);
    const text = (resolved[0]!.resolution as { answers: { q1: { freeText: string } } }).answers.q1.freeText;
    expect(text).toBe(workerAnswer(conversation, false));
    expect(text).toContain("failed");
  });

  it("withdraws a question that only takes a listed option by stopping the turn, then messages the worker", async () => {
    const { conversation, add, ask, sends, resolved, stopped } = await setup();
    const thread = await add(worker(conversation));
    await ask(thread, [{ ...DB_QUESTION, allowFreeText: false }]);
    // BB refuses free text there, and picking an option would decide for the worker.
    expect(resolved).toEqual([]);
    expect(stopped).toEqual(["thr_worker"]);
    expect(sends.map((send) => [send.threadId, send.senderThreadId, send.mode])).toEqual([[conversation, "thr_worker", "queue-if-active"], ["thr_worker", conversation, "queue-if-active"]]);
    expect(sends[1]!.text).toBe(workerAnswer(conversation, true));
  });

  it("stops the turn when BB refuses the answer and the question is still waiting", async () => {
    const { conversation, add, ask, sends, failResolve, stopped } = await setup();
    failResolve(true);
    const thread = await add(worker(conversation));
    await ask(thread);
    expect(stopped).toEqual(["thr_worker"]);
    expect(sends.map((send) => send.threadId)).toEqual([conversation, "thr_worker"]);
  });

  it("does nothing more when someone answered first", async () => {
    const { conversation, add, ask, sends, failResolve, setStatus, stopped } = await setup();
    failResolve(true);
    setStatus("resolved");
    const thread = await add(worker(conversation));
    await ask(thread);
    await ask(thread, [{ ...DB_QUESTION, allowFreeText: false }], "pint_2");
    expect(stopped).toEqual([]);
    expect(sends.map((send) => send.threadId)).toEqual([conversation, conversation]);
  });

  it("keeps its dialog once Dhiyaan has typed into it after the brief", async () => {
    const { host, conversation, add, ask, sends, resolved } = await setup();
    const thread = await add(worker(conversation));
    host.turnEvents.set(thread.id, turnEvents([
      { source: "spawn", initiator: "user", senderThreadId: null, text: "brief" },
      { source: "tell", initiator: "agent", senderThreadId: conversation, text: "from the bot" },
    ]));
    await ask(thread, undefined, "pint_1");
    expect(resolved).toHaveLength(1);
    host.turnEvents.get(thread.id)!.push(...turnEvents([{ source: "tell", initiator: "user", senderThreadId: null, text: "hi, it's me" }]).map((event) => ({ ...event, seq: 3 })));
    sends.length = 0;
    await ask(thread, undefined, "pint_2");
    expect(sends).toEqual([]);
    expect(resolved).toHaveLength(1);
  });

  it("keeps its dialog when Dhiyaan has a message waiting in its queue", async () => {
    const { host, conversation, add, ask, resolved, stopped } = await setup();
    const thread = await add(worker(conversation));
    host.queuedMessages.set(thread.id, [
      { id: "q-agent", initiator: "agent", senderThreadId: conversation, originPluginId: null, content: [{ type: "text", text: "from the bot" }] },
    ]);
    await ask(thread, [{ ...DB_QUESTION, allowFreeText: false }], "pint_1");
    expect(stopped).toEqual(["thr_worker"]);
    host.queuedMessages.get(thread.id)!.push({ id: "q-his", initiator: "user", senderThreadId: null, originPluginId: null, content: [{ type: "text", text: "actually, use SQLite" }] });
    await ask(thread, [{ ...DB_QUESTION, allowFreeText: false }], "pint_2");
    expect(stopped).toEqual(["thr_worker"]);
    expect(resolved).toEqual([]);
  });

  it("keeps its dialog when the bot is set to let its workers ask directly", async () => {
    const { host, bot, conversation, add, ask, resolved } = await setup();
    await host.harness.behavior.setSettings({ workerQuestionsDirect: JSON.stringify([bot.id]) });
    const thread = await add(worker(conversation));
    await ask(thread, undefined, "pint_1");
    expect(resolved).toEqual([]);
    // A bad value keeps the last valid one.
    await host.harness.behavior.setSettings({ workerQuestionsDirect: "nope" });
    await ask(thread, undefined, "pint_2");
    expect(resolved).toEqual([]);
    await host.harness.behavior.setSettings({ workerQuestionsDirect: "[]" });
    await ask(thread, undefined, "pint_3");
    expect(resolved).toHaveLength(1);
  });

  it("answers a Codex worker's AskUserQuestion form the same way, without picking an option", async () => {
    const { conversation, add, askForm, sends, resolved, responded, stopped } = await setup();
    const thread = await add(worker(conversation));
    await askForm(thread);
    expect(sends).toEqual([{ threadId: conversation, senderThreadId: "thr_worker", mode: "queue-if-active", text: expect.stringContaining("Which database should the cache use?") }]);
    expect(sends[0]!.text).toContain("- SQLite (Recommended): Simpler, one file.");
    expect(responded).toEqual([{ threadId: "thr_worker", interactionId: "pint_thr_worker", value: { answers: { q0: { selected: [], freeText: workerAnswer(conversation, true) } } } }]);
    expect(resolved).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it("cancels the form instead of stopping the turn when BB refuses the answer, then messages the worker", async () => {
    const { conversation, add, askForm, sends, failResolve, cancelled, stopped } = await setup();
    failResolve(true);
    const thread = await add(worker(conversation));
    await askForm(thread);
    expect(cancelled).toEqual(["pint_thr_worker"]);
    expect(stopped).toEqual([]);
    expect(sends.map((send) => [send.threadId, send.senderThreadId])).toEqual([[conversation, "thr_worker"], ["thr_worker", conversation]]);
    expect(sends[1]!.text).toBe(workerAnswer(conversation, true));
  });

  it("leaves other plugins' forms, and an ask-user-question form it cannot read, with the user", async () => {
    const { conversation, add, askForm, sends, responded, cancelled } = await setup();
    const thread = await add(worker(conversation));
    await askForm(thread, form(thread.id, "pint_other", "some-plugin"));
    await askForm(thread, form(thread.id, "pint_changed", "ask-user-question", { questions: [{ id: "q0", text: "renamed field" }] }));
    expect(sends).toEqual([]);
    expect(responded).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  it("leaves approvals alone", async () => {
    const { conversation, add, host, resolved } = await setup();
    const thread = await add(worker(conversation));
    const approval = { ...pending(thread.id), payload: { kind: "approval", subject: { kind: "plan", itemId: "i", plan: "p", planFilePath: null }, reason: null, availableDecisions: ["allow_once", "deny"] } };
    await host.harness.behavior.emitThreadEvent("interaction.pending", { thread, interaction: approval } as never);
    expect(resolved).toEqual([]);
  });
});

describe("threads that keep their dialogs", () => {
  it("a top-level thread, the bot's own conversation, and a child of a thread no bot owns", async () => {
    const { conversation, add, ask, askForm, host, sends, resolved, responded } = await setup();
    const loose = await add(makeThreadResponse({ id: "thr_loose", projectId: PERSONAL_ID, createdAt: Date.now() + 1 }));
    const child = await add(makeThreadResponse({ id: "thr_child", projectId: PERSONAL_ID, parentThreadId: loose.id, createdAt: Date.now() + 1 }));
    for (const thread of [loose, child, host.threads.get(conversation)!]) {
      await ask(thread);
      await askForm(thread);
    }
    expect(sends).toEqual([]);
    expect(resolved).toEqual([]);
    expect(responded).toEqual([]);
  });
});

describe("worker question helpers", () => {
  it("counts only a tell he sent himself, never the spawn brief or an agent's tell", () => {
    const base: Turn = { source: "spawn", initiator: "user", senderThreadId: null, text: "brief" };
    expect(userTypedAfterBrief(turnEvents([base]), "bots-sidebar")).toBe(false);
    expect(userTypedAfterBrief(turnEvents([base, { ...base, source: "tell", initiator: "agent", senderThreadId: "thr_bot" }]), "bots-sidebar")).toBe(false);
    expect(userTypedAfterBrief(turnEvents([base, { ...base, source: "tell", originPluginId: "bots-sidebar" }]), "bots-sidebar")).toBe(false);
    expect(userTypedAfterBrief(turnEvents([base, { ...base, source: "tell", initiator: "system" }]), "bots-sidebar")).toBe(false);
    expect(userTypedAfterBrief(turnEvents([base, { ...base, source: "tell" }]), "bots-sidebar")).toBe(true);
  });

  it("keeps the answer within BB's free-text limit", () => {
    const resolution = workerResolution([{ id: "a" }], "x".repeat(FREE_TEXT_LIMIT + 50)) as unknown as { answers: { a: { freeText: string } } };
    expect(resolution.answers.a.freeText).toHaveLength(FREE_TEXT_LIMIT);
    expect(workerAnswer("thr_parent", true).length).toBeLessThan(FREE_TEXT_LIMIT);
  });

  it("names the worker and every question in the forward", () => {
    const text = forwardedQuestion({ id: "thr_w", title: "Fix it" }, [DB_QUESTION, { ...DB_QUESTION, id: "q2", prompt: "Ship today?", options: undefined }]);
    expect(text).toMatch(/^Your worker thr_w \(Fix it\)/);
    expect(text).toContain("Question 1: Cache database");
    expect(text).toContain("Question 2: Cache database\nShip today?");
  });

  it("reads the setting as a JSON array of bot IDs", () => {
    expect([...parseDirectAskBots("[\"bot_abc1\"]")]).toEqual(["bot_abc1"]);
    expect([...parseDirectAskBots("")]).toEqual([]);
    expect(() => parseDirectAskBots("{}")).toThrow(/JSON array/);
    expect(() => parseDirectAskBots("[\"Kyber\"]")).toThrow(/JSON array/);
  });
});
