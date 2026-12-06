// Pure rules for bot routines and check-backs (GrokBots v2 Wave 3). No I/O: the server and the
// Routines tab share them, and the tests pin them.
import { z } from "zod";
import type { RoutineView } from "../contract";

/**
 * A routine run that ends with exactly one of these, and nothing else, had nothing new.
 * OpenBot's `[[no-update]]`, OpenMausBot's `[SILENT]`, and a bare `{"quiet": true}`.
 * Prose that merely contains one ("Done. [[no-update]]") is a report, never quiet.
 */
const QUIET_SENTINELS: readonly string[] = ["[[no-update]]", "[SILENT]"];
const quietJson = z.strictObject({ quiet: z.literal(true) });

export function isQuietText(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (QUIET_SENTINELS.includes(trimmed)) return true;
  try {
    return quietJson.safeParse(JSON.parse(trimmed)).success;
  } catch {
    return false;
  }
}

export type QuietInput = {
  /** The routine opted in ("Quiet when nothing new"). */
  quietEnabled: boolean;
  /** Run now from the Routines tab or BB's panel: always reported, so the person sees the result. */
  manual: boolean;
  outcome: "completed" | "failed" | "cancelled" | "archived" | "deleted";
  /** routine_no_update was called during the run. */
  noUpdateCalled: boolean;
  lastAssistantText: string | null;
  /**
   * Every assistant message of the run's turn (BB's outline previews), or null when the turn could not be
   * read. BB's lastAssistantText is only the final item: an earlier report followed by a bare sentinel is a report.
   */
  turnTexts: readonly string[] | null;
  /** A question or approval is still open on the thread: someone has to look. */
  pendingInteraction: boolean;
};

const silent = (text: string | null | undefined) => (text?.trim() ?? "") === "" || isQuietText(text);

/**
 * Whether a settled routine run stays out of unread dots, previews and push notifications. Quiet needs
 * evidence across the whole turn: any prose that is not a bare sentinel, anywhere in the turn, and any
 * open question make it a report, even when routine_no_update was called.
 */
export function isQuietRun(input: QuietInput): boolean {
  if (!input.quietEnabled || input.manual || input.outcome !== "completed" || input.pendingInteraction) return false;
  if (input.turnTexts === null || !input.turnTexts.every(silent) || !silent(input.lastAssistantText)) return false;
  return input.noUpdateCalled || isQuietText(input.lastAssistantText) || input.turnTexts.some(isQuietText);
}

/** The line stored after the person's prompt when quiet is on. It is visible in BB's Automations panel too. */
export const QUIET_FOOTER_MARK = "[bb-bots quiet]";
const QUIET_FOOTER = `${QUIET_FOOTER_MARK} If nothing here needs Dhiyaan's attention, call routine_no_update with a one-line reason and end your turn with no other text (or reply with exactly [[no-update]]). Any other text makes the run a report.`;

export function withQuietFooter(prompt: string, quiet: boolean): string {
  const base = stripQuietFooter(prompt);
  return quiet ? `${base}\n\n${QUIET_FOOTER}` : base;
}

export function stripQuietFooter(prompt: string): string {
  const at = prompt.lastIndexOf(QUIET_FOOTER_MARK);
  return (at < 0 ? prompt : prompt.slice(0, at)).trimEnd();
}

export const ROUTINE_GUIDANCE = [
  "This turn is one of your scheduled routines, run by BB Automations. Do the routine's task with your usual tools.",
  "If there is nothing new or actionable for Dhiyaan, call routine_no_update({ reason }) with a one-line reason and end the turn with no other text. Any text you write, anywhere in the turn, is treated as a report and notifies him. Otherwise reply with a short report of what changed and what needs him.",
  "check_back is not available inside a routine run.",
].join("\n");

export const CHECK_BACK_GUIDANCE = "Use check_back({ when, note, condition? }) to follow up later in this same conversation (\"in 15m\", \"in 2h\", \"in 3d\", or an ISO-8601 time; 1 minute to 90 days ahead). Say in your reply that you will check back. When it fires you are woken here with your note.";

// ── check_back ──
const CHECK_BACK_MIN_MS = 60_000;
const CHECK_BACK_MAX_MS = 90 * 24 * 60 * 60_000;
export const CHECK_BACK_MAX_PER_THREAD = 10;
export const CHECK_BACK_MAX_PER_BOT = 50;

export const checkBackInputSchema = z.object({
  when: z.string().trim().min(1).max(64).describe('When to check back: relative ("in 15m", "in 2h", "in 3d") or an ISO-8601 time with a timezone offset ("2026-12-11T09:00:00-08:00"). 1 minute to 90 days ahead.'),
  note: z.string().trim().min(1).max(500).describe("What to check and why, in one or two sentences. You will see it when the check-back fires."),
  condition: z.string().trim().min(1).max(500).optional().describe("Optional: what has to be true to act (\"CI is green\"). Checked when it fires."),
}).strict();

const UNIT_MS: Partial<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const UNIT_ALIASES: Partial<Record<string, string>> = {
  s: "s", sec: "s", secs: "s", second: "s", seconds: "s",
  m: "m", min: "m", mins: "m", minute: "m", minutes: "m",
  h: "h", hr: "h", hrs: "h", hour: "h", hours: "h",
  d: "d", day: "d", days: "d",
  w: "w", wk: "w", wks: "w", week: "w", weeks: "w",
};
const RELATIVE = /^(?:in\s+)?(\d{1,6}(?:\.\d+)?)\s*([a-z]+)$/i;
// A date and a time, with Z or an offset: a bare local time would depend on the server's timezone.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The epoch ms a `when` names, checked against the 1-minute..90-day window. Throws a message the agent can act on. */
export function resolveCheckBackTime(when: string, now: number): number {
  const text = when.trim();
  let at: number;
  const relative = RELATIVE.exec(text);
  if (relative) {
    const [, amount = "", word = ""] = relative;
    const unit = UNIT_ALIASES[word.toLowerCase()];
    if (unit === undefined) throw new Error(`Unknown unit in "${when}". Use m, h, d or w, like "in 15m".`);
    at = now + Math.round(Number(amount) * (UNIT_MS[unit] ?? NaN));
  } else if (ISO.test(text)) {
    at = Date.parse(text);
    if (!Number.isFinite(at)) throw new Error(`"${when}" is not a valid ISO-8601 time.`);
  } else {
    throw new Error(`Could not read "${when}". Use "in 15m", "in 2h", "in 3d" or an ISO-8601 time with an offset, like "2026-12-11T09:00:00-08:00".`);
  }
  if (at - now < CHECK_BACK_MIN_MS) throw new Error("A check-back must be at least 1 minute ahead.");
  if (at - now > CHECK_BACK_MAX_MS) throw new Error("A check-back can be at most 90 days ahead.");
  return at;
}

export function checkBackPrompt(note: string, condition: string | undefined, createdAt: number, dueAt: number): string {
  return [
    `Check-back due ${new Date(dueAt).toISOString()} (you scheduled it at ${new Date(createdAt).toISOString()}): ${note}`,
    ...(condition === undefined ? [] : [`Act only if: ${condition}. If it is not true yet, say so in one line.`]),
    "Pick up from here in this conversation.",
  ].join("\n");
}

// ── Cadence presets (the Routines tab), all plain 5-field cron in an IANA timezone. ──
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export type Cadence =
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; time: string; day: number }
  | { kind: "monthly"; time: string; day: number | "last" }
  | { kind: "interval"; every: number; unit: "minutes" | "hours" }
  | { kind: "custom"; cron: string };

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** The cron for a cadence. "Last day of the month" is cron `L`, which BB 0.51.0's scheduler (cron-parser 5) accepts. */
export function cadenceCron(cadence: Cadence): string {
  if (cadence.kind === "interval") {
    const { every } = cadence;
    if (!Number.isInteger(every) || every < 1) throw new Error("Choose a whole interval.");
    if (cadence.unit === "minutes") {
      if (every < 5 || every > 59 || 60 % every !== 0) throw new Error("Minute intervals divide the hour: 5, 10, 15, 20 or 30.");
      return `*/${every} * * * *`;
    }
    if (every > 12 || 24 % every !== 0) throw new Error("Hour intervals divide the day: 1, 2, 3, 4, 6, 8 or 12.");
    return every === 1 ? "0 * * * *" : `0 */${every} * * *`;
  }
  if (cadence.kind === "custom") {
    const cron = cadence.cron.trim().replace(/\s+/g, " ");
    if (cron.split(" ").length !== 5) throw new Error("A custom schedule has exactly 5 fields: minute hour day-of-month month day-of-week.");
    return cron;
  }
  const time = TIME.exec(cadence.time);
  if (!time) throw new Error("Use a time like 09:00.");
  const at = `${Number(time[2])} ${Number(time[1])}`;
  switch (cadence.kind) {
    case "daily": return `${at} * * *`;
    case "weekdays": return `${at} * * 1-5`;
    case "weekly":
      if (!Number.isInteger(cadence.day) || cadence.day < 0 || cadence.day > 6) throw new Error("Choose a weekday.");
      return `${at} * * ${cadence.day}`;
    case "monthly":
      if (cadence.day === "last") return `${at} L * *`;
      if (!Number.isInteger(cadence.day) || cadence.day < 1 || cadence.day > 28) throw new Error("Choose a day from 1 to 28, or Last day.");
      return `${at} ${cadence.day} * *`;
  }
}

/** Recover the preset a cron came from, for editing; anything else is Custom. */
export function cadenceFromCron(cron: string): Cadence {
  const fields = /^(\d{1,2}) (\d{1,2}) (\S+) \* (\S+)$/.exec(cron.trim().split(/\s+/).join(" "));
  if (fields) {
    const [, m = "", h = "", dom = "", dow = ""] = fields;
    const time = `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
    if (dom === "*" && dow === "*") return { kind: "daily", time };
    if (dom === "*" && dow === "1-5") return { kind: "weekdays", time };
    if (dom === "*" && /^[0-6]$/.test(dow)) return { kind: "weekly", time, day: Number(dow) };
    if (dow === "*" && dom === "L") return { kind: "monthly", time, day: "last" };
    if (dow === "*" && /^\d{1,2}$/.test(dom) && Number(dom) >= 1 && Number(dom) <= 28) return { kind: "monthly", time, day: Number(dom) };
  }
  const minutes = /^\*\/(\d+) \* \* \* \*$/.exec(cron);
  if (minutes) return { kind: "interval", every: Number(minutes[1]), unit: "minutes" };
  if (cron === "0 * * * *") return { kind: "interval", every: 1, unit: "hours" };
  const hours = /^0 \*\/(\d+) \* \* \*$/.exec(cron);
  if (hours) return { kind: "interval", every: Number(hours[1]), unit: "hours" };
  return { kind: "custom", cron };
}

/** "Weekdays at 09:00", "Every 2 hours", "Last day of the month at 18:00". */
export function describeCadence(cadence: Cadence): string {
  switch (cadence.kind) {
    case "daily": return `Daily at ${cadence.time}`;
    case "weekdays": return `Weekdays at ${cadence.time}`;
    case "weekly": return `Every ${WEEKDAYS.find((_, index) => index === cadence.day) ?? "week"} at ${cadence.time}`;
    case "monthly": return cadence.day === "last" ? `Last day of the month at ${cadence.time}` : `Monthly on day ${cadence.day} at ${cadence.time}`;
    case "interval": return cadence.every === 1 ? `Every ${cadence.unit === "hours" ? "hour" : "minute"}` : `Every ${cadence.every} ${cadence.unit}`;
    case "custom": return `Cron ${cadence.cron}`;
  }
}

/** One status line for a routine row: "Checked 9:41 AM · nothing new", "Reported 2h ago", "Failed 3m ago". */
export function routineStatusLine(last: Pick<NonNullable<RoutineView["lastRun"]>, "status" | "at" | "manual"> | null, now: number, clock: (at: number) => string): string {
  if (!last) return "Not run yet";
  const delta = Math.max(0, now - last.at);
  const when = delta < 60_000 ? "just now" : delta < 3_600_000 ? `${Math.floor(delta / 60_000)}m ago` : delta < 6 * 3_600_000 ? `${Math.floor(delta / 3_600_000)}h ago` : clock(last.at);
  switch (last.status) {
    case "running": return "Running now";
    case "quiet": return `Checked ${when} · nothing new`;
    case "reported": return `${last.manual ? "Test run" : "Reported"} ${when}`;
    case "failed": return `Failed ${when}`;
    case "skipped": return `Skipped ${when}`;
  }
}

