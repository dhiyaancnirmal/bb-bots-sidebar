// The Questions panel's backend: bot_decisions_list and bot_decisions_answer over PR #71's bot_decisions,
// through the real plugin on the SDK fake host. No live sends.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";
import { isTyped, USER_WORDS_MARKER } from "../lib/message-lanes";
import { recommendedOption } from "../lib/raises";

vi.mock("../lib/github-pr", async (original) => ({ ...await original<typeof import("../lib/github-pr")>(), readGithubPullRequest: vi.fn(async () => null) }));

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Part = { type: "text"; text: string; mentions: []; visibility?: "agent-only" };
type Sent = { threadId: string; mode: string; senderThreadId?: string; input: Part[] };
type Listed = { botId: string | null; decisions: { id: string; question: string; answeredAt: number | null }[] };

/** An Eng Lead and a Design Lead, each with one conversation, and a thread with no bot. */
async function setup() {
  const host = await backend(); hosts.push(host);
  const eng = await host.create("Eng Lead"), design = await host.create("Design Lead");
  for (const bot of [eng, design]) {
    host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project", status: "idle", createdAt: Date.now() - 60_000 }));
    host.store.bind(bot.id, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: bot.id });
  }
  host.threads.set("thr_plain", makeThreadResponse({ id: "thr_plain", projectId: "project", status: "idle" }));
  for (const method of ["tasks/listAllTasks", "tasks/listTaskThreads", "tasks/labelsByProject"]) host.pluginRpcHandlers.set(method, () => ({ tasks: [], taskThreads: [] }));
  host.harness.inspection.sdk.stub("threads.list", async ({ threadIds, archived = false }: { threadIds?: string[]; archived?: boolean }) =>
    [...host.threads.values()].filter((thread) => !!thread.archivedAt === archived && (!threadIds || threadIds.includes(thread.id))));
  const sent: Sent[] = [];
  let failSends = false;
  host.harness.inspection.sdk.stub("threads.send", async (args: Sent) => {
    if (failSends) throw new Error("HTTP 503: BB is restarting");
    sent.push(args);
    return { ok: true, delivery: "queued", queuedMessage: { id: `q${sent.length}`, waitingOn: null } };
  });
  const behavior = host.harness.behavior;
  const raise = async (threadId: string, input: Record<string, unknown>) => JSON.parse(await behavior.callAgentTool("bot_raise", input, { threadId, projectId: "project" }) as string) as { id: string };
  const list = (threadId: string) => behavior.callRpc("bot_decisions_list", { threadId }) as Promise<Listed>;
  const answer = (threadId: string, answers: Record<string, unknown>[]) => behavior.callRpc("bot_decisions_answer", { threadId, answers }) as Promise<{ sent: number; remaining: number }>;
  const decide = async () => [
    await raise(eng.id, { action: "decide", taskKey: "GRAIL-1", question: "Which checkout?", options: ["Stripe Checkout", "Our own form"], recommendation: "Stripe Checkout: ships this week" }),
    await raise(eng.id, { action: "decide", lane: "billing", question: "Annual discount?", options: ["10%", "20%"] }),
    await raise(eng.id, { action: "decide", lane: "design", question: "Dark mode first?", options: ["Yes", "No"] }),
  ];
  return { host, eng, design, sent, list, answer, decide, setFailSends: (value: boolean) => { failSends = value; } };
}

describe("Questions panel", () => {
  it("sends a partial batch as one message in his words, clears only what he answered, and his reply hook leaves the rest open", async () => {
    const { host, eng, sent, list, answer, decide } = await setup();
    const [checkout, discount, dark] = await decide();
    expect((await list(eng.id)).decisions.map((row) => row.question)).toEqual(["Which checkout?", "Annual discount?", "Dark mode first?"]);

    expect(await answer(eng.id, [
      { decisionId: checkout!.id, selectedOption: "Stripe Checkout", customText: "Keep fees visible." },
      { decisionId: discount!.id, customText: "15%, not either" },
    ])).toEqual({ sent: 2, remaining: 1 });

    expect(sent).toHaveLength(1);
    const [message] = sent;
    // No sender: BB draws his bubble. The user-words marker keeps it in his lane (BOT-49).
    expect(message!.senderThreadId).toBeUndefined();
    expect(message!.threadId).toBe(eng.id);
    const visible = message!.input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("\n");
    expect(visible).toBe("Answers to your open questions:\n\n1. **GRAIL-1 · Which checkout?**\n   Stripe Checkout. Keep fees visible.\n\n2. **billing lane · Annual discount?**\n   15%, not either");
    const agentOnly = message!.input.filter((part) => part.visibility === "agent-only").map((part) => part.text);
    expect(agentOnly[0]!.startsWith(USER_WORDS_MARKER)).toBe(true);
    expect(agentOnly[1]).toContain(dark!.id);
    expect(isTyped({ initiator: "user", senderThreadId: null, originPluginId: host.bb.pluginId, content: message!.input }, host.bb.pluginId)).toBe(true);

    // BB dispatches that message: with one card left, a generic reply would clear it. This one must not.
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: makeQueueEntry({ id: "q1", threadId: eng.id, initiator: "user", senderThreadId: null, originPluginId: host.bb.pluginId, content: message!.input }) });
    expect((await list(eng.id)).decisions).toEqual([expect.objectContaining({ id: dark!.id, answeredAt: null })]);

    expect(await answer(eng.id, [{ decisionId: dark!.id, selectedOption: "No" }])).toEqual({ sent: 1, remaining: 0 });
    expect(sent[1]!.input[0]!.text).toBe("Answer to your open question:\n\n**design lane · Dark mode first?**\nNo");
    expect((await list(eng.id)).decisions).toEqual([]);
  });

  it("answers only from the bot's own conversation, and only its still-open decisions", async () => {
    const { eng, design, sent, list, answer, decide } = await setup();
    const [checkout] = await decide();
    expect(await list("thr_plain")).toEqual({ botId: null, decisions: [] });
    expect(await list(design.id)).toEqual({ botId: design.id, decisions: [] });
    await expect(answer("thr_plain", [{ decisionId: checkout!.id, selectedOption: "Our own form" }])).rejects.toThrow(/own conversation/);
    await expect(answer(design.id, [{ decisionId: checkout!.id, selectedOption: "Our own form" }])).rejects.toThrow(/answered or cleared meanwhile/);
    await expect(answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "PayPal" }])).rejects.toThrow(/not one of the options/);
    await expect(answer(eng.id, [{ decisionId: checkout!.id, customText: "  " }])).rejects.toThrow(/Pick an option or write/);
    expect(sent).toEqual([]);
    await answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Our own form" }]);
    await expect(answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Our own form" }])).rejects.toThrow(/answered or cleared meanwhile/);
    expect(sent).toHaveLength(1);
  });

  it("keeps every decision open when BB refuses the send", async () => {
    const { eng, list, answer, decide, setFailSends } = await setup();
    const [checkout] = await decide();
    setFailSends(true);
    await expect(answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Stripe Checkout" }])).rejects.toThrow(/503/);
    expect((await list(eng.id)).decisions).toHaveLength(3);
    setFailSends(false);
    expect(await answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Stripe Checkout" }])).toEqual({ sent: 1, remaining: 2 });
  });

  it("never sends an accepted answer twice when clearing it fails after BB took the message", async () => {
    const { host, eng, sent, list, answer, decide } = await setup();
    const [checkout] = await decide();
    const db = host.bb.storage.database();
    const prepare = db.prepare.bind(db);
    let failClear = true;
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (failClear && sql.startsWith("UPDATE bot_decisions SET cleared_at = ?, answered_at = COALESCE")) throw new Error("SQLITE_BUSY");
      return prepare(sql);
    }) as typeof db.prepare);
    expect(await answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Stripe Checkout" }])).toEqual({ sent: 1, remaining: 2 });
    expect((await list(eng.id)).decisions.map((row) => row.id)).not.toContain(checkout!.id);
    await expect(answer(eng.id, [{ decisionId: checkout!.id, selectedOption: "Stripe Checkout" }])).rejects.toThrow(/answered or cleared meanwhile/);
    expect(sent).toHaveLength(1);
    expect(prepare("SELECT cleared_at FROM bot_decisions WHERE id = ?").get(checkout!.id)).toEqual({ cleared_at: null });
    // The database recovers: the pending clear lands on the next read.
    failClear = false;
    await list(eng.id);
    spy.mockRestore();
    expect(db.prepare("SELECT cleared_at IS NOT NULL AS cleared FROM bot_decisions WHERE id = ?").get(checkout!.id)).toEqual({ cleared: 1 });
  });

  it("tags the option a free-text recommendation names", () => {
    expect(recommendedOption(["Stripe Checkout", "Our own form"], "Stripe Checkout: ships this week")).toBe(0);
    expect(recommendedOption(["A", "B"], "Option 2, because it is cheaper")).toBe(1);
    expect(recommendedOption(["Yes", "No"], "I'd go with no for now")).toBe(1);
    expect(recommendedOption(["Yes", "No"], null)).toBe(-1);
  });
});
