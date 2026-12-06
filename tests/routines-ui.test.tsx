// @vitest-environment jsdom
// Wave 3 UI: pause controls in the sidebar and editor, the Routines tab, and the check-back line.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { bot, personalProjectId, thread } from "./fixtures";
import type { CheckBackView, PauseState, RoutineView } from "../contract";
import { CheckBackLine } from "../components/check-back-line";
import { RoutinesPanel } from "../components/routines-panel";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); vi.useRealTimers(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const section = { id: "sec", name: "Night shift", order: 0 };
async function mountSidebar(pause: PauseState, extra: Record<string, unknown> = {}) {
  const calls: unknown[] = [];
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: [{ id: "project", name: "Project", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [thread("main", 1000)] },
    rpc: {
      bots_list: () => ({ personalProjectId, bots: [{ ...bot, sectionId: "sec" }], hosts: [{ id: "host", name: "Local", connected: true }], sections: [section], projects: [{ id: "project", name: "Project" }], threadBindings: [{ threadId: "main", botId: bot.id }], warnings: [], pause }),
      pause_set: (input: unknown) => { calls.push(input); return pause; },
      ...extra,
    } as never,
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return { slot, calls };
}

it("a paused bot sleeps, says Paused, and offers Resume; its section's menu pauses the section", async () => {
  const { slot, calls } = await mountSidebar({ holds: [{ kind: "bot", targetId: bot.id, pausedAt: 1 }], pausedBotIds: [bot.id], routinesPausedBotIds: [bot.id] });
  const row = await slot.findByRole("button", { name: /^Test bot/ });
  expect(row.getAttribute("aria-label")).toMatch(/\. Paused$/);
  expect(within(row).getByText("Paused")).toBeTruthy();
  expect(row.querySelector("[data-state='asleep'], [data-expression='somnolent']")).not.toBeNull();
  fireEvent.contextMenu(row);
  fireEvent.click(await slot.findByRole("menuitem", { name: "Resume bot" }));
  await waitFor(() => expect(calls).toEqual([{ scope: "bot", targetId: bot.id, paused: false }]));
  fireEvent.contextMenu(slot.getByRole("button", { name: /^Night shift/ }));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Pause section" }));
  await waitFor(() => expect(calls).toContainEqual({ scope: "section", targetId: "sec", paused: true }));
});

it("a bot held by its section says so instead of offering Resume, and the section head shows Paused", async () => {
  const { slot } = await mountSidebar({ holds: [{ kind: "section", targetId: "sec", pausedAt: 1 }], pausedBotIds: [bot.id], routinesPausedBotIds: [bot.id] });
  expect(within(slot.getByRole("button", { name: /^Night shift/ })).getByText("Paused")).toBeTruthy();
  fireEvent.contextMenu(await slot.findByRole("button", { name: /^Test bot/ }));
  const item = await slot.findByRole("menuitem", { name: "Paused with its section" });
  expect(item.getAttribute("aria-disabled")).toBe("true");
  expect(slot.queryByRole("menuitem", { name: "Resume bot" })).toBeNull();
  expect(slot.queryByRole("menuitem", { name: "Pause routines" })).toBeNull();
});

it("an active bot offers Pause bot, Pause routines and, under More, Pause every bot", async () => {
  const { slot, calls } = await mountSidebar({ holds: [], pausedBotIds: [], routinesPausedBotIds: [] });
  const row = await slot.findByRole("button", { name: /^Test bot/ });
  expect(within(row).queryByText("Paused")).toBeNull();
  fireEvent.contextMenu(row);
  expect(await slot.findByRole("menuitem", { name: "Pause bot" })).toBeTruthy();
  fireEvent.click(slot.getByRole("menuitem", { name: "Pause routines" }));
  await waitFor(() => expect(calls).toEqual([{ scope: "routines", targetId: bot.id, paused: true }]));
});

const routine = (overrides: Partial<RoutineView> = {}): RoutineView => ({
  automationId: "auto_1", name: "Morning sweep", prompt: "Check the inbox.", enabled: true, pausedByHold: false, quietEnabled: true,
  trigger: { triggerType: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" }, target: "fresh", projectId: personalProjectId, targetThreadId: null,
  execution: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "accept-edits" },
  nextRunAt: null, lastRun: { status: "quiet", at: Date.UTC(2026, 11, 7, 9), manual: false, threadId: "run-1", summary: "Inbox empty" }, lastError: null, problem: null, revision: 1, ...overrides,
});

function mountRoutines(list: { available: boolean; reason: string | null; routines: RoutineView[] }, paused: "bot" | "routines" | null = null, rpc: Record<string, (input: never) => unknown> = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const record = (method: string, result: unknown) => (input: unknown) => { calls.push({ method, input }); return result; };
  const onResume = vi.fn();
  const slot = renderSlot({ component: RoutinesPanel }, { bot, hostId: "host", projects: [{ id: "project", name: "Project" }], routinesPaused: paused, onResumeRoutines: onResume }, {
    rpc: {
      routines_list: () => ({ ...list, mainThreadId: "main", defaults: routine().execution }),
      routine_run_now: record("routine_run_now", { runKey: "rrun_1" }),
      routine_set_enabled: record("routine_set_enabled", routine({ enabled: false })),
      routine_update: record("routine_update", routine()),
      routine_set_quiet: record("routine_set_quiet", routine({ quietEnabled: false })),
      routine_runs: record("routine_runs", { runs: [{ runKey: "rrun_1", status: "quiet", quiet: true, manual: false, threadId: "run-1", summary: "Inbox empty", startedAt: Date.UTC(2026, 11, 7, 9), finishedAt: Date.UTC(2026, 11, 7, 9, 1) }] }),
      ...rpc,
    } as never,
  });
  return { slot, calls, onResume };
}

it("lists a routine with its cadence, timezone, next three runs, last run and actions", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 8, 12) });
  const { slot, calls } = mountRoutines({ available: true, reason: null, routines: [routine()] });
  const row = (await slot.findByText("Morning sweep")).closest("li")!;
  expect(within(row).getByText(/Weekdays at 09:00/)).toBeTruthy();
  expect(within(row).getByText("UTC")).toBeTruthy();
  expect(within(row).getByText("Next").parentElement!.textContent!.split("·")).toHaveLength(3);
  expect(within(row).getByText(/Checked .* · nothing new/)).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "Run now" }));
  await waitFor(() => expect(calls).toContainEqual({ method: "routine_run_now", input: { botId: bot.id, automationId: "auto_1" } }));
  fireEvent.click(within(row).getByRole("button", { name: "Pause" }));
  await waitFor(() => expect(calls).toContainEqual({ method: "routine_set_enabled", input: { botId: bot.id, automationId: "auto_1", enabled: false } }));
  fireEvent.click(within(row).getByRole("checkbox", { name: /Quiet when nothing new/ }));
  // The Quiet toggle sends only the toggle, never a full copy of the routine (#11).
  await waitFor(() => expect(calls).toContainEqual({ method: "routine_set_quiet", input: { botId: bot.id, automationId: "auto_1", quietEnabled: false } }));
  expect(calls.some((call) => call.method === "routine_update")).toBe(false);
  fireEvent.click(within(row).getByRole("button", { name: "History" }));
  expect(await within(row).findByText("Nothing new")).toBeTruthy();
});

it("says when Run now joined a run that was already going instead of starting one", async () => {
  const { slot } = mountRoutines({ available: true, reason: null, routines: [routine()] }, null, { routine_run_now: () => ({ runKey: "rrun_existing", joined: true }) });
  fireEvent.click(await slot.findByRole("button", { name: "Run now" }));
  expect(await slot.findByText(/already running; it was not started again/)).toBeTruthy();
});

it("drops a routines list that comes back after a newer one", async () => {
  let resolveSlow: (value: unknown) => void = () => {};
  let calls = 0;
  const list = (name: string) => ({ available: true, reason: null, routines: [routine({ name })], mainThreadId: "main", defaults: null });
  const { slot } = mountRoutines({ available: true, reason: null, routines: [] }, null, {
    // 1: the first load. 2: a refresh that BB answers slowly with what was true then. 3: a newer refresh.
    routines_list: () => { calls++; return calls === 2 ? new Promise((resolve) => { resolveSlow = resolve; }) : list(calls === 1 ? "First" : "Fresh copy"); },
  });
  expect(await slot.findByText("First")).toBeTruthy();
  await slot.behavior.emitRealtime("project-bots-changed", {});
  await waitFor(() => expect(calls).toBe(2));
  await slot.behavior.emitRealtime("project-bots-changed", {});
  expect(await slot.findByText("Fresh copy")).toBeTruthy();
  resolveSlow(list("Stale copy"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.queryByText("Stale copy")).toBeNull();
  expect(slot.getByText("Fresh copy")).toBeTruthy();
});

it("shows a conversation routine as running on the conversation's harness, with no model picker, and saves no execution", async () => {
  const main = routine({ target: "main", targetThreadId: "main", execution: null, revision: 42 });
  const { slot, calls } = mountRoutines({ available: true, reason: null, routines: [main] });
  fireEvent.click(await slot.findByRole("button", { name: "Edit" }));
  expect(await screen.findByText("Runs with the conversation's current harness and model")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save routine" }));
  await waitFor(() => expect(calls.find((call) => call.method === "routine_update")).toBeTruthy());
  const input = calls.find((call) => call.method === "routine_update")!.input as Record<string, unknown>;
  expect(input).toMatchObject({ automationId: "auto_1", target: "main", expectedRevision: 42 });
  expect(input).not.toHaveProperty("execution");
});

it("shows why routines cannot run: Automations off, or paused routines with a Resume", async () => {
  const off = mountRoutines({ available: false, reason: "BB's Automations plugin is turned off.", routines: [] });
  expect(await off.slot.findByText("BB's Automations plugin is turned off.")).toBeTruthy();
  expect((off.slot.getByRole("button", { name: "New routine" }) as HTMLButtonElement).disabled).toBe(true);
  cleanup();
  const held = mountRoutines({ available: true, reason: null, routines: [routine({ enabled: false, pausedByHold: true })] }, "routines");
  expect(await held.slot.findByText("Held by pause")).toBeTruthy();
  fireEvent.click(held.slot.getByRole("button", { name: "Resume routines" }));
  expect(held.onResume).toHaveBeenCalled();
});

const reply = { id: "msg-reply", threadId: "conv", role: "assistant" as const, messageSeq: 2, createdAt: 1, turnId: null };
const checkBack = (status: CheckBackView["status"]): CheckBackView => ({ id: "cb_1", botId: bot.id, threadId: "conv", messageId: "msg-reply", dueAt: Date.now() + 3_600_000, note: "See if CI is green", status, finishedAt: null });

it("is registered above messages and shows a pending check-back with a working Cancel", async () => {
  expect(app.messageMetadata.map((entry) => [entry.id, entry.placement])).toContainEqual(["check-back", "above"]);
  let rows = [checkBack("pending")];
  const slot = renderSlot({ component: CheckBackLine }, { message: reply }, {
    rpc: { check_backs_list: () => ({ checkBacks: rows }), check_back_cancel: () => { rows = [checkBack("cancelled")]; return rows[0]; } } as never,
  });
  expect(await screen.findByText(/Will check back/)).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: /Cancel the check-back/ }));
  expect(await screen.findByText(/cancelled/)).toBeTruthy();
});

it("shows nothing on other messages, and Checked back once it fired", async () => {
  renderSlot({ component: CheckBackLine }, { message: { ...reply, threadId: "conv2", id: "other" } }, { rpc: { check_backs_list: () => ({ checkBacks: [{ ...checkBack("done"), threadId: "conv2" }] }) } as never });
  renderSlot({ component: CheckBackLine }, { message: { ...reply, threadId: "conv2" } }, { rpc: { check_backs_list: () => ({ checkBacks: [{ ...checkBack("done"), threadId: "conv2" }] }) } as never });
  expect(await screen.findAllByText(/Checked back/)).toHaveLength(1);
});
