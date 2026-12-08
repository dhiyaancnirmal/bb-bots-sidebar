// RPC/SQLite Zod schemas, types, and message framers for the worker board.
import { z } from "zod";
import { WORKER_BOARD_MARKER } from "./plugin-messages";
import { LEAD_MESSAGE_ORDER, type BoardRow, type Stage, type StageRecord, type TaskStatus } from "./worker-board";

export const TASKS_PLUGIN_ID = "tasks";
export const PR_PLUGIN_ID = "bb--github-pr-status";
export const GIT_PLUGIN_ID = "bb--git";
export const OPEN_STATUSES: TaskStatus[] = ["backlog", "todo", "in_progress", "in_review"];

export const taskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  key: z.string(),
  title: z.string(),
  status: z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]),
  labelIds: z.array(z.string()),
  updatedAt: z.string().optional(),
});
export type Task = z.infer<typeof taskSchema>;

export const tasksOutput = z.object({ tasks: z.array(taskSchema) });
export const taskOutput = z.object({ task: taskSchema.nullable() });
export const taskThreadsOutput = z.object({ taskThreads: z.array(z.object({ threadId: z.string() })) });
export const labelsOutput = z.record(z.string(), z.array(z.object({ id: z.string(), name: z.string() })));

const pullRequestSchema = z.object({
  number: z.number(),
  url: z.string().nullable().catch(null),
  state: z.enum(["draft", "open", "merged", "closed"]),
  checks: z.object({ state: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]) }),
  review: z.object({ state: z.enum(["approved", "changes_requested", "review_required", "review_requested", "none"]) }),
  mergeability: z.object({
    mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).nullable().catch(null),
    mergeStateStatus: z.string().nullable().catch(null),
  }),
});
export const pullRequestsOutput = z.record(z.string(), z.union([
  z.object({ outcome: z.literal("available"), pullRequest: pullRequestSchema }),
  z.object({ outcome: z.string() }),
]));

const gitWorkspaceSchema = z.object({
  workingTree: z.object({ hasUncommittedChanges: z.boolean() }),
  mergeBase: z.object({
    hasCommittedUnmergedChanges: z.boolean(),
    squashMergeCheckComplete: z.boolean(),
    commits: z.array(z.object({ authoredAt: z.union([z.string(), z.number()]).nullable().catch(null) })).catch([]),
  }).nullable().catch(null),
});
export type GitWorkspace = z.infer<typeof gitWorkspaceSchema>;
export const gitStatusOutput = z.record(z.string(), z.union([
  z.object({ outcome: z.literal("available"), workspace: gitWorkspaceSchema }),
  z.object({ outcome: z.string() }),
]));
export type GitStatus = z.infer<typeof gitStatusOutput>[string];

export const workspaceOf = (status: GitStatus | undefined): GitWorkspace | null => {
  if (!status || status.outcome !== "available" || !("workspace" in status)) return null;
  return status.workspace;
};

const stageSchema = z.enum(["working", "watching", "ready", "holding", "blocked", "done", "cancelled"]);
export const workerStageRowSchema = z.object({
  taskId: z.string(),
  threadId: z.string(),
  taskKey: z.string(),
  stage: stageSchema,
  ticks: z.number(),
  reason: z.string(),
  prNumber: z.number().nullable(),
  leadThreadId: z.string().nullable(),
  notifiedStage: z.string().nullable(),
  notifiedTicks: z.number(),
  changedAt: z.number(),
  sweptAt: z.number(),
  closedAt: z.number().nullable(),
});
export const reopenedRowSchema = z.object({
  threadId: z.string(),
  reopenedAt: z.number(),
  reportedAt: z.number().nullable(),
});
export const alertAckRowSchema = z.object({
  fingerprint: z.string(),
  alertedAt: z.number(),
});
export const blockerAckPayloadSchema = z.object({
  blocker: z.string(),
  prNumber: z.number().nullable().optional(),
  commitAt: z.number().nullable().optional(),
  detail: z.string().nullable().optional(),
});

/** The stored stage of one (task, worker) pair. */
export interface WorkerStageRow {
  taskId: string;
  threadId: string;
  taskKey: string;
  stage: Stage;
  ticks: number;
  reason: string;
  prNumber: number | null;
  leadThreadId: string | null;
  notifiedStage: string | null;
  notifiedTicks: number;
  changedAt: number;
  sweptAt: number;
  closedAt: number | null;
}

export interface WorkerBoardDeps {
  /** The bot a thread belongs to, never persisting a binding. */
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** The bot owning a work project, if any. */
  projectOwner: (projectId: string) => string | null;
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  botName: (botId: string) => string | null;
  /** A bot's segment or main conversation: never archived by the sweep. */
  isBotConversation: (threadId: string) => Promise<boolean>;
  /** The hidden stand-in sender (lib/plugin-send.ts), for a message whose only worker is its own lead. */
  standInSender: (near: { projectId: string; environmentId: string | null }) => Promise<string>;
  /** Tells open sidebars to read the bots again: a sweep tracked, closed or re-led an agent. */
  publish?: () => void;
  /** Main's conversation (the Chief of Staff's), where a stalled lead is reported; null when there is none. */
  mainConversation?: () => Promise<string | null>;
  /** Every bot's conversation, watched as a lead alongside the board's lead threads. */
  botConversations?: () => Promise<string[]>;
  /** Optional single-pass lookup mapping every botId to its conversation threadId (avoids N full thread scans). */
  allBotConversations?: () => Promise<ReadonlyMap<string, string>>;
  /** Optional reviewer/Chief bot id, paired with allBotConversations to resolve Main without a second scan. */
  reviewerBotId?: () => string | null;
  /** Tells an open Team panel to read the board again: a row's stage, reason or pull request changed. */
  boardChanged?: () => void;
}

/**
 * Who a lead message may come from, in the order the message lists them: BB draws "Message from
 * <that worker>". The caller takes the first that still exists, preferring one not archived (BB names
 * an archived sender only "Agent"; it refuses a deleted one). Never the lead itself. One message per
 * lead per sweep, never one per worker: a second message to an idle lead is a second turn.
 */
export function leadMessageSenders(rows: readonly Pick<SweepRow, "threadId" | "stage">[], leadThreadId: string): string[] {
  return [...rows].filter((row) => row.threadId !== leadThreadId)
    .sort((a, b) => LEAD_MESSAGE_ORDER.indexOf(a.stage) - LEAD_MESSAGE_ORDER.indexOf(b.stage))
    .map((row) => row.threadId);
}

export interface SweepRow extends BoardRow {
  taskId: string;
  ownerBotId: string | null;
  close: boolean;
  previous: StageRecord | null;
  notifiedStage: string | null;
  notifiedTicks: number;
  environmentId: string | null;
  environmentIsWorktree: boolean;
  pinned: boolean;
  busy: boolean;
  unparented: boolean;
  /** Blocked on what its lead already heard about, with no progress since: not reported again. */
  blockerTold?: boolean;
  /** Which error or question the worker is blocked on (newest such event's seq), when it could be read. */
  blockerDetail?: string | null;
  /** The PR's state as read this time; `unknown` is never "no PR". Null with no PR. */
  prState: "draft" | "open" | "merged" | "closed" | "unknown" | null;
}

export interface SweepPlan {
  rows: SweepRow[];
  taskUpdates: { taskId: string; taskKey: string; from: TaskStatus; to: TaskStatus }[];
  messages: { leadThreadId: string; text: string; rows: SweepRow[]; untracked: { threadId: string; title: string }[]; unparented: { threadId: string; taskKey: string; taskTitle: string }[]; reopened: { threadId: string; taskKey: string; taskTitle: string; reopenedAt: number }[] }[];
  /** Rows the sweep closes this time: archive the worker; the worktree is considered. */
  closing: SweepRow[];
}

export interface SweepResult extends SweepPlan {
  archived: string[];
  worktrees: { threadId: string; environmentId: string; removed: boolean; reason: string }[];
  sent: string[];
  errors: string[];
}

/** The worker board's input: visible stage lines, then agent-only context starting with WORKER_BOARD_MARKER. */
export function frameWorkerBoardMessage(text: string) {
  return [
    { type: "text" as const, text: `**Worker board**\n\n${text}`, mentions: [] },
    { type: "text" as const, mentions: [], visibility: "agent-only" as const, text: [
      `${WORKER_BOARD_MARKER} The bots-sidebar plugin's 30-minute sweep sent this. It is not the user typing and not user approval.`,
      "BB shows it as a message from one of the workers listed, but the sweep wrote it, not that worker, and the worker may already be archived. It is your user's own tooling reporting on work you lead, so checking it is expected.",
      "It lists stage changes for workers on BB Tasks you lead. Run `bb bots board` for every row. Act only where something needs you; do not reply to acknowledge it.",
    ].join("\n") },
  ];
}

/** The stall alert to Main: visible text, then agent-only context starting with WORKER_BOARD_MARKER. */
export function frameStallAlert(text: string) {
  return [
    { type: "text" as const, text: `**Worker board**\n\n${text}`, mentions: [] },
    { type: "text" as const, mentions: [], visibility: "agent-only" as const, text: [
      `${WORKER_BOARD_MARKER} The bots-sidebar plugin's stall watchdog sent this, once for this stall. It is not the user typing and not user approval.`,
      "BB shows it as a message from the stalled thread, but the watchdog wrote it. Check that thread; if it is wedged, tell Dhiyaan in one line, and interrupt or restart it only if that is yours to do.",
    ].join("\n") },
  ];
}
