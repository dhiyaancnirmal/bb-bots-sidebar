// GrokBots v2 Wave 3: routines, quiet runs, check_back and pause holds, run end to end against the fake
// host with an in-memory BB automations plugin (tests/fake-automations.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata, PauseState, RoutineView } from "../contract";
import { backend, PERSONAL_ID, project, request } from "./backend-fixture";
import { installAutomations } from "./fake-automations";
import { createAutomationsBridge, AutomationsUnavailableError } from "../lib/automations-bridge";
import { QUIET_FOOTER_MARK } from "../lib/routines";

type Host = Awaited<ReturnType<typeof backend>>;
const hosts: Host[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

const EXECUTION = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "accept-edits" } as const;
const DAILY = { triggerType: "schedule", cron: "0 9 * * *", timezone: "America/Indiana/Indianapolis" } as const;

async function setup(options: Parameters<typeof installAutomations>[1] = {}) {
  const host = await backend([project()]);
  hosts.push(host);
  host.store.setState("segments_since", 1);
  const automations = installAutomations(host, options);
  const markRead = vi.fn(async () => ({ ok: true }));
  const stop = vi.fn(async (_input: { threadId: string }) => ({ ok: true }));
  host.harness.inspection.sdk.stub("threads.markRead", markRead);
  host.harness.inspection.sdk.stub("threads.stop", stop);
  const bot = await host.create("Atlas");
  const { threadId: conversation } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  return { host, bot, conversation, automations, markRead, stop, rpc: host.harness.behavior.callRpc.bind(host.harness.behavior) };
}
const createRoutine = (rpc: Host["harness"]["behavior"]["callRpc"], botId: string, overrides: Record<string, unknown> = {}) =>
  rpc("routine_create", { botId, name: "Morning sweep", prompt: "Check the inbox.", trigger: DAILY, target: "fresh", execution: EXECUTION, quietEnabled: true, ...overrides }) as Promise<RoutineView>;
const tool = (host: Host, name: string, input: unknown, threadId: string) => host.harness.behavior.callAgentTool(name, input, { threadId, projectId: "project" });
const dispatch = (host: Host, threadId: string, text = "Hello") => {
  const thread = host.threads.get(threadId)!;
  return host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, project: { id: thread.projectId }, input: { blocks: [{ type: "text", text, mentions: [] }], text } }));
};

describe("automations bridge", () => {
  it("reports BB's Automations plugin missing, turned off or stopped, and refuses calls with that reason", async () => {
    const { host } = await setup();
    for (const [plugins, reason] of [
      [[], /not installed/], [[{ id: "automations", enabled: false, status: "disabled" }], /turned off/], [[{ id: "automations", enabled: true, status: "starting" }], /starting/],
    ] as const) {
      host.installedPlugins.splice(0, host.installedPlugins.length, ...plugins);
      const bridge = createAutomationsBridge(host.bb);
      expect(await bridge.availability()).toEqual({ available: false, reason: expect.stringMatching(reason) });
      await expect(bridge.get({ projectId: "project", automationId: "a" })).rejects.toBeInstanceOf(AutomationsUnavailableError);
    }
  });

  it("checks inputs strictly before calling BB and outputs against the fields it reads", async () => {
    const { host, automations } = await setup();
    const bridge = createAutomationsBridge(host.bb);
    const execution = { mode: "agent", prompt: "x", ...EXECUTION, environment: { type: "project-default" } } as const;
    await expect(bridge.create({ projectId: "project", name: "x", trigger: DAILY, execution: { ...execution, extra: 1 } as never, origin: "human" })).rejects.toThrow();
    await expect(bridge.create({ projectId: "project", name: "x".repeat(201), trigger: DAILY, execution, origin: "human" })).rejects.toThrow();
    await expect(bridge.update({ projectId: "project", automationId: "a" })).rejects.toThrow(/at least one field/);
    expect(automations.calls).toEqual([]);
    // A BB that changes a field this plugin reads fails loudly instead of returning a half-read row.
    host.pluginRpcHandlers.set("automations/automations_get", () => ({ id: "a", projectId: "project", name: "x", enabled: "yes" }));
    await expect(bridge.get({ projectId: "project", automationId: "a" })).rejects.toThrow();
    // A row BB cannot decode comes back as a problem, not an error.
    host.pluginRpcHandlers.set("automations/automations_get", () => ({ id: "a", projectId: "project", name: "x", problem: "invalid_execution" }));
    expect(await bridge.get({ projectId: "project", automationId: "a" })).toEqual({ id: "a", projectId: "project", name: "x", problem: "invalid_execution" });
  });

  it("shows the Routines tab as unavailable, with the reason, while the plugin is off", async () => {
    const { bot, rpc } = await setup({ enabled: false, status: "disabled" });
    expect(await rpc("routines_list", { botId: bot.id })).toMatchObject({ available: false, reason: expect.stringMatching(/turned off/), routines: [] });
    await expect(createRoutine(rpc, bot.id)).rejects.toThrow(/turned off/);
  });
});

describe("routines", () => {
  it("creates a routine on BB's scheduler with the quiet footer, lists it, and binds each fresh run to the bot with routine tools only", async () => {
    const { host, bot, rpc, automations } = await setup();
    const view = await createRoutine(rpc, bot.id);
    const stored = automations.automations.get(view.automationId)!;
    expect(stored).toMatchObject({ projectId: PERSONAL_ID, enabled: true, origin: "human", trigger: DAILY, execution: { mode: "agent", environment: { type: "host", hostId: "host-home", workspace: { type: "personal" } } } });
    expect(stored.execution.prompt).toContain(QUIET_FOOTER_MARK);
    expect(view).toMatchObject({ name: "Morning sweep", prompt: "Check the inbox.", quietEnabled: true, enabled: true, target: "fresh", trigger: DAILY });
    expect((await rpc("routines_list", { botId: bot.id }) as { routines: RoutineView[] }).routines.map((row) => row.automationId)).toEqual([view.automationId]);

    const { thread, decision } = await automations.fire(view.automationId);
    expect(decision).toMatchObject({ action: "proceed" });
    expect(host.store.owner(thread.id)).toBe(bot.id);
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: thread.id }, project: { id: PERSONAL_ID, kind: "personal" } }));
    expect(config.tools.map((entry) => entry.name)).toEqual(["bot_read_skill", "bot_read_state", "memory_read", "memory_search", "routine_no_update"]);
    expect(config.instructions).toContain("scheduled routines");
    await expect(tool(host, "check_back", { when: "in 1h", note: "x" }, thread.id)).rejects.toThrow(/not available inside a routine run/);
    await expect(tool(host, "bot_update_state", { target: "memory", content: "x" }, thread.id)).rejects.toThrow();
  });

  it("a user's own automation stays unbound", async () => {
    const { host, automations } = await setup();
    const bridge = createAutomationsBridge(host.bb);
    const mine = await bridge.create({ projectId: "project", name: "Mine", trigger: DAILY, execution: { mode: "agent", prompt: "x", ...EXECUTION, environment: { type: "project-default" } }, origin: "human" });
    const { thread, decision } = await automations.fire(mine.id);
    expect(decision).toMatchObject({ action: "proceed" });
    expect(host.store.owner(thread.id)).toBeNull();
  });

  it("quiet: routine_no_update or an exact sentinel marks the run read with no push; prose, failures and Run now report", async () => {
    const { host, bot, rpc, automations, markRead } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id);
    const run = async (finish: (threadId: string) => Promise<void>) => { const { thread } = await automations.fire(automationId); await finish(thread.id); return thread.id; };

    const viaTool = await run(async (id) => { await tool(host, "routine_no_update", { reason: "Inbox empty" }, id); await automations.settle(id, { text: "" }); });
    // The run's own thread is set to Needs input, so BB's push sends its errors and questions and this plugin its reports.
    expect(automations.levels.get(viaTool)).toEqual({ level: "input-only" });
    expect(markRead).toHaveBeenLastCalledWith({ threadId: viaTool });
    for (const sentinel of ["[[no-update]]", " [SILENT] ", "{\"quiet\": true}"]) await run((id) => automations.settle(id, { text: sentinel }));
    expect(markRead).toHaveBeenCalledTimes(4);
    expect(automations.pushes).toEqual([]);
    const history = await rpc("routine_runs", { botId: bot.id, automationId }) as { runs: { status: string; summary: string | null }[] };
    expect(history.runs.map((entry) => entry.status)).toEqual(["quiet", "quiet", "quiet", "quiet"]);
    expect(history.runs.at(-1)!.summary).toBe("Inbox empty");

    const prose = await run((id) => automations.settle(id, { text: "Done. [[no-update]]" }));
    expect(automations.pushes).toEqual([{ title: "Atlas · Morning sweep", body: "Done. [[no-update]]", threadId: prose }]);
    expect(markRead).toHaveBeenCalledTimes(4);

    // Failures on the run's own thread: BB's push already sends errors at Needs input, so this plugin does not.
    await run((id) => automations.settle(id, { error: "Provider overloaded" }));
    expect(automations.pushes.map((push) => push.body)).toEqual(["Done. [[no-update]]"]);

    // Run now is always reported, even with a sentinel, and never pushes: the person is looking.
    await rpc("routine_run_now", { botId: bot.id, automationId });
    const { thread } = await automations.fire(automationId, { trigger: "manual" });
    await automations.settle(thread.id, { text: "[[no-update]]" });
    expect((await rpc("routine_runs", { botId: bot.id, automationId, limit: 1 }) as { runs: { status: string; manual: boolean }[] }).runs).toEqual([expect.objectContaining({ status: "reported", manual: true })]);
    expect(automations.pushes).toHaveLength(1);
    expect(markRead).toHaveBeenCalledTimes(4);
  });

  it("a routine with quiet off reports a sentinel, and routine_no_update is refused outside a routine run", async () => {
    const { host, bot, rpc, automations, markRead, conversation } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id, { quietEnabled: false });
    expect(automations.automations.get(automationId)!.execution.prompt).not.toContain(QUIET_FOOTER_MARK);
    const { thread } = await automations.fire(automationId);
    await automations.settle(thread.id, { text: "[[no-update]]" });
    expect(markRead).not.toHaveBeenCalled();
    expect(automations.pushes).toHaveLength(1);
    await expect(tool(host, "routine_no_update", { reason: "x" }, conversation)).rejects.toThrow(/only for scheduled routine runs/);
  });

  it("a routine aimed at the bot's conversation steers it there, and an unread conversation is never marked read", async () => {
    const { host, bot, rpc, automations, markRead, conversation } = await setup();
    const view = await createRoutine(rpc, bot.id, { target: "main" });
    expect(automations.automations.get(view.automationId)!.execution).toMatchObject({ targetThreadId: conversation, environment: { type: "project-default" } });
    expect(view).toMatchObject({ target: "main", targetThreadId: conversation, projectId: "project" });
    host.threads.set(conversation, { ...host.threads.get(conversation)!, lastReadAt: 1, latestAttentionAt: 5 });
    await automations.fire(view.automationId);
    await automations.settle(conversation, { text: "[[no-update]]" });
    expect(markRead).not.toHaveBeenCalled();
    expect((await rpc("routine_runs", { botId: bot.id, automationId: view.automationId }) as { runs: { status: string }[] }).runs[0]!.status).toBe("quiet");
  });

  it("edits, turns off and on, and deletes a routine; a routine deleted in BB's panel disappears here", async () => {
    const { bot, rpc, automations } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id);
    const { revision } = (await rpc("routines_list", { botId: bot.id }) as { routines: RoutineView[] }).routines[0]!;
    const edited = await rpc("routine_update", { botId: bot.id, automationId, name: "Evening sweep", prompt: "Check twice.", trigger: { ...DAILY, cron: "0 18 * * 1-5" }, target: "fresh", execution: EXECUTION, quietEnabled: false, expectedRevision: revision }) as RoutineView;
    expect(edited).toMatchObject({ automationId, name: "Evening sweep", prompt: "Check twice.", quietEnabled: false, trigger: { cron: "0 18 * * 1-5" } });
    expect((await rpc("routine_set_enabled", { botId: bot.id, automationId, enabled: false }) as RoutineView).enabled).toBe(false);
    expect((await rpc("routine_set_enabled", { botId: bot.id, automationId, enabled: true }) as RoutineView).enabled).toBe(true);
    await rpc("routine_delete", { botId: bot.id, automationId });
    expect(automations.automations.size).toBe(0);
    const second = await createRoutine(rpc, bot.id);
    automations.automations.delete(second.automationId);
    expect((await rpc("routines_list", { botId: bot.id }) as { routines: unknown[] }).routines).toEqual([]);
  });

  it("deleting a bot deletes its routines and pending check-backs from BB, and leaves other automations alone", async () => {
    const { host, bot, rpc, automations, conversation } = await setup();
    await createRoutine(rpc, bot.id);
    await tool(host, "check_back", { when: "in 2h", note: "See if CI is green" }, conversation);
    const other = await host.create("Keep");
    await createRoutine(rpc, other.id);
    expect(automations.automations.size).toBe(3);
    await rpc("bot_delete", { botId: bot.id });
    expect([...automations.automations.values()].map((row) => row.name)).toEqual(["Morning sweep"]);
    expect(host.store.routines.routines.forBot(other.id)).toHaveLength(1);
  });
});

describe("check_back", () => {
  it("schedules a one-shot on the conversation, shows it under the reply, fires there and can be cancelled", async () => {
    const { host, bot, rpc, automations, conversation } = await setup();
    const before = Date.now();
    const result = JSON.parse(String(await tool(host, "check_back", { when: "in 2h", note: "See if CI is green", condition: "CI finished" }, conversation)));
    expect(result).toMatchObject({ scheduled: true, note: "See if CI is green" });
    const [stored] = [...automations.automations.values()];
    expect(stored).toMatchObject({ projectId: "project", origin: "agent", createdByThreadId: conversation, trigger: { triggerType: "once" }, execution: { targetThreadId: conversation, model: "source-model", permissionMode: "accept-edits" } });
    const runAt = (stored!.trigger as { runAt: number }).runAt;
    expect(runAt - before).toBeGreaterThanOrEqual(2 * 3_600_000 - 1_000);
    expect(stored!.execution.prompt).toContain("See if CI is green");

    // The line is placed under the reply when the turn ends.
    await automations.settle(conversation, { text: "I'll check back." });
    const listed = await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { id: string; messageId: string | null; status: string }[] };
    const reply = (host.timelines.get(conversation) as { id: string; role: string }[]).filter((item) => item.role === "assistant").at(-1)!.id;
    expect(listed.checkBacks).toEqual([expect.objectContaining({ botId: bot.id, messageId: reply, status: "pending" })]);

    // Fires in the same conversation, then settles done.
    await automations.fire(stored!.id);
    expect((await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { status: string }[] }).checkBacks[0]!.status).toBe("firing");
    await expect(tool(host, "check_back", { when: "in 1h", note: "again" }, conversation)).rejects.toThrow(/while a check-back is running/);
    await automations.settle(conversation, { text: "CI is green." });
    expect((await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { status: string }[] }).checkBacks[0]!.status).toBe("done");

    await tool(host, "check_back", { when: "in 3d", note: "Follow up" }, conversation);
    const pending = (await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { id: string; status: string }[] }).checkBacks.find((row) => row.status === "pending")!;
    expect(await rpc("check_back_cancel", { id: pending.id })).toMatchObject({ status: "cancelled" });
    expect(automations.automations.size).toBe(1); // the fired one-shot stays in BB's history; the cancelled one is gone
  });

  it("accepts 1 minute to 90 days ahead, relative or ISO with an offset, and caps pending check-backs at 10 per conversation", async () => {
    const { host, conversation } = await setup();
    for (const when of ["in 30s", "in 91d", "tomorrow", "2026-01-01T09:00:00", new Date(Date.now() - 60_000).toISOString()]) {
      await expect(tool(host, "check_back", { when, note: "x" }, conversation)).rejects.toThrow();
    }
    await expect(tool(host, "check_back", { when: "in 2h", note: "x", extra: true }, conversation)).rejects.toThrow(/invalid/);
    await tool(host, "check_back", { when: new Date(Date.now() + 86_400_000).toISOString(), note: "ISO" }, conversation);
    for (let index = 1; index < 10; index++) await tool(host, "check_back", { when: `in ${index + 1}m`, note: `n${index}` }, conversation);
    await expect(tool(host, "check_back", { when: "in 1h", note: "eleventh" }, conversation)).rejects.toThrow(/already has 10 pending/);
  });

  it("is refused in a subagent, an unbound thread and a routine run", async () => {
    const { host, conversation } = await setup();
    const child = makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: conversation, createdAt: Date.now() + 1 });
    const stray = makeThreadResponse({ id: "stray", projectId: "project", createdAt: Date.now() + 1 });
    for (const thread of [child, stray]) { host.threads.set(thread.id, thread); await host.harness.behavior.emitThreadEvent("thread.created", { thread }); }
    await expect(tool(host, "check_back", { when: "in 1h", note: "x" }, child.id)).rejects.toThrow(/not in a subagent/);
    await expect(tool(host, "check_back", { when: "in 1h", note: "x" }, stray.id)).rejects.toThrow(/only available in a bot's own conversation/);
  });
});

describe("pause", () => {
  async function paused(host: Host, scope: string, targetId: string | null, value = true) {
    return await host.harness.behavior.callRpc("pause_set", { scope, targetId, paused: value }) as PauseState;
  }

  it("Pause bot stops its running threads, holds only its enabled schedules, refuses messages, and Resume restores exactly those", async () => {
    const { host, bot, rpc, automations, stop, conversation } = await setup();
    const on = await createRoutine(rpc, bot.id);
    const off = await createRoutine(rpc, bot.id, { name: "Off by hand" });
    await rpc("routine_set_enabled", { botId: bot.id, automationId: off.automationId, enabled: false });
    await tool(host, "check_back", { when: "in 2h", note: "x" }, conversation);
    host.threads.set(conversation, { ...host.threads.get(conversation)!, status: "active" });

    const state = await paused(host, "bot", bot.id);
    expect(state.pausedBotIds).toEqual([bot.id]);
    expect(stop).toHaveBeenCalledWith({ threadId: conversation });
    expect([...automations.automations.values()].every((row) => !row.enabled)).toBe(true);
    expect(host.store.routines.routines.get(on.automationId)!.pausedByHold).toBe(true);
    expect(host.store.routines.routines.get(off.automationId)!.pausedByHold).toBe(false);
    expect(await dispatch(host, conversation)).toEqual({ action: "reject", message: "Atlas is paused. Resume it from the sidebar to send messages." });
    // A scheduled run that slipped through is refused too, and turning a routine on is refused while paused.
    expect((await automations.fire(on.automationId)).decision).toMatchObject({ action: "reject" });
    await expect(rpc("routine_set_enabled", { botId: bot.id, automationId: off.automationId, enabled: true })).rejects.toThrow(/paused/);
    await expect(rpc("routine_run_now", { botId: bot.id, automationId: on.automationId })).rejects.toThrow(/paused/);
    expect((await rpc("bots_list", null) as { pause: PauseState }).pause.pausedBotIds).toEqual([bot.id]);

    await paused(host, "bot", bot.id, false);
    expect(automations.automations.get(on.automationId)!.enabled).toBe(true);
    expect(automations.automations.get(off.automationId)!.enabled).toBe(false);
    expect([...automations.automations.values()].find((row) => row.trigger.triggerType === "once")!.enabled).toBe(true);
    expect(await dispatch(host, conversation)).not.toMatchObject({ action: "reject" });
  });

  it("a check-back that came due while paused is moved just past the resume instead of failing", async () => {
    const { host, bot, automations, conversation } = await setup();
    await tool(host, "check_back", { when: "in 2m", note: "x" }, conversation);
    await paused(host, "bot", bot.id);
    const [row] = [...automations.automations.values()];
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    await paused(host, "bot", bot.id, false);
    expect(row!.enabled).toBe(true);
    expect((row!.trigger as { runAt: number }).runAt).toBeGreaterThan(Date.now() + 60_000);
  });

  it("Pause routines holds only the schedules: the bot still talks", async () => {
    const { host, bot, rpc, automations, stop, conversation } = await setup();
    const routine = await createRoutine(rpc, bot.id);
    const state = await paused(host, "routines", bot.id);
    expect(state).toMatchObject({ pausedBotIds: [], routinesPausedBotIds: [bot.id] });
    expect(stop).not.toHaveBeenCalled();
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(false);
    expect(await dispatch(host, conversation)).not.toMatchObject({ action: "reject" });
    // A routine created while routines are paused starts held.
    const later = await createRoutine(rpc, bot.id, { name: "Later" });
    expect(automations.automations.get(later.automationId)!.enabled).toBe(false);
    await paused(host, "routines", bot.id, false);
    expect(automations.automations.get(later.automationId)!.enabled).toBe(true);
  });

  it("a paused section holds bots moved into it and releases bots moved out", async () => {
    const { host, bot, rpc, automations } = await setup();
    const routine = await createRoutine(rpc, bot.id);
    const section = await rpc("section_create", { name: "Night shift" }) as { id: string };
    await paused(host, "section", section.id);
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([]);
    await rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: section.id }] });
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([bot.id]);
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(false);
    await rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: null }] });
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([]);
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(true);
    // Deleting a paused section forgets its hold.
    await rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: section.id }] });
    await rpc("section_delete", { sectionId: section.id });
    expect(await rpc("pause_state", null)).toMatchObject({ holds: [], pausedBotIds: [] });
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(true);
  });

  it("bot_section_set into and out of a paused section pauses and resumes like bot_update", async () => {
    const { host, bot, rpc, automations } = await setup();
    const routine = await createRoutine(rpc, bot.id);
    const section = await rpc("section_create", { name: "Menu move" }) as { id: string };
    await paused(host, "section", section.id);
    await rpc("bot_section_set", { botId: bot.id, sectionId: section.id });
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([bot.id]);
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(false);
    await rpc("bot_section_set", { botId: bot.id, sectionId: null });
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([]);
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(true);
  });

  it("Resume all keeps bots and sections paused on their own", async () => {
    const { host, bot, rpc } = await setup();
    const keep = await host.create("Keep");
    const other = await host.create("Other");
    const section = await rpc("section_create", { name: "Quiet" }) as { id: string };
    await rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: null }, { botId: keep.id, sectionId: null }, { botId: other.id, sectionId: section.id }] });
    await paused(host, "bot", keep.id);
    await paused(host, "section", section.id);
    expect((await paused(host, "all", null)).pausedBotIds.sort()).toEqual([bot.id, keep.id, other.id].sort());
    expect((await paused(host, "all", null, false)).pausedBotIds.sort()).toEqual([keep.id, other.id].sort());
  });

  it("bb bots pause/resume drives the same holds, and bb bots message refuses a paused bot", async () => {
    const { host, bot, conversation } = await setup();
    const run = host.harness.behavior.runCli.bind(host.harness.behavior);
    const keep = await host.create("Keep");
    expect((await run(["pause", "Atlas"])).stdout).toBe("Paused Atlas.");
    expect((await run(["message", "Atlas", "hi"], { threadId: conversation })).stderr ?? "").toMatch(/Atlas is paused/);
    await run(["pause", keep.id]);
    await run(["pause", "--all"]);
    expect((await run(["resume", "--all"])).stdout).toBe("Resumed every bot.\nStill paused on their own or by their section: Atlas, Keep.");
    expect(JSON.parse((await run(["resume", "Atlas", "--json"])).stdout!).pausedBotIds).toEqual([keep.id]);
    expect((await run(["pause", "Atlas", "--routines"])).stdout).toBe("Paused Atlas's routines.");
    expect(host.store.routines.holds.has("routines", bot.id)).toBe(true);
  });
});

// Regression tests for the GPT-6.2 Sol review of PR #70 (findings #1–#12).
describe("review fixes", () => {
  const notRunning = () => { throw Object.assign(new Error("Plugin is not running"), { code: "plugin_not_running" }); };

  it("#1 a turn that starts on a paused bot without passing dispatch (Send now) is stopped, with a sidebar warning", async () => {
    const { host, bot, rpc, stop, conversation } = await setup();
    await host.harness.behavior.callRpc("pause_set", { scope: "bot", targetId: bot.id, paused: true });
    stop.mockClear();
    host.threads.set(conversation, { ...host.threads.get(conversation)!, status: "active" });
    await host.harness.behavior.emitThreadEvent("thread.active", { thread: host.threads.get(conversation)! });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith({ threadId: conversation }));
    expect((await rpc("bots_list", null) as { warnings: string[] }).warnings.join("\n")).toMatch(/Atlas is paused, so a turn that started anyway \(Send now\) was stopped/);
    // Once resumed, a turn starting is left alone and the warning goes away.
    await host.harness.behavior.callRpc("pause_set", { scope: "bot", targetId: bot.id, paused: false });
    stop.mockClear();
    await host.harness.behavior.emitThreadEvent("thread.active", { thread: host.threads.get(conversation)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stop).not.toHaveBeenCalled();
    expect((await rpc("bots_list", null) as { warnings: string[] }).warnings.join("\n")).not.toMatch(/Send now/);
  });

  it("#2 deleting a bot while Automations is off keeps its schedules recorded, refuses them if they fire, and the sweep deletes them later", async () => {
    const { host, bot, rpc, automations, conversation } = await setup();
    const routine = await createRoutine(rpc, bot.id);
    await tool(host, "check_back", { when: "in 2h", note: "x" }, conversation);
    const deleteHandler = host.pluginRpcHandlers.get("automations/automations_delete")!;
    host.pluginRpcHandlers.set("automations/automations_delete", notRunning);
    await rpc("bot_delete", { botId: bot.id });
    expect(automations.automations.size).toBe(2);
    expect(host.store.routines.routines.get(routine.automationId)).toBeTruthy();
    // A run that fires before cleanup is refused, never run as a plain automation.
    expect((await automations.fire(routine.automationId)).decision).toEqual({ action: "reject", message: "This bot was deleted; its schedule is being removed." });
    host.pluginRpcHandlers.set("automations/automations_delete", deleteHandler);
    await host.harness.behavior.runSchedule("routines-sweep");
    expect(automations.automations.size).toBe(0);
    expect(host.store.routines.routines.get(routine.automationId)).toBeNull();
    expect(host.store.routines.checkBacks.orphans()).toEqual([]);
  });

  it("#3 every check-back admitted to one turn settles with it, and a cancelled check-back is never admitted", async () => {
    const { host, rpc, automations, conversation } = await setup();
    await tool(host, "check_back", { when: "in 2h", note: "one" }, conversation);
    await tool(host, "check_back", { when: "in 3h", note: "two" }, conversation);
    const [first, second] = [...automations.automations.values()];
    await automations.fire(first!.id);
    await automations.fire(second!.id);
    await automations.settle(conversation, { text: "Both checked." });
    expect((await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { status: string }[] }).checkBacks.map((row) => row.status)).toEqual(["done", "done"]);

    // Cancel wins even when BB could not delete the schedule: its run is refused.
    await tool(host, "check_back", { when: "in 4h", note: "three" }, conversation);
    const third = [...automations.automations.values()].at(-1)!;
    const id = (await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { id: string; status: string }[] }).checkBacks.find((row) => row.status === "pending")!.id;
    host.pluginRpcHandlers.set("automations/automations_delete", () => { throw new Error("BB is busy"); });
    expect(await rpc("check_back_cancel", { id })).toMatchObject({ status: "cancelled" });
    expect((await automations.fire(third.id)).decision).toEqual({ action: "reject", message: "This check-back was cancelled." });
  });

  it("#3 Cancel and a dispatch racing for the same check-back: exactly one wins", async () => {
    const { host, rpc, automations, conversation } = await setup();
    await tool(host, "check_back", { when: "in 2h", note: "race" }, conversation);
    const [row] = [...automations.automations.values()];
    const { checkBacks: [view] } = await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { id: string }[] };
    const [fired, cancelled] = await Promise.allSettled([automations.fire(row!.id), rpc("check_back_cancel", { id: view!.id })]);
    const admitted = fired.status === "fulfilled" && (fired.value.decision as { action?: string } | undefined)?.action !== "reject";
    const status = (await rpc("check_backs_list", { threadId: conversation }) as { checkBacks: { status: string }[] }).checkBacks[0]!.status;
    if (admitted) { expect(cancelled.status).toBe("rejected"); expect(status).toBe("firing"); }
    else { expect(cancelled.status).toBe("fulfilled"); expect(status).toBe("cancelled"); }
  });

  it("#4 quiet needs the whole turn: a report earlier in the turn, or prose after routine_no_update, is a report", async () => {
    const { host, bot, rpc, automations, markRead } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id);
    const first = (await automations.fire(automationId)).thread.id;
    await automations.settle(first, { earlier: ["CI is red on main: 3 failing tests."], text: "[[no-update]]" });
    const second = (await automations.fire(automationId)).thread.id;
    await tool(host, "routine_no_update", { reason: "Nothing" }, second);
    await automations.settle(second, { text: "Actually, your flight moved to 6pm." });
    const { runs } = await rpc("routine_runs", { botId: bot.id, automationId }) as { runs: { status: string }[] };
    expect(runs.map((run) => run.status)).toEqual(["reported", "reported"]);
    expect(markRead).not.toHaveBeenCalled();
    expect(automations.pushes.map((push) => push.threadId)).toEqual([first, second]);
  });

  it("#5 a bot moved out of a paused section while the pause is still waiting on BB ends up running", async () => {
    const { host, bot, rpc, automations } = await setup();
    const routine = await createRoutine(rpc, bot.id);
    const section = await rpc("section_create", { name: "Night shift" }) as { id: string };
    await rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: section.id }] });
    const pauseHandler = host.pluginRpcHandlers.get("automations/automations_pause")!;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.pluginRpcHandlers.set("automations/automations_pause", async (input) => { await gate; return pauseHandler(input); });
    const pausing = rpc("pause_set", { scope: "section", targetId: section.id, paused: true });
    await vi.waitFor(() => expect(automations.calls.some((call) => call.method === "automations_get")).toBe(true));
    const moving = rpc("bots_reorder", { bots: [{ botId: bot.id, sectionId: null }] });
    release();
    await Promise.all([pausing, moving]);
    expect((await rpc("pause_state", null) as PauseState).pausedBotIds).toEqual([]);
    expect(automations.automations.get(routine.automationId)!.enabled).toBe(true);
    expect(host.store.routines.routines.get(routine.automationId)!.pausedByHold).toBe(false);
  });

  it("#6 pausing stops the bot's subagents too, and reports the threads it could not stop", async () => {
    const { host, bot, stop, conversation } = await setup();
    const worker = makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: conversation, status: "active", createdAt: Date.now() + 1 });
    const nested = makeThreadResponse({ id: "nested", projectId: "project", parentThreadId: "worker", status: "active", createdAt: Date.now() + 2 });
    host.threads.set(worker.id, worker); host.threads.set(nested.id, nested);
    stop.mockImplementation(async ({ threadId }: { threadId: string }) => { if (threadId === "nested") throw new Error("stop failed"); return { ok: true }; });
    const state = await host.harness.behavior.callRpc("pause_set", { scope: "bot", targetId: bot.id, paused: true }) as PauseState;
    expect(stop).toHaveBeenCalledWith({ threadId: "worker" });
    expect(stop).toHaveBeenCalledWith({ threadId: "nested" });
    expect(state.stopFailed).toEqual(["nested"]);
    expect(state.pausedBotIds).toEqual([bot.id]);
    await host.harness.behavior.callRpc("pause_set", { scope: "bot", targetId: bot.id, paused: false });
    const cli = await host.harness.behavior.runCli(["pause", "Atlas"]);
    expect(cli.stdout).toMatch(/Could not stop: nested/);
  });

  it("#7 Run now while a scheduled run is going joins it instead of leaving a phantom running row", async () => {
    const { bot, rpc, automations } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id);
    const { thread } = await automations.fire(automationId);
    const result = await rpc("routine_run_now", { botId: bot.id, automationId }) as { runKey: string; joined?: boolean };
    expect(result.joined).toBe(true);
    const { runs } = await rpc("routine_runs", { botId: bot.id, automationId }) as { runs: { runKey: string; status: string; threadId: string | null }[] };
    expect(runs).toEqual([expect.objectContaining({ status: "running", threadId: thread.id, runKey: result.runKey })]);
    await automations.settle(thread.id, { text: "Done" });
    // With nothing going, Run now starts a real run.
    expect(await rpc("routine_run_now", { botId: bot.id, automationId })).toMatchObject({ joined: false });
  });

  it("#8 a conversation routine shows inherited execution and follows the bot to its new thread after a harness switch", async () => {
    const { host, bot, rpc, automations, conversation } = await setup();
    const view = await createRoutine(rpc, bot.id, { target: "main", execution: undefined });
    expect(view.execution).toBeNull();
    host.threads.set(conversation, { ...host.threads.get(conversation)!, status: "idle", environmentId: "env", queuedMessageCount: 0 });
    host.timelines.set(conversation, [{ id: "m1", kind: "conversation", role: "user", text: "Plan the week", createdAt: 1, messageSeq: 1 }]);
    const { threadId } = await rpc("harness_switch", { sourceThreadId: conversation, execution: { providerId: "codex", model: "gpt", reasoningLevel: "medium" } }) as { threadId: string };
    expect(threadId).not.toBe(conversation);
    await vi.waitFor(() => expect(automations.automations.get(view.automationId)!.execution).toMatchObject({ targetThreadId: threadId, providerId: "codex" }));
  });

  it("#9 a fresh routine thread never becomes the bot's main conversation", async () => {
    const { host, rpc, automations } = await setup();
    const nova = await host.create("Nova");
    const { automationId } = await createRoutine(rpc, nova.id);
    const { thread } = await automations.fire(automationId);
    expect(host.store.owner(thread.id)).toBe(nova.id);
    expect((await rpc("routines_list", { botId: nova.id }) as { mainThreadId: string | null }).mainThreadId).toBeNull();
    await expect(createRoutine(rpc, nova.id, { target: "main" })).rejects.toThrow(/has no conversation yet/);
  });

  it("#11 the Quiet toggle rewrites only the footer, and an edit from a stale copy is refused", async () => {
    const { bot, rpc, automations } = await setup();
    const view = await createRoutine(rpc, bot.id);
    const before = structuredClone(automations.automations.get(view.automationId)!);
    const quietOff = await rpc("routine_set_quiet", { botId: bot.id, automationId: view.automationId, quietEnabled: false }) as RoutineView;
    const after = automations.automations.get(view.automationId)!;
    expect(quietOff.quietEnabled).toBe(false);
    expect(after.execution.prompt).toBe("Check the inbox.");
    expect({ ...after.execution, prompt: "" }).toEqual({ ...before.execution, prompt: "" });
    expect(after.trigger).toEqual(before.trigger);
    expect(after.name).toBe(before.name);
    // The editor was opened before the toggle: its save is refused rather than undoing the toggle.
    await expect(rpc("routine_update", { botId: bot.id, automationId: view.automationId, name: "Stale", prompt: "Old", trigger: DAILY, target: "fresh", execution: EXECUTION, quietEnabled: true, expectedRevision: view.revision }))
      .rejects.toThrow(/changed since you opened it/);
    expect(automations.automations.get(view.automationId)!.name).toBe("Morning sweep");
  });

  it("#12 one push owner: BB's own push covers a conversation at All; this plugin pushes at Needs input", async () => {
    const { bot, rpc, automations, conversation } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id, { target: "main" });
    await automations.fire(automationId);
    await automations.settle(conversation, { text: "Your 3pm moved." });
    expect(automations.pushes).toEqual([]);
    automations.levels.set(conversation, { level: "input-only" });
    await automations.fire(automationId);
    await automations.settle(conversation, { text: "Your 4pm moved." });
    expect(automations.pushes.map((push) => push.body)).toEqual(["Your 4pm moved."]);
    automations.levels.set(conversation, { level: "muted" });
    await automations.fire(automationId);
    await automations.settle(conversation, { text: "Your 5pm moved." });
    expect(automations.pushes).toHaveLength(1);
  });

  it("#12 a failure streak counts as alerted only once a push reached a device", async () => {
    const { bot, rpc, automations } = await setup();
    const { automationId } = await createRoutine(rpc, bot.id);
    automations.push.levelsAvailable = false; // the push plugin cannot say who owns it, so this plugin sends failures
    automations.push.channels = [];
    const fail = async () => { const { thread } = await automations.fire(automationId); await automations.settle(thread.id, { error: "Provider overloaded" }); };
    await fail();
    expect(automations.pushes).toEqual([]);
    automations.push.channels = ["mobile"];
    await fail();
    await fail();
    expect(automations.pushes.map((push) => push.body)).toEqual(["Routine failed: Provider overloaded"]);
  });
});
