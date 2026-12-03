import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { applyBrainUpdates, brainRuleSchema, BRAIN_INJECT_MAX_CHARS, BRAIN_MAX_RULES, containsSecretOrEnv, easternClock, formatBrainInstructions, isWakingHoursET, shouldRunDailyDistill, type BrainRule } from "../lib/brain";
import { buildBrainDistillPrompt, collectHumanTurns, createBrainService, humanTurnText, standingInstructions, isBotConversationThread, isHumanCorrectionTurn, pickDistillHost, readTimelineSince, type BrainTimelineRow } from "../lib/brain-server";
import { backend } from "./backend-fixture";
import { fakeKey } from "./fake-keys";

const rule = (id: string, text: string, signal: 1|2|3 = 2, date = "2026-12-01", lane: BrainRule["lane"] = "global", updatedAt = 1): BrainRule => ({ id, lane, rule: text, date, signal, sourceThreadId: null, sourceMessageId: null, createdAt: 1, updatedAt });
const ms = (iso: string) => Date.parse(iso);

describe("Shared Founder Brain pure rules", () => {
  it("enforces Eastern waking hours across EST and EDT and dedupes once per day", () => {
    expect(easternClock(ms("2026-12-02T13:00:00Z"))).toEqual({ date: "2026-12-02", hour: 8 });
    expect(isWakingHoursET(ms("2026-12-02T12:59:59Z"))).toBe(false);
    expect(isWakingHoursET(ms("2026-12-02T13:00:00Z"))).toBe(true);
    expect(isWakingHoursET(ms("2026-12-03T04:59:00Z"))).toBe(true); // 23:59 ET
    expect(isWakingHoursET(ms("2026-12-03T05:00:00Z"))).toBe(false); // midnight ET
    expect(isWakingHoursET(ms("2026-07-01T11:59:00Z"))).toBe(false); // EDT
    expect(isWakingHoursET(ms("2026-07-01T12:00:00Z"))).toBe(true);
    const at21 = ms("2026-12-02T02:00:00Z"); // 21:00 Dec 1 ET... wait corrected below
    expect(shouldRunDailyDistill(ms("2026-12-03T02:00:00Z"), { lastRunDateET: "2026-12-01" })).toBe(true);
    expect(shouldRunDailyDistill(ms("2026-12-03T02:00:00Z"), { lastRunDateET: "2026-12-02" })).toBe(false);
    expect(shouldRunDailyDistill(ms("2026-12-03T13:30:00Z"), { lastRunDateET: "2026-12-01" })).toBe(true); // catch-up, 08:30
    expect(shouldRunDailyDistill(ms("2026-12-03T13:30:00Z"), { lastRunDateET: "2026-12-02" })).toBe(false); // before 21 and not missed
    expect(at21).toBeGreaterThan(0);
  });

  it("rejects credentials, tokens, env assignments and secret-looking material", () => {
    for (const text of [
      "Use OPENAI_API_KEY=abc123", "Bearer abc", "Basic dXNlcjpwYXNzMTIz", "-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY-----",
      "sk-testabcdef", "ghp_12345678", "gho_12345678", "github_pat_12345678", "xoxb-12345678", fakeKey("AKIA", "ABCDEFGHIJKLMNOP"),
      fakeKey("AIza", "abcdefghijklmnopqrstuvwxyz123456789"), fakeKey("npm_", "abcdefghijklmnopqrstuvwxyz1234567890"), "eyJabc.eyJdef.signature",
      "read .env", "read secrets.env", "use cli-proxy-api", "password=hunter2", "token=abc", "api_key=abc",
    ]) expect(containsSecretOrEnv(text), text).toBe(true);
    for (const text of [
      "Prefer small focused pull requests.", "Never make risk-free claims in copy.", "Keep basic copy short.",
      "Give task-level estimates.", "Use the Bearer of bad news tone sparingly.",
    ]) expect(containsSecretOrEnv(text), text).toBe(false);
  });

  it("stores integer timestamps for multi-rule updates and keeps a rule whose replacement is rejected", () => {
    const now = 1_796_000_000_123.4;
    const result = applyBrainUpdates([], { add: [
      { lane: "global", rule: "First rule" }, { lane: "design", rule: "Second rule" }, { lane: "eng", rule: "Third rule" },
    ], drop: [] }, now);
    expect(result.added).toBe(3);
    for (const stored of result.rules) expect(() => brainRuleSchema.parse(stored)).not.toThrow();
    const kept = rule("keep", "Ship small PRs");
    const rejected = applyBrainUpdates([kept], { add: [{ lane: "eng", rule: "Put OPENAI_API_KEY=abc123 in CI", replaces: ["keep"] }], drop: [] }, now);
    expect(rejected.rejected).toBe(1);
    expect(rejected.rules.map((entry) => entry.id)).toEqual(["keep"]);
  });

  it("normalizes, dedupes case-insensitively, replaces contradictions and evicts oldest low-signal rules", () => {
    const old = rule("old", "old preference", 3, "2026-11-01");
    const duplicate = rule("dup", "Prefer concise replies", 1, "2026-11-02");
    const result = applyBrainUpdates([old, duplicate], { add: [
      { lane: "global", rule: "new\npreference", date: "2026-12-01", signal: 3, replaces: ["old"] },
      { lane: "global", rule: "prefer concise   replies", date: "2026-12-02", signal: 2 },
    ], drop: [] }, 1000);
    expect(result.replaced).toBe(1);
    expect(result.added).toBe(1);
    expect(result.rules.some((entry) => entry.id === "old")).toBe(false);
    const merged = result.rules.find((entry) => entry.id === "dup")!;
    expect(merged.date).toBe("2026-12-02");
    expect(merged.signal).toBe(2);

    const lowOld = rule("low", "evict me", 1, "2026-01-01", "eng", 1);
    const highNew = rule("high", "keep me", 3, "2026-12-01", "product", 2);
    const many = Array.from({ length: BRAIN_MAX_RULES - 2 }, (_, index) => rule(`r${index}`, `rule ${index}`, 2, "2026-11-01", "growth", 3));
    const capped = applyBrainUpdates([lowOld, highNew, ...many], { add: [{ lane: "global", rule: "newest", date: "2026-12-02" }], drop: [] }, 2000);
    expect(capped.rules.length).toBeLessThanOrEqual(BRAIN_MAX_RULES);
    expect(capped.rules.some((entry) => entry.id === "low")).toBe(false);
    expect(capped.rules.some((entry) => entry.id === "high")).toBe(true);
    expect(capped.dropped).toBe(1);
  });

  it("keeps the injection budget separate and filters lanes exactly", () => {
    const rules = [
      rule("g", "global rule", 2, "2026-12-01", "global"),
      rule("p", "product rule", 2, "2026-12-01", "product"),
      rule("e", "eng rule", 2, "2026-12-01", "eng"),
      rule("d", "design rule", 2, "2026-12-01", "design"),
      rule("x", "growth rule", 2, "2026-12-01", "growth"),
    ];
    const chief = formatBrainInstructions(rules, "all");
    expect(chief).toContain("global rule"); expect(chief).toContain("growth rule");
    const eng = formatBrainInstructions(rules, "eng");
    expect(eng).toContain("global rule"); expect(eng).toContain("eng rule");
    expect(eng).not.toContain("product rule"); expect(eng).not.toContain("design rule"); expect(eng).not.toContain("growth rule");
    expect(formatBrainInstructions(rules, "product")).not.toContain("eng rule");
    expect(formatBrainInstructions([], "all")).toBe("");
    const huge = Array.from({ length: 100 }, (_, index) => rule(`h${index}`, `long rule ${index} ${"x".repeat(200)}`, 2, "2026-12-01", "global"));
    expect(formatBrainInstructions(huge, "all").length).toBeLessThanOrEqual(BRAIN_INJECT_MAX_CHARS);
  });
});

describe("human-turn extraction", () => {
  const row = (text: string, extra: Partial<BrainTimelineRow> = {}): BrainTimelineRow => ({ id: extra.id ?? "m1", kind: "conversation", role: "user", text, messageSeq: 2, createdAt: ms("2026-12-02T15:00:00Z"), ...extra });
  it("accepts only visible human user turns and rejects machine/system/agent rows", () => {
    expect(isHumanCorrectionTurn(row("No, use pnpm."))).toBe(true);
    for (const bad of [
      row("answer", { role: "assistant" }), row("system", { kind: "system" }), row("x", { senderThreadId: "thr" }),
      row("x", { visibility: "agent-only" }), row("x", { initiator: "agent" }), row("[bb system] hello"),
      row("[bb message from thread:x] hello"), row("[bot message] hello"), row("**From Atlas**"), row("**From Atlas**\nhello"),
      row("Continue from @thread:abc"), row("Continue this conversation in a new harness."), row("You are continuing YOUR OWN work"), row("Handoff brief from x"), row("[bb-bot-start:abc]"),
    ]) expect(isHumanCorrectionTurn(bad), JSON.stringify(bad)).toBe(false);
  });

  it("distills on Doji, and on the Mac only when nothing else is connected", () => {
    const mac = { name: "Macbook", type: "persistent" };
    const doji = { name: "doji", type: "persistent" };
    const dahj = { name: "dahj.cs.purdue.edu", type: "persistent" };
    expect(pickDistillHost([mac, doji, dahj])).toBe(doji);
    expect(pickDistillHost([mac, dahj])).toBe(dahj);
    expect(pickDistillHost([mac])).toBe(mac);
  });

  it("drops agent-written briefs that name Dhiyaan in the third person", () => {
    expect(humanTurnText(row("Dhiyaan corrected the role routing. You are the Engineering Lead."))).toBeNull();
    expect(humanTurnText(row("[Handoff note] This thread is restarting from a summary."))).toBeNull();
    expect(humanTurnText(row("The Gift button is the wrong size next to the other icons."))).not.toBeNull();
  });

  it("walks older timeline pages back to the brain cursor", async () => {
    const pages: Record<string, { rows: BrainTimelineRow[]; timelinePage: { olderCursor: { anchorId: string; anchorSeq: number } | null } }> = {
      newest: { rows: [row("newest", { id: "r3", messageSeq: 30 })], timelinePage: { olderCursor: { anchorId: "a2", anchorSeq: 20 } } },
      a2: { rows: [row("middle", { id: "r2", messageSeq: 20 }), row("newest", { id: "r3", messageSeq: 30 })], timelinePage: { olderCursor: { anchorId: "a1", anchorSeq: 10 } } },
      a1: { rows: [row("oldest", { id: "r1", messageSeq: 10 })], timelinePage: { olderCursor: null } },
    };
    const calls: (string | undefined)[] = [];
    const bb = { sdk: { threads: { timeline: async (args: { beforeAnchorId?: string }) => { calls.push(args.beforeAnchorId); return pages[args.beforeAnchorId ?? "newest"]!; } } } };
    const all = await readTimelineSince(bb as never, "thr", 0);
    expect(all.map((entry) => entry.id)).toEqual(["r1", "r2", "r3"]);
    calls.length = 0;
    const recent = await readTimelineSince(bb as never, "thr", 20);
    expect(calls).toEqual([undefined]);
    expect(recent.map((entry) => entry.id)).toEqual(["r3"]);
  });

  it("reads only bot conversation threads, never task workers or agent-spawned children", () => {
    expect(isBotConversationThread({ originPluginId: "bots-sidebar", parentThreadId: "thr_parent" }, "bots-sidebar")).toBe(true);
    expect(isBotConversationThread({ originPluginId: null, parentThreadId: null }, "bots-sidebar")).toBe(true);
    expect(isBotConversationThread({ originPluginId: "tasks", parentThreadId: null }, "bots-sidebar")).toBe(false);
    expect(isBotConversationThread({ originPluginId: null, parentThreadId: "thr_lead" }, "bots-sidebar")).toBe(false);
    expect(isHumanCorrectionTurn(row("x", { systemMessageKind: "child-completed" }))).toBe(false);
  });

  it("keeps the human part of a handoff turn and human turns that quote machine markers", () => {
    expect(humanTurnText(row("Continue from @thread:thr_abc, can you audit it? I don't like the bot emoji."))).toBe(", can you audit it? I don't like the bot emoji.");
    expect(humanTurnText(row("Stop prefixing **From bots with an emoji; it looks cheap."))).toBe("Stop prefixing **From bots with an emoji; it looks cheap.");
    expect(humanTurnText(row("Continue from @thread:abc"))).toBeNull();
  });

  it("redacts turns, adds context-only assistant excerpts and advances cursors", () => {
    const rows: BrainTimelineRow[] = [
      { id: "a0", kind: "conversation", role: "assistant", text: "I chose npm for the install.", messageSeq: 1, createdAt: ms("2026-12-02T14:00:00Z") },
      row("No, use pnpm.\nTOKEN=abc123", { id: "u1", messageSeq: 2 }),
      { id: "a1", kind: "conversation", role: "assistant", text: "Understood.", messageSeq: 3, createdAt: ms("2026-12-02T15:01:00Z") },
    ];
    const first = collectHumanTurns("thread", rows, null, "eng");
    expect(first.turns).toHaveLength(1);
    expect(first.turns[0]).toMatchObject({ threadId: "thread", messageId: "u1", botLane: "eng", date: "2026-12-02" });
    expect(first.turns[0].assistantContext).toBe("I chose npm for the install.");
    expect(first.turns[0].text).toContain("[REDACTED]");
    expect(first.cursor.lastSeq).toBe(3);
    expect(collectHumanTurns("thread", rows, first.cursor, "eng").turns).toEqual([]);
  });
});

describe("server integration", () => {
  const hosts: Awaited<ReturnType<typeof backend>>[] = [];
  afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });
  it("stores bot lanes, injects dedicated brain sections by lane, and keeps subagents clean", async () => {
    const host = await backend(); hosts.push(host);
    const chief = await host.create("Chief");
    const eng = await host.create("Engineer");
    await host.harness.behavior.callRpc("brain_set_bot_config", { botId: chief.id, lane: "all" });
    await host.harness.behavior.callRpc("brain_set_bot_config", { botId: eng.id, lane: "eng" });
    await host.harness.behavior.callRpc("brain_add_rule", { lane: "global", rule: "Prefer direct answers.", date: "2026-12-01" });
    await host.harness.behavior.callRpc("brain_add_rule", { lane: "eng", rule: "Use pnpm unless Dhiyaan says otherwise.", date: "2026-12-01" });
    await host.harness.behavior.callRpc("brain_add_rule", { lane: "product", rule: "Product copy stays concise.", date: "2026-12-01" });
    const state = await host.harness.behavior.callRpc("brain_state", null) as { rules: unknown[]; usedChars: number; botConfigs: unknown[] };
    expect(state.rules).toHaveLength(3); expect(state.botConfigs).toHaveLength(2); expect(state.usedChars).toBeLessThanOrEqual(3500);
    host.threads.set("chief-thread", makeThreadResponse({ id: "chief-thread", projectId: "project" })); host.store.bind("chief-thread", chief.id);
    host.threads.set("eng-thread", makeThreadResponse({ id: "eng-thread", projectId: "project" })); host.store.bind("eng-thread", eng.id);
    const chiefPrompt = await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: "chief-thread" }) as { sections: { text: string }[] };
    const engPrompt = await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: "eng-thread" }) as { sections: { text: string }[] };
    expect(chiefPrompt.sections[0]!.text).toContain("Use pnpm"); expect(chiefPrompt.sections[0]!.text).toContain("Product copy");
    expect(engPrompt.sections[0]!.text).toContain("Use pnpm"); expect(engPrompt.sections[0]!.text).not.toContain("Product copy");
    expect(chiefPrompt.sections[0]!.text.split("## Shared Founder Brain")[0]!.length).toBeLessThanOrEqual(4096);
    const child = await host.harness.behavior.resolveAgentConfiguration({ thread: { id: "child", parentThreadId: "eng-thread" }, project: { id: "project", kind: "standard" } } as never);
    expect(child.instructions ?? "").not.toContain("Shared Founder Brain");
    const deleted = await host.harness.behavior.callRpc("brain_delete_rule", { ruleId: (state.rules[0] as { id: string }).id }) as { rules: unknown[] };
    expect(deleted.rules).toHaveLength(2);
    await expect(host.harness.behavior.callRpc("brain_add_rule", { lane: "global", rule: "Use TOKEN=abc" })).rejects.toThrow(/secrets|credentials|environment/i);
  });

  it("distills only new human turns through an injected distiller and advances cursors atomically", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    host.threads.set("segment", makeThreadResponse({ id: "segment", projectId: "project" }));
    host.store.bind("segment", bot.id);
    host.store.setBrainBotConfig(bot.id, { lane: "eng" });
    host.timelines.set("segment", [
      { id: "a", kind: "conversation", role: "assistant", text: "I used npm.", messageSeq: 1, createdAt: 1000 },
      { id: "u", kind: "conversation", role: "user", text: "No, use pnpm for this repo.", messageSeq: 2, createdAt: 2000 },
      { id: "bot", kind: "conversation", role: "user", text: "**From Other**\n\nignore", senderThreadId: "other", messageSeq: 3, createdAt: 3000 },
    ]);
    const distill = vi.fn(async () => ({ add: [{ lane: "eng", rule: "Use pnpm for this repo.", date: "2026-12-02", signal: 3, replaces: [] }], drop: [] }));
    const service = createBrainService(host.bb, {
      store: host.store,
      segmentsForBot: async () => [{ threadId: "segment", title: "", createdAt: 1, providerId: null, archived: false, dividerAfter: null }],
      personalProjectId: async () => "personal", publish: () => {}, distill, registerSchedule: false,
      now: () => Date.parse("2026-12-02T02:00:00Z"),
    });
    const summary = await service.distillNow({ force: true });
    expect(summary).toMatchObject({ status: "success", added: 1, scannedTurns: 1 });
    expect(distill).toHaveBeenCalledOnce();
    const payload = (distill.mock.calls as unknown as [[{ turns: { text: string; assistantContext: string | null }[] }]])[0]![0];
    expect(payload.turns).toHaveLength(1);
    expect(payload.turns[0]).toMatchObject({ text: "No, use pnpm for this repo.", assistantContext: "I used npm." });
    expect(host.store.brainRules().map((rule) => rule.rule)).toEqual(["Use pnpm for this repo."]);
    expect(host.store.brainCursor("segment")?.lastSeq).toBe(3);
    expect(host.store.brainStatus()).toMatchObject({ lastStatus: "success", lastRunDateET: "2026-12-01", lastAdded: 1 });

    distill.mockClear();
    const empty = await service.distillNow({ force: true });
    expect(empty.status).toBe("no-new-turns");
    expect(distill).not.toHaveBeenCalled();
  });

  it("runs CLI brain list, config, delete and validation", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    const run = host.harness.behavior.runCli.bind(host.harness.behavior);
    await host.harness.behavior.callRpc("brain_add_rule", { lane: "eng", rule: "Prefer focused tests.", date: "2026-12-01" });
    const list = JSON.parse((await run(["brain", "list", "--json"])).stdout!);
    expect(list.rules).toHaveLength(1);
    const config = JSON.parse((await run(["brain", "config", bot.id, "eng", "--json"])).stdout!);
    expect(config.config).toMatchObject({ botId: bot.id, lane: "eng", isSource: true, inject: true });
    expect(JSON.parse((await run(["brain", "config", "--json"])).stdout!).botConfigs).toHaveLength(1);
    expect((await run(["brain", "delete", list.rules[0].id, "--json"])).exitCode).toBe(0);
    expect(JSON.parse((await run(["brain", "list", "--json"])).stdout!).rules).toHaveLength(0);
    expect((await run(["brain", "config", bot.id, "none", "--json"])).exitCode).toBe(0);
    expect((await run(["brain", "delete", "missing"])).exitCode).toBe(1);
  });
});

describe("standing instructions", () => {
  it("gives the distiller every SOUL and the global rules, and asks it to skip and drop restatements", () => {
    const standing = standingInstructions([{ name: "Chief", soul: "Route work to the leads." }], "Never run SWE-2 Flash.\nOPENAI_API_KEY=abc123");
    expect(standing).toContain("### Chief SOUL\nRoute work to the leads.");
    expect(standing).toContain("Never run SWE-2 Flash.");
    expect(standing).not.toContain("abc123");
    const prompt = buildBrainDistillPrompt({ rules: [], turns: [], standing });
    expect(prompt).toContain("## Standing instructions (already in every prompt)\n### Chief SOUL");
    expect(prompt).toMatch(/Never add a rule they already state, and put the id of any existing rule that only restates them in drop/);
    expect(buildBrainDistillPrompt({ rules: [], turns: [] })).toContain("## Standing instructions (already in every prompt)\nNone.");
  });
});
