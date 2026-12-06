// The recent-work brief (Wave 5): a short, deterministic block at the end of a bot's session-start instructions with
// what it has open and what recently landed, so a new conversation starts where the others left off. Pure: the
// server gathers the rows synchronously (bb.agents.configure is synchronous) and this decides the text.
//
// Deterministic on purpose: the same rows on the same day give the same bytes, so the provider's prompt cache keeps
// its prefix. Only absolute dates (never "5m ago"), stable sort keys, and fixed caps.
import type { Raise } from "./raises";
import type { Stage } from "./worker-board";

/** About 350 tokens at four characters a token. */
export const RECENT_WORK_MAX_CHARS = 1_400;
export const RECENT_WORK_MAX_LINES = 10;
export const RECENT_WORK_LINE_MAX_CHARS = 160;
/** Reviewed raises and closed workers older than this many days have left the brief. */
export const RECENT_WORK_DAYS = 7;
const LOG_LINES_MAX = 3;
export const RECENT_WORK_HEADING = "## Recent work (snapshot at session start)";

export interface RecentWorker { taskKey: string; stage: Stage; reason: string; prNumber: number | null; changedAt: number; closedAt: number | null }
export type RecentRaise = Pick<Raise, "id" | "taskKey" | "kind" | "summary" | "needed" | "raisedAt" | "clearedAt" | "reviewedAt" | "reviewOutcome" | "reviewNote">;
export interface RecentWorkInput {
  raises: readonly RecentRaise[];
  workers: readonly RecentWorker[];
  /** The newest work-log lines from other conversations, oldest first, as written ("- HH:MM · …"). */
  logLines: readonly { day: string; line: string }[];
  /** YYYY-MM-DD in the server's time zone; the only clock the brief reads. */
  today: string;
}

const dayOf = (at: number) => {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
function daysBefore(today: string, days: number) {
  const [year, month, day] = today.split("-").map(Number);
  return dayOf(new Date(year!, month! - 1, day! - days).getTime());
}
/** One line, no newlines or control characters, cut at a fixed width. */
function clip(text: string, max = RECENT_WORK_LINE_MAX_CHARS) {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
const byNewest = <T>(at: (item: T) => number, key: (item: T) => string) => (a: T, b: T) => at(b) - at(a) || key(a).localeCompare(key(b));

const OPEN_STAGE: Partial<Record<Stage, string>> = { working: "working", watching: "checks running", ready: "ready for review", holding: "holding", blocked: "blocked" };

/** The brief's lines, most urgent first: stuck, open workers, awaiting review, recent landings, then the log. */
export function recentWorkLines(input: RecentWorkInput): string[] {
  const since = daysBefore(input.today, RECENT_WORK_DAYS);
  const lines: string[] = [];
  const stuck = input.raises.filter((raise) => raise.kind === "stuck" && raise.clearedAt === null).sort(byNewest((raise) => raise.raisedAt, (raise) => raise.id));
  for (const raise of stuck) lines.push(`- Stuck ${raise.taskKey} since ${dayOf(raise.raisedAt)}: needs ${raise.needed ?? raise.summary}`);
  const open = input.workers.filter((worker) => worker.closedAt === null && OPEN_STAGE[worker.stage]).sort(byNewest((worker) => worker.changedAt, (worker) => worker.taskKey));
  for (const worker of open) lines.push(`- Worker on ${worker.taskKey}: ${OPEN_STAGE[worker.stage]}${worker.prNumber ? ` (PR #${worker.prNumber})` : ""}${worker.reason ? `, ${worker.reason}` : ""}`);
  const awaiting = input.raises.filter((raise) => raise.kind === "done" && raise.reviewedAt === null).sort(byNewest((raise) => raise.raisedAt, (raise) => raise.id));
  for (const raise of awaiting) lines.push(`- Done ${raise.taskKey} on ${dayOf(raise.raisedAt)}, awaiting review: ${raise.summary}`);
  const reviewed = input.raises.filter((raise) => raise.kind === "done" && raise.reviewedAt !== null && dayOf(raise.reviewedAt) >= since).sort(byNewest((raise) => raise.reviewedAt!, (raise) => raise.id));
  for (const raise of reviewed) {
    lines.push(raise.reviewOutcome === "sent_back"
      ? `- Sent back ${raise.taskKey} on ${dayOf(raise.reviewedAt!)}: ${raise.reviewNote ?? "see the review note"}`
      : `- Landed ${raise.taskKey} on ${dayOf(raise.reviewedAt!)}: ${raise.summary}`);
  }
  const landed = input.workers.filter((worker) => worker.closedAt !== null && worker.stage === "done" && dayOf(worker.closedAt) >= since
    && !reviewed.some((raise) => raise.taskKey === worker.taskKey)).sort(byNewest((worker) => worker.closedAt!, (worker) => worker.taskKey));
  for (const worker of landed) lines.push(`- Landed ${worker.taskKey} on ${dayOf(worker.closedAt!)}${worker.prNumber ? ` (PR #${worker.prNumber})` : ""}`);
  for (const { day, line } of input.logLines.slice(-LOG_LINES_MAX)) lines.push(`- Log ${day} ${line.replace(/^-\s*/, "")}`);
  return lines.map((line) => clip(line));
}

const moreLine = (count: number) => `- …and ${count} more (bb bots board; memory_read day=<date>).`;
const INTRO = "What you have open and what recently landed, across your conversations. Check the thread or task before acting on a line.";

/**
 * The brief as it goes into the instructions, or "" when there is nothing to say (the prompt then stays exactly as it
 * was). At most RECENT_WORK_MAX_LINES lines and RECENT_WORK_MAX_CHARS characters, the "more" line included.
 */
export function recentWorkBrief(input: RecentWorkInput): string {
  const lines = recentWorkLines(input);
  if (!lines.length) return "";
  const reserve = 1 + moreLine(lines.length).length;
  const kept: string[] = [];
  let size = RECENT_WORK_HEADING.length + 1 + INTRO.length;
  for (const [index, line] of lines.entries()) {
    const more = index < lines.length - 1;
    if (kept.length >= RECENT_WORK_MAX_LINES - (more ? 1 : 0)) break;
    if (size + 1 + line.length + (more ? reserve : 0) > RECENT_WORK_MAX_CHARS) break;
    kept.push(line);
    size += 1 + line.length;
  }
  if (kept.length < lines.length) kept.push(moreLine(lines.length - kept.length));
  return `${RECENT_WORK_HEADING}\n${INTRO}\n${kept.join("\n")}`;
}
