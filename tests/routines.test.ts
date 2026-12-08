// The pure Wave 3 rules: quiet detection, check_back times, cadence presets and status lines.
import { describe, expect, it } from "vitest";
import { cadenceCron, cadenceFromCron, checkBackInputSchema, describeCadence, isQuietRun, isQuietText, resolveCheckBackTime, routineStatusLine, stripQuietFooter, withQuietFooter, type QuietInput } from "../lib/routines";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const base: QuietInput = { quietEnabled: true, manual: false, outcome: "completed", noUpdateCalled: false, lastAssistantText: "[[no-update]]", turnTexts: ["[[no-update]]"], pendingInteraction: false };

describe("quiet detection", () => {
  it("accepts only a bare sentinel or exactly {\"quiet\": true}", () => {
    for (const text of ["[[no-update]]", "  [SILENT]\n", "{\"quiet\": true}", "{ \"quiet\" : true }"]) expect(isQuietText(text), text).toBe(true);
    for (const text of ["Done. [[no-update]]", "[[no-update]] but CI failed", "[silent]", "{\"quiet\": true, \"note\": \"x\"}", "{\"quiet\": \"true\"}", "[{\"quiet\": true}]", "", null, undefined]) expect(isQuietText(text), String(text)).toBe(false);
  });
  it("is quiet only for an opted-in, scheduled, completed run with nothing pending", () => {
    expect(isQuietRun(base)).toBe(true);
    expect(isQuietRun({ ...base, lastAssistantText: "", turnTexts: [], noUpdateCalled: true })).toBe(true);
    expect(isQuietRun({ ...base, quietEnabled: false })).toBe(false);
    expect(isQuietRun({ ...base, manual: true })).toBe(false);
    expect(isQuietRun({ ...base, outcome: "failed" })).toBe(false);
    expect(isQuietRun({ ...base, outcome: "cancelled" })).toBe(false);
    expect(isQuietRun({ ...base, pendingInteraction: true })).toBe(false);
    expect(isQuietRun({ ...base, lastAssistantText: "Found two things" })).toBe(false);
  });
  it("needs quiet evidence across the whole turn: any report in it wins over the sentinel or routine_no_update", () => {
    // An actionable report earlier in the turn, then the sentinel at the end.
    expect(isQuietRun({ ...base, turnTexts: ["CI is red on main: 3 failing tests.", "[[no-update]]"] })).toBe(false);
    // routine_no_update was called, but the run still wrote prose.
    expect(isQuietRun({ ...base, noUpdateCalled: true, lastAssistantText: "Found two things", turnTexts: ["Found two things"] })).toBe(false);
    expect(isQuietRun({ ...base, noUpdateCalled: true, lastAssistantText: "", turnTexts: ["Checking the inbox", ""] })).toBe(false);
    // An unreadable turn is never quiet.
    expect(isQuietRun({ ...base, turnTexts: null })).toBe(false);
    expect(isQuietRun({ ...base, turnTexts: ["[[no-update]]", "[[no-update]]"] })).toBe(true);
    expect(isQuietRun({ ...base, noUpdateCalled: true, turnTexts: [""], lastAssistantText: "", pendingInteraction: true })).toBe(false);
  });
  it("adds the quiet footer once and strips it for editing", () => {
    const once = withQuietFooter("Check the inbox.", true);
    expect(withQuietFooter(once, true)).toBe(once);
    expect(stripQuietFooter(once)).toBe("Check the inbox.");
    expect(withQuietFooter(once, false)).toBe("Check the inbox.");
  });
});

describe("check_back times", () => {
  it("reads relative times and ISO with an offset, 1 minute to 90 days ahead", () => {
    expect(resolveCheckBackTime("in 15m", NOW)).toBe(NOW + 15 * 60_000);
    expect(resolveCheckBackTime("2h", NOW)).toBe(NOW + 2 * 3_600_000);
    expect(resolveCheckBackTime("in 1.5 hours", NOW)).toBe(NOW + 90 * 60_000);
    expect(resolveCheckBackTime("in 90d", NOW)).toBe(NOW + 90 * 86_400_000);
    expect(resolveCheckBackTime("2026-12-11T09:00:00-08:00", NOW)).toBe(Date.parse("2026-12-11T17:00:00Z"));
    expect(() => resolveCheckBackTime("in 59s", NOW)).toThrow(/at least 1 minute/);
    expect(() => resolveCheckBackTime("in 13w", NOW)).toThrow(/at most 90 days/);
    expect(() => resolveCheckBackTime("2026-12-11T09:00:00", NOW)).toThrow(/offset/);
    expect(() => resolveCheckBackTime("in 3 fortnights", NOW)).toThrow(/Unknown unit/);
    expect(() => resolveCheckBackTime("in 5 constructor", NOW)).toThrow(/Unknown unit/);
    expect(() => resolveCheckBackTime("in 5 toString", NOW)).toThrow(/Unknown unit/);
    expect(() => resolveCheckBackTime("next tuesday", NOW)).toThrow(/Could not read/);
  });
  it("bounds the tool input", () => {
    expect(checkBackInputSchema.safeParse({ when: "in 1h", note: "x" }).success).toBe(true);
    expect(checkBackInputSchema.safeParse({ when: "in 1h", note: "" }).success).toBe(false);
    expect(checkBackInputSchema.safeParse({ when: "in 1h", note: "x".repeat(501) }).success).toBe(false);
    expect(checkBackInputSchema.safeParse({ when: "x".repeat(65), note: "x" }).success).toBe(false);
  });
});

describe("cadence presets", () => {
  it("round-trips every preset through cron", () => {
    for (const cadence of [
      { kind: "daily", time: "09:00" }, { kind: "weekdays", time: "07:30" }, { kind: "weekly", time: "18:05", day: 5 },
      { kind: "monthly", time: "08:00", day: 1 }, { kind: "monthly", time: "08:00", day: "last" },
      { kind: "interval", every: 15, unit: "minutes" }, { kind: "interval", every: 1, unit: "hours" }, { kind: "interval", every: 6, unit: "hours" },
      { kind: "custom", cron: "0 9 1,15 * *" },
    ] as const) expect(cadenceFromCron(cadenceCron(cadence))).toEqual(cadence);
    // BB's cron (cron-parser) reads L, so the trigger itself runs only on the last day.
    expect(cadenceCron({ kind: "monthly", time: "08:00", day: "last" })).toBe("0 8 L * *");
  });
  it("refuses cadences BB's cron would run unevenly", () => {
    expect(() => cadenceCron({ kind: "interval", every: 7, unit: "minutes" })).toThrow(/divide the hour/);
    expect(() => cadenceCron({ kind: "interval", every: 5, unit: "hours" })).toThrow(/divide the day/);
    expect(() => cadenceCron({ kind: "monthly", time: "08:00", day: 30 })).toThrow(/Last day/);
    expect(() => cadenceCron({ kind: "custom", cron: "0 9 * *" })).toThrow(/5 fields/);
    expect(() => cadenceCron({ kind: "daily", time: "25:00" })).toThrow(/09:00/);
  });
  it("describes cadences and last runs in plain words", () => {
    expect(describeCadence({ kind: "weekly", time: "09:00", day: 1 })).toBe("Every Mon at 09:00");
    expect(describeCadence({ kind: "interval", every: 1, unit: "hours" })).toBe("Every hour");
    const clock = () => "9:41 AM";
    expect(routineStatusLine(null, NOW, clock)).toBe("Not run yet");
    expect(routineStatusLine({ status: "quiet", at: NOW - 8 * 3_600_000, manual: false }, NOW, clock)).toBe("Checked 9:41 AM · nothing new");
    expect(routineStatusLine({ status: "reported", at: NOW - 2 * 3_600_000, manual: false }, NOW, clock)).toBe("Reported 2h ago");
    expect(routineStatusLine({ status: "reported", at: NOW - 30_000, manual: true }, NOW, clock)).toBe("Test run just now");
  });
});

describe("routine form", async () => {
  const { emptyForm, formFromView, nextRuns, triggerOf } = await import("../lib/routine-form");
  const execution = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "accept-edits" } as const;
  it("turns presets into BB triggers and back", () => {
    const form = { ...emptyForm(execution, NOW), preset: "monthly" as const, monthDay: "last" as const, time: "18:00", timezone: "UTC" };
    const trigger = triggerOf(form, NOW);
    expect(trigger).toEqual({ triggerType: "schedule", cron: "0 18 L * *", timezone: "UTC" });
    const back = formFromView({ automationId: "a", name: "x", prompt: "y", enabled: true, pausedByHold: false, quietEnabled: true, trigger, target: "fresh", projectId: "personal", targetThreadId: null, execution, nextRunAt: null, lastRun: null, lastError: null, problem: null, revision: 1 }, null, NOW);
    expect(back).toMatchObject({ preset: "monthly", monthDay: "last", time: "18:00", timezone: "UTC" });
    expect(() => triggerOf({ ...form, preset: "custom", cron: "61 * * * *" }, NOW)).toThrow(/does not parse/);
    expect(() => triggerOf({ ...form, preset: "daily", timezone: "Mars/Olympus" }, NOW)).toThrow(/timezone/);
    expect(() => triggerOf({ ...form, preset: "once", onceAt: "2020-01-01T09:00" }, NOW)).toThrow(/a minute from now/);
  });
  it("lists the next runs in the routine's timezone, with L as the real last day", () => {
    expect(nextRuns({ triggerType: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" }, NOW, 3)).toEqual([Date.UTC(2026, 11, 7, 9), Date.UTC(2026, 11, 8, 9), Date.UTC(2026, 11, 9, 9)]);
    expect(nextRuns({ triggerType: "schedule", cron: "0 9 * * *", timezone: "America/New_York" }, NOW, 1)).toEqual([Date.UTC(2026, 11, 6, 14)]);
    expect(nextRuns({ triggerType: "schedule", cron: "0 18 L * *", timezone: "UTC" }, NOW, 3)).toEqual([Date.UTC(2026, 11, 31, 18), Date.UTC(2027, 0, 31, 18), Date.UTC(2027, 1, 28, 18)]);
  });
});

describe("pause menu", async () => {
  const { botPauseActions, everyBotAction, pauseReason } = await import("../lib/pause-view");
  const state = (holds: { kind: "bot" | "routines" | "section" | "all"; targetId: string }[]) => ({ holds: holds.map((hold) => ({ ...hold, pausedAt: 1 })), pausedBotIds: [], routinesPausedBotIds: [] });
  it("names the hold that pauses a bot and only offers Resume for its own", () => {
    expect(pauseReason(state([{ kind: "all", targetId: "*" }, { kind: "bot", targetId: "b" }]), "b", "s")).toBe("bot");
    expect(botPauseActions(state([{ kind: "section", targetId: "s" }]), "b", "s").map((action) => [action.label, Boolean(action.disabled)])).toEqual([["Paused with its section", true]]);
    expect(botPauseActions(state([{ kind: "routines", targetId: "b" }]), "b", null).map((action) => action.label)).toEqual(["Pause bot", "Resume routines"]);
    expect(everyBotAction(state([{ kind: "all", targetId: "*" }]))).toMatchObject({ label: "Resume every bot", paused: false });
  });
});
