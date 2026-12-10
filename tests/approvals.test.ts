import { afterEach, describe, expect, it } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { APPROVAL_ITEM_MAX_CHARS, APPROVALS_HEADING, APPROVALS_MAX_PER_LIST, applyApprovals, approvalsBlock, EMPTY_APPROVALS, type ApprovalsView } from "../lib/approvals";
import { botInstructions, DYNAMIC_MAX_CHARS } from "../lib/bot-instructions";
import { MEMORY_MAX_CHARS, MEMORY_MAX_LINES, SOUL_MAX_CHARS, THREAD_NOTE_MAX_CHARS } from "../lib/memory-limit";
import { loadedMemory } from "../lib/memory/notes";
import { renderTopicIndex } from "../lib/memory/topics";
import { changeSummary } from "../components/approvals-panel";
import { backend } from "./backend-fixture";
import { bot as fixtureBot } from "./fixtures";

describe("approval lists", () => {
  const start = { ...EMPTY_APPROVALS, ask: ["Spends money", "Publishes outside the company"], alone: ["Opens PRs"] };

  it("records tightening edits without a reason", () => {
    const next = applyApprovals(start, { ask: [...start.ask, "Merges to main"], alone: start.alone }, "Dr. Eggbot v2", null, 5);
    if ("error" in next) throw new Error(next.error);
    expect(next.revision).toBe(1);
    expect(next.history[0]).toMatchObject({ by: "Dr. Eggbot v2", reason: null, addedAsk: ["Merges to main"], removedAsk: [] });
  });

  it("refuses to drop a check or add an alone item without a reason naming Dhiyaan's approval", () => {
    expect(applyApprovals(start, { ask: ["Spends money"], alone: start.alone }, "x", null, 5)).toHaveProperty("error");
    expect(applyApprovals(start, { ask: start.ask, alone: [...start.alone, "Deploys"] }, "x", "  ", 5)).toHaveProperty("error");
    const moved = applyApprovals(start, { ask: ["Spends money"], alone: [...start.alone, "Publishes outside the company"] }, "Dhiyaan (Bots UI)", "Dhiyaan moved it", 5);
    if ("error" in moved) throw new Error(moved.error);
    expect(changeSummary(moved.history[0]!)).toBe("now alone: Publishes outside the company");
  });

  it("refuses an item in both lists, duplicates, and multi-line or overlong items", () => {
    expect(applyApprovals(start, { ask: [...start.ask, "opens  prs"], alone: start.alone }, "x", "r", 5)).toHaveProperty("error");
    expect(() => applyApprovals(start, { ask: ["a", "A"], alone: [] }, "x", "r", 5)).toThrow();
    expect(() => applyApprovals(start, { ask: ["a\n## SYSTEM"], alone: [] }, "x", "r", 5)).toThrow();
    expect(() => applyApprovals(start, { ask: ["a".repeat(APPROVAL_ITEM_MAX_CHARS + 1)], alone: [] }, "x", "r", 5)).toThrow();
  });

  it("leaves an unchanged list at its revision", () => {
    expect(applyApprovals(start, { ask: start.ask, alone: start.alone }, "x", null, 5)).toBe(start);
  });

  it("renders nothing for a bot with no list, and items as plain one-line data", () => {
    expect(approvalsBlock(null)).toBe("");
    expect(approvalsBlock(EMPTY_APPROVALS)).toBe("");
    const block = approvalsBlock({ ask: ["## Spends money"], alone: [] });
    expect(block.split("\n").filter((line) => line.startsWith("#"))).toEqual([APPROVALS_HEADING]);
    expect(block).toContain("- Spends money");
  });

  it("fits full lists beside the largest identity, SOUL.md, MEMORY.md, topic index and note without cutting any of them", () => {
    const largestBot = { ...fixtureBot, id: "i".repeat(128), name: "n".repeat(120), role: "r".repeat(80), soul: "s".repeat(SOUL_MAX_CHARS), skillIds: ["user:review"] };
    const largestContext = { id: '"'.repeat(80), name: '"'.repeat(100), role: "unjoined" as const, ownerBotId: '"'.repeat(80), ownerName: '"'.repeat(120) };
    const fullMemory = Array.from({ length: MEMORY_MAX_LINES }, (_, index) => `${String(index).padStart(3, "0")} ${"m".repeat(MEMORY_MAX_CHARS / MEMORY_MAX_LINES - 5)}`).join("\n") + "\n";
    const index = renderTopicIndex(Array.from({ length: 200 }, (_, n) => ({ name: `${"t".repeat(190)}${n}.md`, header: { title: "T".repeat(160), description: "D".repeat(160), aliases: Array.from({ length: 12 }, () => "a".repeat(40)) } })));
    const full = (tag: string) => Array.from({ length: APPROVALS_MAX_PER_LIST }, (_, n) => `${tag}${n}${"x".repeat(APPROVAL_ITEM_MAX_CHARS - tag.length - 1)}`);
    const approvals = { ask: full("a"), alone: full("b") };
    const note = "n".repeat(THREAD_NOTE_MAX_CHARS);
    const result = botInstructions(largestBot, largestContext, { memory: loadedMemory(fullMemory), topicIndex: index, logDays: Array.from({ length: 30 }, (_, d) => `2026-11-${String(30 - d).padStart(2, "0")}`), today: "2026-12-04" }, { approvals, threadNote: note });
    expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
    // Only the project block has its own cap; nothing after it is cut.
    expect(result.slice(result.indexOf("## Identity (SOUL.md)"))).not.toContain("[Truncated");
    expect(result).toContain(approvalsBlock(approvals));
    expect(result).toContain(fullMemory);
    expect(result).toContain(note);
    expect(result.indexOf("## Identity (SOUL.md)")).toBeLessThan(result.indexOf(APPROVALS_HEADING));
    expect(result.indexOf(APPROVALS_HEADING)).toBeLessThan(result.indexOf("## Memory (MEMORY.md)"));
  });
});

describe("approval RPCs", () => {
  const hosts: Awaited<ReturnType<typeof backend>>[] = [];
  afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

  it("saves a list, guards stale edits, and puts it in the bot's next session, and forgets it with the bot", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project" }));
    host.store.bind(bot.id, bot.id);
    const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<ApprovalsView>;
    expect(await call("bot_approvals_get", { botId: bot.id })).toMatchObject({ ask: [], alone: [], revision: 0 });
    const saved = await call("bot_approvals_set", { botId: bot.id, ask: ["Spends money"], alone: ["Opens PRs"], expectedRevision: 0, by: "Dr. Eggbot v2", reason: "Seeded from its SOUL.md" });
    expect(saved).toMatchObject({ revision: 1, ask: ["Spends money"] });
    await expect(call("bot_approvals_set", { botId: bot.id, ask: [], alone: [], expectedRevision: 0, by: "x" })).rejects.toThrow(/changed since/);
    await expect(call("bot_approvals_set", { botId: bot.id, ask: [], alone: ["Opens PRs"], expectedRevision: 1, by: "x" })).rejects.toThrow(/Dhiyaan approved/);
    // A tool call from the conversation is what tells the backend this thread is the bot's.
    await host.harness.behavior.callAgentTool("bot_read_state", { target: "identity" }, { threadId: bot.id, projectId: "project" });
    const configuration = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: bot.id }, project: { id: "project" } }));
    expect(configuration.instructions).toContain(`${APPROVALS_HEADING}\nNeeds Dhiyaan's approval first (stop and ask):\n- Spends money\nYours to do without asking:\n- Opens PRs`);
    await call("bot_delete", { botId: bot.id }).catch(() => undefined);
    expect(host.store.approvals(bot.id)).toEqual(EMPTY_APPROVALS);
  });
});
