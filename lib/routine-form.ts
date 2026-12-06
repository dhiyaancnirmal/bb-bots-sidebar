// The Routines tab's form: presets to BB triggers and back, and the next runs a schedule makes.
import { CronExpressionParser } from "cron-parser";
import type { RoutineExecution, RoutineTarget, RoutineTrigger, RoutineView } from "../contract";
import { cadenceCron, cadenceFromCron, describeCadence, type Cadence } from "./routines";

export type Preset = "daily" | "weekdays" | "weekly" | "monthly" | "interval" | "custom" | "once";
export const PRESETS: readonly { id: Preset; label: string }[] = [
  { id: "daily", label: "Daily" }, { id: "weekdays", label: "Weekdays" }, { id: "weekly", label: "Weekly" }, { id: "monthly", label: "Monthly" },
  { id: "interval", label: "Interval" }, { id: "custom", label: "Custom cron" }, { id: "once", label: "One time" },
];

export type RoutineForm = {
  name: string; prompt: string; preset: Preset;
  time: string; weekday: number; monthDay: number | "last"; every: number; unit: "minutes" | "hours"; cron: string;
  /** A local date and time (datetime-local) for a one-time routine. */
  onceAt: string;
  timezone: string; target: RoutineTarget; projectId: string | null; execution: RoutineExecution | null; quietEnabled: boolean;
};

export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const pad = (value: number) => String(value).padStart(2, "0");
export function toLocalInput(at: number) {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function emptyForm(execution: RoutineExecution | null, now = Date.now()): RoutineForm {
  return {
    name: "", prompt: "", preset: "daily", time: "09:00", weekday: 1, monthDay: 1, every: 30, unit: "minutes", cron: "0 9 * * *",
    onceAt: toLocalInput(now + 3_600_000), timezone: localTimezone(), target: "fresh", projectId: null, execution, quietEnabled: true,
  };
}

export function formFromView(view: RoutineView, fallback: RoutineExecution | null, now = Date.now()): RoutineForm {
  const form = { ...emptyForm(view.execution ?? fallback, now), name: view.name, prompt: view.prompt, target: view.target, quietEnabled: view.quietEnabled };
  const projectId = view.target === "fresh" ? view.projectId : null;
  if (!view.trigger) return { ...form, projectId };
  if (view.trigger.triggerType === "once") return { ...form, projectId, preset: "once", onceAt: toLocalInput(view.trigger.runAt) };
  const cadence = cadenceFromCron(view.trigger.cron, view.lastDay);
  const base = { ...form, projectId, timezone: view.trigger.timezone, cron: view.trigger.cron };
  switch (cadence.kind) {
    case "daily": case "weekdays": return { ...base, preset: cadence.kind, time: cadence.time };
    case "weekly": return { ...base, preset: "weekly", time: cadence.time, weekday: cadence.day };
    case "monthly": return { ...base, preset: "monthly", time: cadence.time, monthDay: cadence.day };
    case "interval": return { ...base, preset: "interval", every: cadence.every, unit: cadence.unit };
    case "custom": return { ...base, preset: "custom" };
  }
}

export function cadenceOf(form: RoutineForm): Cadence {
  switch (form.preset) {
    case "daily": case "weekdays": return { kind: form.preset, time: form.time };
    case "weekly": return { kind: "weekly", time: form.time, day: form.weekday };
    case "monthly": return { kind: "monthly", time: form.time, day: form.monthDay };
    case "interval": return { kind: "interval", every: form.every, unit: form.unit };
    case "custom": return { kind: "custom", cron: form.cron };
    case "once": return { kind: "once", at: form.onceAt };
  }
}

/** The trigger BB stores. Throws a message for the form when a field is out of range. */
export function triggerOf(form: RoutineForm, now = Date.now()): { trigger: RoutineTrigger; lastDay: boolean } {
  if (form.preset === "once") {
    const runAt = new Date(form.onceAt).getTime();
    if (!Number.isFinite(runAt)) throw new Error("Choose a date and time.");
    if (runAt <= now + 60_000) throw new Error("A one-time routine has to be at least a minute from now.");
    return { trigger: { triggerType: "once", runAt }, lastDay: false };
  }
  const cadence = cadenceOf(form) as Exclude<Cadence, { kind: "once" }>;
  const cron = cadenceCron(cadence);
  if (!isTimezone(form.timezone)) throw new Error("Choose a timezone like America/New_York.");
  nextRuns({ triggerType: "schedule", cron, timezone: form.timezone }, false, now, 1);
  return { trigger: { triggerType: "schedule", cron, timezone: form.timezone }, lastDay: cadence.kind === "monthly" && cadence.day === "last" };
}

export function isTimezone(value: string) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return Boolean(value); } catch { return false; }
}

const dayInZone = (at: number, timezone: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, day: "numeric" }).format(at));

/**
 * The next `count` times a trigger fires after `now`. "Last day" (cron 28–31) keeps only the days whose
 * next day is the 1st, as the routine itself does. Throws for a cron BB would refuse.
 */
export function nextRuns(trigger: RoutineTrigger, lastDay: boolean, now: number, count = 3): number[] {
  if (trigger.triggerType === "once") return trigger.runAt > now ? [trigger.runAt] : [];
  let expression;
  try { expression = CronExpressionParser.parse(trigger.cron, { tz: trigger.timezone, currentDate: new Date(now) }); }
  catch { throw new Error("That cron does not parse. Use 5 fields: minute hour day-of-month month day-of-week."); }
  const runs: number[] = [];
  for (let guard = 0; runs.length < count && guard < 400; guard++) {
    const at = expression.next().getTime();
    if (!lastDay || dayInZone(at + 86_400_000, trigger.timezone) === 1) runs.push(at);
  }
  return runs;
}

/** "Daily at 09:00", or "One time" for a once trigger. */
export function triggerLabel(trigger: RoutineTrigger | null, lastDay: boolean) {
  if (!trigger) return "Schedule unavailable";
  if (trigger.triggerType === "once") return "One time";
  return describeCadence(cadenceFromCron(trigger.cron, lastDay));
}

/** Short run times for a row: "Mon 9:00 AM" this week, "Dec 18, 9:00 AM" further out. */
export function runTime(at: number, now: number, timezone?: string) {
  const sameWeek = at - now < 6 * 86_400_000;
  return new Intl.DateTimeFormat(undefined, { ...(sameWeek ? { weekday: "short" } : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit", ...(timezone ? { timeZone: timezone } : {}) }).format(at);
}
