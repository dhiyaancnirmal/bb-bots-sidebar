// The Team panel's work board (Wave 5): the worker board's stages (BOT-36) and the bots' raises (BOT-48) in one calm
// vocabulary. Pure; the server reads the rows and thread titles. Nothing here writes or sends.
import type { TeamItemView } from "../contract";
import type { Raise } from "./raises";
import { stageLabel, type Stage } from "./worker-board";

type TeamStatus = TeamItemView["status"];
type TeamItem = Omit<TeamItemView, "botName" | "title" | "available">;
const STATUS_ORDER: readonly TeamStatus[] = ["needs-you", "working", "in-review", "done", "stopped"];
/** Closed workers and reviewed raises stay on the board this long. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
/** Each status group shows at most this many rows, so one busy group never pushes the others off the board. */
export const TEAM_GROUP_MAX = 20;

export type TeamWorkerRow = { taskId: string; threadId: string; taskKey: string; stage: Stage; ticks: number; reason: string; prNumber: number | null; leadThreadId: string | null; changedAt: number; closedAt: number | null };

const WORKER_STATUS: Record<Stage, TeamStatus> = { blocked: "needs-you", holding: "needs-you", ready: "needs-you", working: "working", watching: "working", done: "done", cancelled: "stopped" };
/** A finished task's place on the board: waiting for review, sent back, or accepted. */
const DONE_LABEL = { "in-review": "Awaiting review", working: "Sent back", done: "Accepted" } as const;

/** The board's items, each status group capped at TEAM_GROUP_MAX; `hidden` counts the rows past the cap. */
export function teamBoard(input: { workers: readonly TeamWorkerRow[]; raises: readonly Raise[]; leadBot: (threadId: string) => string | null; now: number }) {
  const since = input.now - RECENT_MS;
  const items: TeamItem[] = input.workers.filter((row) => row.closedAt === null || row.closedAt >= since).map((row) => ({
    id: `worker:${row.taskId}:${row.threadId}`, source: "worker", status: WORKER_STATUS[row.stage], taskKey: row.taskKey, threadId: row.threadId,
    botId: row.leadThreadId === null ? null : input.leadBot(row.leadThreadId), label: stageLabel(row), detail: row.reason, prNumber: row.prNumber,
    at: row.closedAt ?? row.changedAt,
  }));
  for (const raise of input.raises) {
    const shared = { id: `raise:${raise.id}`, source: "raise", taskKey: raise.taskKey, threadId: raise.threadId, botId: raise.botId, prNumber: null } as const;
    if (raise.kind === "stuck" && raise.clearedAt === null) {
      items.push({ ...shared, status: "needs-you", label: "Stuck", detail: raise.needed ?? raise.summary, at: raise.raisedAt });
    } else if (raise.kind === "done" && (raise.reviewedAt === null || raise.reviewedAt >= since)) {
      const status = raise.reviewedAt === null ? "in-review" : raise.reviewOutcome === "sent_back" ? "working" : "done";
      items.push({ ...shared, status, label: DONE_LABEL[status], detail: raise.reviewOutcome === "sent_back" ? raise.reviewNote ?? raise.summary : raise.summary, at: raise.reviewedAt ?? raise.raisedAt });
    }
  }
  const rank = (status: TeamStatus) => STATUS_ORDER.indexOf(status);
  items.sort((a, b) => {
    const byStatus = rank(a.status) - rank(b.status);
    const byAt = b.at - a.at;
    return byStatus !== 0 ? byStatus : byAt !== 0 ? byAt : a.id.localeCompare(b.id);
  });
  const shown = new Map<TeamStatus, number>();
  const hidden: Partial<Record<TeamStatus, number>> = {};
  const kept = items.filter((item) => {
    const count = shown.get(item.status) ?? 0;
    shown.set(item.status, count + 1);
    if (count < TEAM_GROUP_MAX) return true;
    hidden[item.status] = (hidden[item.status] ?? 0) + 1;
    return false;
  });
  return { items: kept, hidden };
}
