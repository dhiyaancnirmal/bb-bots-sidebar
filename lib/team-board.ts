// The Team panel's work board (Wave 5): the worker board's stages (BOT-36) and the bots' raises (BOT-48) in one calm
// vocabulary. Pure; the server reads the rows and thread titles. Nothing here writes or sends.
import type { Raise } from "./raises";
import { stageLabel, type Stage } from "./worker-board";

export type TeamStatus = "needs-you" | "working" | "in-review" | "done" | "stopped";
export const TEAM_STATUS_ORDER: readonly TeamStatus[] = ["needs-you", "working", "in-review", "done", "stopped"];
/** Closed workers and reviewed raises stay on the board this long. */
export const TEAM_RECENT_MS = 7 * 24 * 60 * 60 * 1000;
/** Each status group shows at most this many rows, so one busy group never pushes the others off the board. */
export const TEAM_GROUP_MAX = 20;

export interface TeamWorkerRow { taskId: string; threadId: string; taskKey: string; stage: Stage; ticks: number; reason: string; prNumber: number | null; leadThreadId: string | null; changedAt: number; closedAt: number | null }
export interface TeamItem {
  id: string;
  source: "worker" | "raise";
  status: TeamStatus;
  taskKey: string;
  /** The thread to open: the worker, or the conversation that raised it. */
  threadId: string;
  botId: string | null;
  label: string;
  detail: string;
  prNumber: number | null;
  at: number;
}

const WORKER_STATUS: Record<Stage, TeamStatus> = { blocked: "needs-you", holding: "needs-you", ready: "needs-you", working: "working", watching: "working", done: "done", cancelled: "stopped" };

export interface TeamBoard { items: TeamItem[]; /** Rows of each status past TEAM_GROUP_MAX. */ hidden: Partial<Record<TeamStatus, number>> }

export function teamBoard(input: { workers: readonly TeamWorkerRow[]; raises: readonly Raise[]; leadBot: (threadId: string) => string | null; now: number }): TeamBoard {
  const since = input.now - TEAM_RECENT_MS;
  const items: TeamItem[] = [];
  for (const row of input.workers) {
    if (row.closedAt !== null && row.closedAt < since) continue;
    items.push({
      id: `worker:${row.taskId}:${row.threadId}`, source: "worker", status: WORKER_STATUS[row.stage], taskKey: row.taskKey, threadId: row.threadId,
      botId: row.leadThreadId ? input.leadBot(row.leadThreadId) : null, label: stageLabel(row), detail: row.reason, prNumber: row.prNumber,
      at: row.closedAt ?? row.changedAt,
    });
  }
  for (const raise of input.raises) {
    if (raise.kind === "stuck" && raise.clearedAt === null) {
      items.push({ id: `raise:${raise.id}`, source: "raise", status: "needs-you", taskKey: raise.taskKey, threadId: raise.threadId, botId: raise.botId, label: "Stuck", detail: raise.needed ?? raise.summary, prNumber: null, at: raise.raisedAt });
    } else if (raise.kind === "done" && (raise.reviewedAt === null || raise.reviewedAt >= since)) {
      const reviewed = raise.reviewedAt !== null;
      items.push({
        id: `raise:${raise.id}`, source: "raise", status: !reviewed ? "in-review" : raise.reviewOutcome === "sent_back" ? "working" : "done",
        taskKey: raise.taskKey, threadId: raise.threadId, botId: raise.botId,
        label: !reviewed ? "Awaiting review" : raise.reviewOutcome === "sent_back" ? "Sent back" : "Accepted",
        detail: raise.reviewOutcome === "sent_back" ? raise.reviewNote ?? raise.summary : raise.summary, prNumber: null, at: raise.reviewedAt ?? raise.raisedAt,
      });
    }
  }
  const rank = (status: TeamStatus) => TEAM_STATUS_ORDER.indexOf(status);
  items.sort((a, b) => rank(a.status) - rank(b.status) || b.at - a.at || a.id.localeCompare(b.id));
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
