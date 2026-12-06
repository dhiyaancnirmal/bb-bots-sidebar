import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sdkThreadBusy } from "./completion-server";
import { WORKER_BOARD_MARKER } from "./plugin-messages";
import { sendFromThread } from "./plugin-send";
import { sendMode } from "./message-lanes";
import { githubRepo, readGithubPullRequest, type GithubPullRequest } from "./github-pr";
import {
  asksForSignOff, blockerAlreadyTold, blockerKind, combineNamedPullRequests, decideStage, formatLeadMessage, formatStallAlert, LEAD_MESSAGE_ORDER, LEAD_STALL_CRON, LEAD_STALL_GAP_MS, leadStalled, nextNotifiedStage, planLeadMessages, prNumbersFromText, READY_TICKS, resolvesBlocker, SWEEP_CRON, taskStatusFor, worktreeDecision,
  type BlockerAck, type BoardRow, type PullRequestRead, type Stage, type StageRecord, type TaskStatus,
} from "./worker-board";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export const TASKS_PLUGIN_ID = "tasks";
export const PR_PLUGIN_ID = "bb--github-pr-status";
export const GIT_PLUGIN_ID = "bb--git";
const OPEN_STATUSES: TaskStatus[] = ["backlog", "todo", "in_progress", "in_review"];
const AUTHOR = "Worker board";
const REPORT_TO = /Report to\s+(?:@thread:)?(thr_[a-z0-9]+)/i;

const taskSchema = z.object({
  id: z.string(), projectId: z.string(), key: z.string(), title: z.string(),
  status: z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]), labelIds: z.array(z.string()),
});
type Task = z.infer<typeof taskSchema>;
const tasksOutput = z.object({ tasks: z.array(taskSchema) });
const taskOutput = z.object({ task: taskSchema.nullable() });
const taskThreadsOutput = z.object({ taskThreads: z.array(z.object({ threadId: z.string() })) });
const labelsOutput = z.record(z.string(), z.array(z.object({ id: z.string(), name: z.string() })));
const pullRequestSchema = z.object({
  number: z.number(), url: z.string().nullable().catch(null), state: z.enum(["draft", "open", "merged", "closed"]),
  checks: z.object({ state: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]) }),
  review: z.object({ state: z.enum(["approved", "changes_requested", "review_required", "review_requested", "none"]) }),
  mergeability: z.object({ mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).nullable().catch(null), mergeStateStatus: z.string().nullable().catch(null) }),
});
const pullRequestsOutput = z.record(z.string(), z.union([
  z.object({ outcome: z.literal("available"), pullRequest: pullRequestSchema }),
  z.object({ outcome: z.string() }),
]));
const gitStatusOutput = z.record(z.string(), z.union([
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      workingTree: z.object({ hasUncommittedChanges: z.boolean() }),
      mergeBase: z.object({
        hasCommittedUnmergedChanges: z.boolean(), squashMergeCheckComplete: z.boolean(),
        commits: z.array(z.object({ authoredAt: z.union([z.string(), z.number()]).nullable().catch(null) })).catch([]),
      }).nullable().catch(null),
    }),
  }),
  z.object({ outcome: z.string() }),
]));
type GitStatus = z.infer<typeof gitStatusOutput>[string];
type GitWorkspace = Extract<GitStatus, { outcome: "available" }>["workspace"];
const workspaceOf = (status: GitStatus | undefined): GitWorkspace | null =>
  status && status.outcome === "available" && "workspace" in status ? (status as Extract<GitStatus, { outcome: "available" }>).workspace : null;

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

const chunks = <T>(items: readonly T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, index * size + size));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const time = (value: string | number | null) => value === null ? null : typeof value === "number" ? value : Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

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

export function createWorkerBoard(bb: BbPluginApi, deps: WorkerBoardDeps) {
  // A lead or worker may be gone by the time the sweep asks: an unreadable thread has no bot.
  const ownerOf = (threadId: string) => deps.resolveOwner(threadId).catch(() => null);
  const db = bb.storage.database();
  // worker_stages is created by the bot store's append-only migrations.
  const settingsHandle = bb.settings.define({
    workerBoardSweep: { type: "boolean", label: "Worker board sweep", description: "Every 30 minutes, move each worker on an open BB Task to its stage, keep the task's status in sync, and queue one batched message to its lead when a stage needs attention.", default: true },
  });
  const readRows = (): WorkerStageRow[] => db.prepare(`SELECT task_id AS taskId, thread_id AS threadId, task_key AS taskKey, stage, ticks, reason, pr_number AS prNumber,
    lead_thread_id AS leadThreadId, notified_stage AS notifiedStage, notified_ticks AS notifiedTicks, changed_at AS changedAt, swept_at AS sweptAt, closed_at AS closedAt FROM worker_stages`).all() as WorkerStageRow[];
  const upsert = db.prepare(`INSERT INTO worker_stages(task_id, thread_id, task_key, stage, ticks, reason, pr_number, lead_thread_id, notified_stage, notified_ticks, changed_at, swept_at, closed_at)
    VALUES (@taskId, @threadId, @taskKey, @stage, @ticks, @reason, @prNumber, @leadThreadId, @notifiedStage, @notifiedTicks, @changedAt, @sweptAt, @closedAt)
    ON CONFLICT(task_id, thread_id) DO UPDATE SET task_key = excluded.task_key, stage = excluded.stage, ticks = excluded.ticks, reason = excluded.reason, pr_number = excluded.pr_number,
    lead_thread_id = excluded.lead_thread_id, notified_stage = excluded.notified_stage, changed_at = excluded.changed_at, swept_at = excluded.swept_at, closed_at = excluded.closed_at`);
  const untrackedReported = db.prepare("SELECT 1 FROM worker_untracked_reported WHERE thread_id = ?");
  const markUntracked = db.prepare("INSERT OR IGNORE INTO worker_untracked_reported(thread_id, reported_at) VALUES (?, ?)");
  const markNotified = db.prepare("UPDATE worker_stages SET notified_stage = ?, notified_ticks = ? WHERE task_id = ? AND thread_id = ?");
  const reopenedRows = () => db.prepare("SELECT thread_id AS threadId, reopened_at AS reopenedAt, reported_at AS reportedAt FROM worker_reopened").all() as { threadId: string; reopenedAt: number; reportedAt: number | null }[];
  const markReopened = db.prepare("INSERT INTO worker_reopened(thread_id, reopened_at, reported_at) VALUES (?, ?, NULL) ON CONFLICT(thread_id) DO UPDATE SET reopened_at = excluded.reopened_at, reported_at = NULL");
  const markReopenedReported = db.prepare("UPDATE worker_reopened SET reported_at = ? WHERE thread_id = ? AND reopened_at = ?");
  bb.events.on("thread.unarchived", ({ thread }) => { markReopened.run(thread.id, Date.now()); });
  // board_alert_acks (#37): `blocked:<task>:<worker>` holds the blocker a lead heard about; `stall:<thread>` the stalled episode Main heard about.
  const readAck = db.prepare("SELECT fingerprint, alerted_at AS alertedAt FROM board_alert_acks WHERE key = ?");
  const writeAck = db.prepare("INSERT INTO board_alert_acks(key, fingerprint, alerted_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, alerted_at = excluded.alerted_at");
  const dropAck = db.prepare("DELETE FROM board_alert_acks WHERE key = ?");
  // Per lead: a worker handed to another lead is news to that lead.
  const blockedKey = (row: { leadThreadId: string | null; taskId: string; threadId: string }) => `blocked:${row.leadThreadId}:${row.taskId}:${row.threadId}`;
  const dropBlocked = db.prepare("DELETE FROM board_alert_acks WHERE key LIKE ?");
  const blockerAck = (row: { leadThreadId: string | null; taskId: string; threadId: string }): BlockerAck | null => {
    const stored = readAck.get(blockedKey(row)) as { fingerprint: string; alertedAt: number } | undefined;
    if (!stored) return null;
    try {
      const value = JSON.parse(stored.fingerprint) as Partial<BlockerAck>;
      return typeof value.blocker === "string" ? { blocker: value.blocker, prNumber: value.prNumber ?? null, commitAt: value.commitAt ?? null, detail: value.detail ?? null, at: stored.alertedAt } : null;
    } catch { return null; }
  };
  /** Which error or question blocks a worker: the newest such event, so a new one reads as a new blocker. */
  async function blockerDetail(threadId: string, reason: string): Promise<string | null> {
    const types = reason === "thread in error" ? ["system/error"] as const
      : reason === "waiting on an approval or question" ? ["system/interaction/lifecycle", "system/userQuestion/lifecycle", "system/permissionGrant/lifecycle"] as const : null;
    if (!types) return null;
    const [event] = await bb.sdk.threads.events.list({ threadId, types: [...types], order: "desc", limit: "1" }).catch(() => []);
    return event ? `${event.type}#${event.seq}` : null;
  }

  const rpc = <T>(pluginId: string, method: string, input: unknown, outputSchema: z.ZodType<T>) =>
    bb.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema });

  async function openTasks(stored: readonly WorkerStageRow[]): Promise<Task[]> {
    const { tasks } = await rpc(TASKS_PLUGIN_ID, "listAllTasks", { statuses: [...OPEN_STATUSES, "done", "canceled"] }, tasksOutput);
    // A task closed since the last sweep still needs its final stage (Done or Cancelled).
    const seen = new Set(tasks.map((task) => task.id));
    const closedSince = [...new Set(stored.filter((row) => row.closedAt === null && !seen.has(row.taskId)).map((row) => row.taskId))];
    for (const taskId of closedSince) {
      const { task } = await rpc(TASKS_PLUGIN_ID, "getTask", { taskId }, taskOutput).catch(() => ({ task: null }));
      if (task) tasks.push(task);
    }
    return tasks;
  }

  /** The threads among ids that are not archived or deleted; with includeArchived, archived ones too. */
  async function liveThreads(ids: readonly string[], { includeArchived = false } = {}): Promise<Map<string, SdkThread>> {
    const result = new Map<string, SdkThread>();
    for (const batch of chunks(ids, 200)) {
      for (const thread of await bb.sdk.threads.list({ threadIds: batch, archived: false, includeHidden: true, limit: 200 })) {
        if (thread.archivedAt === null && thread.deletedAt === null) result.set(thread.id, thread);
      }
    }
    if (includeArchived) for (const batch of chunks(ids.filter((id) => !result.has(id)), 200)) {
      for (const thread of await bb.sdk.threads.list({ threadIds: batch, archived: true, includeHidden: true, limit: 200 })) {
        if (thread.deletedAt === null) result.set(thread.id, thread);
      }
    }
    return result;
  }

  async function keyed<T>(pluginId: string, method: string, keys: readonly string[], schema: z.ZodType<Record<string, T>>): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    for (const batch of chunks(keys, 200)) {
      try { for (const [key, value] of Object.entries(await rpc(pluginId, method, { keys: batch }, schema))) result.set(key, value); }
      catch (error) { bb.log.warn(`Worker board could not read ${pluginId}.${method}: ${errorText(error)}`); }
    }
    return result;
  }

  /**
   * The newest "Report to thr_..." in the worker's user turns (its dispatch prompt, then any later
   * redirect): a lead can hand a worker to another lead mid-task.
   */
  async function reportTo(threadId: string): Promise<string | null> {
    try {
      const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "100" });
      for (const request of requests) {
        if (request.type !== "client/turn/requested") continue;
        for (const part of request.data.input ?? []) {
          const match = part.type === "text" ? part.text.match(REPORT_TO) : null;
          if (match) return match[1]!;
        }
      }
    } catch { /* No readable log: fall through to the bot. */ }
    return null;
  }

  async function live(threadId: string | null, worker: string): Promise<string | null> {
    if (!threadId || threadId === worker) return null;
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    return thread && !thread.archivedAt && !thread.deletedAt ? threadId : null;
  }

  /**
   * The first live one of: the worker's parent, the newest "Report to" in its prompts, its bot's (or
   * its project owner's) conversation. Resolved every sweep, so an archived lead falls through.
   */
  async function leadFor(thread: SdkThread): Promise<string | null> {
    const parent = await live(thread.parentThreadId, thread.id);
    if (parent) return parent;
    const reported = await live(await reportTo(thread.id), thread.id);
    if (reported) return reported;
    const botId = await ownerOf(thread.id) ?? deps.projectOwner(thread.projectId);
    return live(botId ? await deps.botConversation(botId).catch(() => null) : null, thread.id);
  }

  async function projectRepo(projectId: string, cache: Map<string, Promise<string | null>>) {
    let repo = cache.get(projectId);
    if (!repo) cache.set(projectId, repo = bb.sdk.projects.get({ projectId }).then((project) => githubRepo(project.gitRemoteUrl), () => null));
    return repo;
  }

  async function prRead(thread: SdkThread, task: Task, value: z.infer<typeof pullRequestsOutput>[string] | undefined, repos: Map<string, Promise<string | null>>): Promise<{ read: PullRequestRead; lastCommitAt: number | null }> {
    if (value && value.outcome === "available" && "pullRequest" in value) {
      const pr = value.pullRequest;
      return { read: { kind: "available", pr: { number: pr.number, url: pr.url, state: pr.state, checks: pr.checks.state, review: pr.review.state, mergeable: pr.mergeability.mergeable, mergeStateStatus: pr.mergeability.mergeStateStatus } }, lastCommitAt: null };
    }
    // A worker pushing to an existing PR's branch is invisible to the environment lookup: read a PR
    // named in its title from GitHub, and hold the stage when that fails instead of reading "no PR".
    const named = prNumbersFromText(thread.title, thread.titleFallback, task.title);
    if (named.length) {
      const repo = await projectRepo(thread.projectId, repos);
      const reads = repo ? await Promise.all(named.map((number) => readGithubPullRequest(repo, number).catch(() => null))) : named.map(() => null);
      // One unreadable PR makes the whole read unknown: never close work on a partial view.
      if (reads.some((read) => read === null)) return { read: { kind: "unknown", number: named[0]! }, lastCommitAt: null };
      const found = reads.filter((read): read is GithubPullRequest => read !== "missing" && read !== null);
      const combined = combineNamedPullRequests(found.map((read) => ({ ...read.facts, mergedAt: read.mergedAt })), thread.createdAt);
      const commits = found.map((read) => read.lastCommitAt).filter((at): at is number => at !== null);
      const lastCommitAt = commits.length ? Math.max(...commits) : null;
      return combined ? { read: { kind: "available", pr: combined }, lastCommitAt } : { read: { kind: "absent" }, lastCommitAt };
    }
    if ((value && value.outcome === "absent") || !thread.environmentId) return { read: { kind: "absent" }, lastCommitAt: null };
    return { read: { kind: "unknown", number: null }, lastCommitAt: null };
  }

  /** Idle children of a lead attached to no open task, not yet listed to it. */
  async function untrackedChildren(leadThreadId: string, attachedIds: ReadonlySet<string>) {
    const children = await bb.sdk.threads.list({ parentThreadId: leadThreadId, archived: false, includeHidden: true, limit: 200 }).catch(() => []);
    return children
      .filter((thread) => thread.parentThreadId === leadThreadId && !thread.archivedAt && !attachedIds.has(thread.id) && !sdkThreadBusy(thread) && thread.status === "idle" && !untrackedReported.get(thread.id))
      .map((thread) => ({ threadId: thread.id, title: thread.title || thread.titleFallback || "Untitled" }));
  }

  /** Reads everything and decides every stage. Writes nothing. */
  /**
   * withArchived keeps archived workers in the read: archiving a worker does not merge its pull request,
   * so a bot's done check must still see it. Sweeps leave it off: archived workers leave the board.
   */
  async function plan(now = Date.now(), { countTicks = true, taskKey, withArchived = false }: { countTicks?: boolean; taskKey?: string; withArchived?: boolean } = {}): Promise<SweepPlan> {
    const stored = readRows();
    const previous = new Map(stored.map((row) => [`${row.taskId}:${row.threadId}`, row]));
    const tasks = (await openTasks(stored)).filter((task) => !taskKey || task.key === taskKey);
    const attached: { task: Task; threadId: string }[] = [];
    for (const task of tasks) {
      const { taskThreads } = await rpc(TASKS_PLUGIN_ID, "listTaskThreads", { taskId: task.id }, taskThreadsOutput);
      for (const { threadId } of taskThreads) attached.push({ task, threadId });
    }
    const threads = await liveThreads([...new Set(attached.map((row) => row.threadId))], { includeArchived: withArchived });
    const projectIds = [...new Set(tasks.map((task) => task.projectId))];
    const labels = new Map<string, string>();
    if (projectIds.length) for (const batch of chunks(projectIds, 500)) {
      // A failed label read aborts the sweep: reading "no labels" would release every Holding row.
      const byProject = await rpc(TASKS_PLUGIN_ID, "labelsByProject", { keys: batch }, labelsOutput);
      for (const list of Object.values(byProject)) for (const label of list) labels.set(label.id, label.name);
    }
    const environments = [...new Set([...threads.values()].map((thread) => thread.environmentId).filter((id): id is string => !!id))];
    const [prs, git] = await Promise.all([
      keyed(PR_PLUGIN_ID, "pullRequests", environments, pullRequestsOutput),
      keyed(GIT_PLUGIN_ID, "status", environments, gitStatusOutput),
    ]);
    const rows: SweepRow[] = [];
    const reopenedWorkers: { threadId: string; taskKey: string; taskTitle: string; leadThreadId: string; reopenedAt: number }[] = [];
    const reopenEvents = new Map(reopenedRows().map((row) => [row.threadId, row]));
    const repos = new Map<string, Promise<string | null>>();
    for (const { task, threadId } of attached) {
      const thread = threads.get(threadId);
      if (!thread) continue; // Archived (outside a done check) or deleted workers leave the board.
      const prior = previous.get(`${task.id}:${threadId}`) ?? null;
      // A closed row stays until its lead has heard about it.
      if (prior?.closedAt != null && prior.notifiedStage === prior.stage) continue;
      const busy = sdkThreadBusy(thread);
      const { read: pr, lastCommitAt: prCommitAt } = await prRead(thread, task, thread.environmentId ? prs.get(thread.environmentId) : undefined, repos);
      const output = !busy && thread.status === "idle" ? await bb.sdk.threads.output({ threadId }).catch(() => ({ output: null })) : { output: null };
      const decision = decideStage(prior ? { stage: prior.stage, ticks: prior.ticks } : null, {
        taskStatus: task.status,
        labels: task.labelIds.map((id) => labels.get(id) ?? ""),
        thread: { status: thread.status, busy, pendingInteraction: thread.hasPendingInteraction === true, lastActivityAt: Math.max(thread.updatedAt, thread.latestAttentionAt), askedSignOff: asksForSignOff(output.output) },
        pr,
      }, now);
      // Only a sweep counts a clean tick: a board read shows the ladder where the last sweep left it.
      if (!countTicks && (decision.stage === "watching" || decision.stage === "ready") && decision.ticks > (prior?.ticks ?? 0)) {
        decision.ticks = prior?.ticks ?? 0;
        decision.stage = decision.ticks >= READY_TICKS ? "ready" : "watching";
      }
      const reopen = reopenEvents.get(threadId);
      const reopenedAfterClose = prior?.closedAt != null && reopen !== undefined && reopen.reopenedAt >= prior.closedAt;
      if (reopenedAfterClose) decision.close = false;
      const leadThreadId = await leadFor(thread);
      if (reopenedAfterClose && reopen.reportedAt === null && leadThreadId && !busy && thread.status === "idle") {
        reopenedWorkers.push({ threadId, taskKey: task.key, taskTitle: task.title, leadThreadId, reopenedAt: reopen.reopenedAt });
      }
      const ownerBotId = (leadThreadId ? await ownerOf(leadThreadId) : null) ?? await ownerOf(threadId);
      const status = thread.environmentId ? git.get(thread.environmentId) : undefined;
      const commits = workspaceOf(status)?.mergeBase?.commits ?? [];
      const commitTimes = [...commits.map((commit) => time(commit.authoredAt)), prCommitAt].filter((at): at is number => at !== null);
      rows.push({
        taskId: task.id, taskKey: task.key, taskTitle: task.title, threadId,
        owner: (ownerBotId && deps.botName(ownerBotId)) || "-", ownerBotId,
        stage: decision.stage, ticks: decision.ticks, reason: decision.reason, close: decision.close,
        prNumber: pr.kind === "available" ? pr.pr.number : pr.kind === "unknown" ? pr.number : prior?.prNumber ?? null,
        prUrl: pr.kind === "available" ? pr.pr.url : null,
        leadThreadId, lastCommitAt: commitTimes.length ? Math.max(...commitTimes) : null,
        previous: prior ? { stage: prior.stage, ticks: prior.ticks } : null,
        notifiedStage: prior?.notifiedStage ?? null, notifiedTicks: prior?.notifiedTicks ?? 0,
        environmentId: thread.environmentId, environmentIsWorktree: thread.environmentProviderId === "git-worktree" || thread.environmentIsWorktree === true,
        pinned: thread.pinnedAt !== null, busy, unparented: thread.parentThreadId === null,
        prState: pr.kind === "available" ? pr.pr.state : pr.kind === "unknown" ? "unknown" : null,
      });
    }
    // A closed row whose message never got through (the send failed, or its worker was archived or
    // deleted since) is gone from the live board: keep it, from what was stored, until its lead hears.
    const planned = new Set(rows.map((row) => `${row.taskId}:${row.threadId}`));
    const catchupRows = stored.filter((prior) => prior.closedAt !== null && prior.notifiedStage !== prior.stage && !planned.has(`${prior.taskId}:${prior.threadId}`) && prior.leadThreadId);
    const catchupThreads = await liveThreads(catchupRows.map((prior) => prior.threadId), { includeArchived: true });
    for (const prior of catchupRows) {
      // A lead that is gone will never hear: let the row leave the board.
      const lead = await bb.sdk.threads.get({ threadId: prior.leadThreadId! }).catch(() => null);
      if (!lead || lead.archivedAt || lead.deletedAt) continue;
      const thread = catchupThreads.get(prior.threadId);
      rows.push({
        taskId: prior.taskId, taskKey: prior.taskKey, taskTitle: "", threadId: prior.threadId, owner: "-", ownerBotId: null,
        stage: prior.stage, ticks: prior.ticks, reason: prior.reason, close: false, prNumber: prior.prNumber, prUrl: null,
        leadThreadId: prior.leadThreadId, lastCommitAt: null, previous: { stage: prior.stage, ticks: prior.ticks },
        notifiedStage: prior.notifiedStage, notifiedTicks: prior.notifiedTicks,
        environmentId: null, environmentIsWorktree: false, pinned: false, busy: false, unparented: thread?.parentThreadId === null, prState: null,
      });
    }
    const taskUpdates: SweepPlan["taskUpdates"] = [];
    for (const task of tasks) {
      const stages = rows.filter((row) => row.taskId === task.id).map((row) => row.stage);
      if (!stages.length) continue;
      const next = taskStatusFor(stages, task.status);
      if (next) taskUpdates.push({ taskId: task.id, taskKey: task.key, from: task.status, to: next });
    }
    const closing = rows.filter((row) => row.close);
    if (!taskKey) {
      const openTaskIds = new Set(tasks.filter((task) => OPEN_STATUSES.includes(task.status)).map((task) => task.id));
      const terminal = stored.filter((row) => row.closedAt !== null && (row.stage === "done" || row.stage === "cancelled") && !openTaskIds.has(row.taskId));
      const terminalThreads = await liveThreads(terminal.map((row) => row.threadId));
      const closingKeys = new Set(closing.map((row) => `${row.taskId}:${row.threadId}`));
      for (const prior of terminal) {
        if (planned.has(`${prior.taskId}:${prior.threadId}`) || closingKeys.has(`${prior.taskId}:${prior.threadId}`)) continue;
        const thread = terminalThreads.get(prior.threadId);
        if (!thread) continue;
        const reopen = reopenEvents.get(prior.threadId);
        if (reopen && reopen.reopenedAt >= (prior.closedAt ?? 0)) {
          const leadThreadId = await leadFor(thread);
          if (leadThreadId && reopen.reportedAt === null && !sdkThreadBusy(thread) && thread.status === "idle") reopenedWorkers.push({ threadId: prior.threadId, taskKey: prior.taskKey, taskTitle: tasks.find((task) => task.id === prior.taskId)?.title ?? "", leadThreadId, reopenedAt: reopen.reopenedAt });
          continue;
        }
        closing.push({
          taskId: prior.taskId, taskKey: prior.taskKey, taskTitle: "", threadId: prior.threadId, owner: "-", ownerBotId: null,
          stage: prior.stage, ticks: prior.ticks, reason: prior.reason, close: true, prNumber: prior.prNumber, prUrl: null,
          leadThreadId: prior.leadThreadId, lastCommitAt: null, previous: { stage: prior.stage, ticks: prior.ticks },
          notifiedStage: prior.notifiedStage, notifiedTicks: prior.notifiedTicks,
          environmentId: thread.environmentId, environmentIsWorktree: thread.environmentProviderId === "git-worktree" || thread.environmentIsWorktree === true,
          pinned: thread.pinnedAt !== null, busy: sdkThreadBusy(thread), unparented: thread.parentThreadId === null, prState: null,
        });
      }
    }
    // A nudge flaps a stalled worker Blocked ↔ Working: the same blocker is not reported twice. A different
    // blocker is reported, even while the row never left Blocked (stalled, then a thread error).
    for (const row of rows) {
      if (row.stage !== "blocked" || !row.leadThreadId) continue;
      row.blockerDetail = await blockerDetail(row.threadId, row.reason);
      const ack = blockerAck(row);
      const prior = previous.get(`${row.taskId}:${row.threadId}`) ?? null;
      // An existing Blocked row from before board_alert_acks (#37) only carries its stored lead, reason and PR.
      const legacyAck: BlockerAck | null = !ack && row.notifiedStage === "blocked" && prior?.stage === "blocked" && prior.leadThreadId === row.leadThreadId
        ? { blocker: blockerKind(prior.reason), prNumber: prior.prNumber, commitAt: null, detail: null, at: prior.sweptAt }
        : null;
      const told = blockerAlreadyTold(ack ?? legacyAck, row);
      if (row.notifiedStage === "blocked") {
        // Still Blocked: tell this lead when the blocker changed or the worker was handed over to a lead that never heard.
        if (!told) row.notifiedStage = null;
        continue;
      }
      if (!told) continue;
      row.blockerTold = true;
      row.notifiedStage = "blocked";
    }
    const attachedIds = new Set(attached.map((row) => row.threadId));
    const byLead = new Map<string, { rows: SweepRow[]; unparented: { threadId: string; taskKey: string; taskTitle: string }[]; reopened: { threadId: string; taskKey: string; taskTitle: string; reopenedAt: number }[] }>();
    for (const [leadThreadId, list] of planLeadMessages(rows)) byLead.set(leadThreadId, { rows: list, unparented: [], reopened: [] });
    for (const row of rows) {
      if (!row.unparented || !row.leadThreadId || untrackedReported.get(row.threadId)) continue;
      const entry = byLead.get(row.leadThreadId) ?? { rows: [], unparented: [], reopened: [] };
      entry.unparented.push({ threadId: row.threadId, taskKey: row.taskKey, taskTitle: row.taskTitle });
      byLead.set(row.leadThreadId, entry);
    }
    if (!taskKey) for (const worker of reopenedWorkers) {
      const entry = byLead.get(worker.leadThreadId) ?? { rows: [], unparented: [], reopened: [] };
      entry.reopened.push({ threadId: worker.threadId, taskKey: worker.taskKey, taskTitle: worker.taskTitle, reopenedAt: worker.reopenedAt });
      byLead.set(worker.leadThreadId, entry);
    }
    const messages: SweepPlan["messages"] = [];
    for (const [leadThreadId, entry] of byLead) {
      const untracked = await untrackedChildren(leadThreadId, attachedIds);
      messages.push({ leadThreadId, rows: entry.rows, untracked, unparented: entry.unparented, reopened: entry.reopened, text: formatLeadMessage(entry.rows, untracked, entry.unparented, entry.reopened) });
    }
    return { rows, taskUpdates, messages, closing };
  }

  async function closeWorker(row: SweepRow, result: SweepResult, openRows: readonly SweepRow[]): Promise<string | undefined> {
    // Error is not running; sdkThreadBusy is true only while a turn or background work is live.
    if (row.pinned || row.busy || row.threadId === row.leadThreadId || await deps.isBotConversation(row.threadId).catch(() => true)) return "worker kept open: pinned, busy or a bot conversation";
    // BB archives a thread's children with it: keep a worker that leads other open rows or has live subagents.
    if (openRows.some((other) => !other.close && other.leadThreadId === row.threadId)) return "worker kept open: it leads other open workers";
    const children = await bb.sdk.threads.list({ parentThreadId: row.threadId, archived: false, includeHidden: true, limit: 200 }).catch(() => null);
    const tracked = new Set(openRows.filter((other) => !other.close).map((other) => other.threadId));
    if (children === null || children.some((child) => child.parentThreadId === row.threadId && (sdkThreadBusy(child) || tracked.has(child.id)))) return "worker kept open: it has working or tracked subagents";
    try { await bb.sdk.threads.archive({ threadId: row.threadId }); result.archived.push(row.threadId); }
    catch (error) { result.errors.push(`archive ${row.threadId}: ${errorText(error)}`); return "could not archive the worker"; }
    if (!row.environmentId) return undefined;
    const others = await bb.sdk.threads.list({ environmentId: row.environmentId, archived: false, includeHidden: true, limit: 2 }).catch(() => null);
    const workspace = workspaceOf((await keyed(GIT_PLUGIN_ID, "status", [row.environmentId], gitStatusOutput)).get(row.environmentId));
    const decision = worktreeDecision({
      isWorktree: row.environmentIsWorktree,
      sharedWithLiveThread: others === null || others.some((thread) => thread.id !== row.threadId),
      git: workspace?.mergeBase
        ? { kind: "available", hasUncommittedChanges: workspace.workingTree.hasUncommittedChanges, hasCommittedUnmergedChanges: workspace.mergeBase.hasCommittedUnmergedChanges, squashMergeCheckComplete: workspace.mergeBase.squashMergeCheckComplete }
        : { kind: "unknown" },
    });
    if (!decision.remove) {
      result.worktrees.push({ threadId: row.threadId, environmentId: row.environmentId, removed: false, reason: decision.reason });
      return `worktree kept: ${decision.reason}`;
    }
    // Removal stays off: BB's worktree cleanup also deletes the bb-owned local branch, and the
    // sweep never deletes branches. The lead hears that the worktree is safe to remove.
    result.worktrees.push({ threadId: row.threadId, environmentId: row.environmentId, removed: false, reason: "clean and merged; safe to remove" });
    return "worktree clean and merged, safe to remove";
  }

  const openLeads = (rows: readonly WorkerStageRow[]) => JSON.stringify(rows.filter((row) => row.closedAt === null).map((row) => [row.threadId, row.leadThreadId]).sort());
  let running: Promise<SweepResult> | null = null;
  function sweep(now = Date.now()): Promise<SweepResult> {
    running ??= (async () => {
      try {
        const planned = await plan(now);
        const result: SweepResult = { ...planned, archived: [], worktrees: [], sent: [], errors: [] };
        const storedRows = readRows();
        const stored = new Map(storedRows.map((row) => [`${row.taskId}:${row.threadId}`, row]));
        let boardChanged = false;
        db.transaction(() => {
          for (const row of planned.rows) {
            const before = stored.get(`${row.taskId}:${row.threadId}`);
            const changed = !before || before.stage !== row.stage || before.ticks !== row.ticks;
            if (!before || before.stage !== row.stage || before.reason !== row.reason || before.prNumber !== row.prNumber || before.leadThreadId !== row.leadThreadId) boardChanged = true;
            upsert.run({
              taskId: row.taskId, threadId: row.threadId, taskKey: row.taskKey, stage: row.stage, ticks: row.ticks, reason: row.reason,
              prNumber: row.prNumber, leadThreadId: row.leadThreadId, notifiedStage: nextNotifiedStage(row.notifiedStage, row.stage), notifiedTicks: before?.notifiedTicks ?? 0,
              changedAt: changed ? now : before.changedAt, sweptAt: now, closedAt: row.stage === "done" || row.stage === "cancelled" ? before?.closedAt ?? now : null,
            });
            // Backfill board_alert_acks once for a pre-upgrade Blocked row whose same blocker stayed suppressed.
            if (row.stage === "blocked" && row.notifiedStage === "blocked" && row.leadThreadId && !readAck.get(blockedKey(row))) {
              writeAck.run(blockedKey(row), JSON.stringify({ blocker: blockerKind(row.reason), prNumber: row.prNumber, commitAt: row.lastCommitAt, detail: row.blockerDetail ?? null }), before?.sweptAt ?? now);
            }
            if (resolvesBlocker(row.stage)) dropBlocked.run(`blocked:%:${row.taskId}:${row.threadId}`);
          }
        })();
        // A bot's row counts the questions of the agents it leads, read from these rows: without a
        // publish, a newly tracked agent's question would wait for some unrelated sidebar change.
        if (openLeads(storedRows) !== openLeads(readRows())) deps.publish?.();
        if (boardChanged) deps.boardChanged?.();
        for (const update of planned.taskUpdates) {
          try { await rpc(TASKS_PLUGIN_ID, "updateTask", { taskId: update.taskId, status: update.to, authorName: AUTHOR }, z.unknown()); }
          catch (error) { result.errors.push(`status ${update.taskKey}: ${errorText(error)}`); }
        }
        const notes = new Map<string, string>();
        for (const row of planned.closing) {
          const note = await closeWorker(row, result, planned.rows);
          if (note) notes.set(row.threadId, note);
        }
        for (const message of planned.messages) {
          const lead = await bb.sdk.threads.get({ threadId: message.leadThreadId }).catch(() => null);
          if (!lead || lead.archivedAt || lead.deletedAt) continue;
          const text = formatLeadMessage(message.rows.map((row) => ({ ...row, note: notes.get(row.threadId) })), message.untracked, message.unparented, message.reopened);
          try {
            // BB refuses a sender that no longer exists: take a listed worker that still does, live first.
            const senderIds = [...new Set([...leadMessageSenders(message.rows, message.leadThreadId), ...message.unparented.map((worker) => worker.threadId), ...message.reopened.map((worker) => worker.threadId)])];
            const candidates = await Promise.all(senderIds.map((threadId) => bb.sdk.threads.get({ threadId }).catch(() => null)));
            const existing = candidates.filter((thread) => thread !== null && !thread.deletedAt);
            let senderThreadId = (existing.find((thread) => !thread!.archivedAt) ?? existing[0])?.id ?? null;
            senderThreadId ??= await deps.standInSender({ projectId: lead.projectId, environmentId: lead.environmentId });
            await sendFromThread(bb, { threadId: message.leadThreadId, mode: sendMode(null), senderThreadId, input: frameWorkerBoardMessage(text) });
            for (const row of message.rows) {
              markNotified.run(row.stage, row.ticks, row.taskId, row.threadId);
              if (row.stage === "blocked") writeAck.run(blockedKey(row), JSON.stringify({ blocker: blockerKind(row.reason), prNumber: row.prNumber, commitAt: row.lastCommitAt, detail: row.blockerDetail ?? null }), now);
            }
            for (const child of message.untracked) markUntracked.run(child.threadId, now);
            for (const worker of message.unparented) markUntracked.run(worker.threadId, now);
            for (const worker of message.reopened) markReopenedReported.run(now, worker.threadId, worker.reopenedAt);
            result.sent.push(message.leadThreadId);
          } catch (error) { result.errors.push(`message ${message.leadThreadId}: ${errorText(error)}`); }
        }
        for (const error of result.errors) bb.log.warn(`Worker board: ${error}`);
        return result;
      } finally { running = null; }
    })();
    return running;
  }

  bb.background.schedule("worker-board", SWEEP_CRON, async () => {
    if (!(await settingsHandle.get()).workerBoardSweep) return;
    await sweep();
  });

  let watching: Promise<{ alerted: string[] }> | null = null;
  let lastWatchAt: number | null = null;
  const unsent = new Set<string>();
  /** The newest event of a thread, or null when its log cannot be read. A thread with no events yet reads as its last update. */
  async function lastEvent(thread: SdkThread): Promise<{ at: number; episode: string } | null> {
    const events = await bb.sdk.threads.events.list({ threadId: thread.id, order: "desc", limit: "1" }).catch(() => null);
    if (!events) return null;
    const last = events[0];
    if (last) return { at: last.createdAt, episode: `${last.seq}` };
    const at = thread.updatedAt || thread.createdAt;
    return { at, episode: `status@${at}` };
  }
  /** The newest event among the busy agents a lead runs (its children and the board's workers that report to it). */
  async function childActivityAt(leadThreadId: string): Promise<number | null> {
    const children = await bb.sdk.threads.list({ parentThreadId: leadThreadId, archived: false, includeHidden: true, limit: 200 }).catch(() => []);
    const workers = readRows().filter((row) => row.closedAt === null && row.leadThreadId === leadThreadId).map((row) => row.threadId);
    const ids = new Set([...children.filter((child) => child.parentThreadId === leadThreadId).map((child) => child.id), ...workers]);
    const busy = [...(await liveThreads([...ids])).values()].filter((thread) => sdkThreadBusy(thread));
    const times = (await Promise.all(busy.map((thread) => lastEvent(thread)))).flatMap((event) => event ? [event.at] : []);
    return times.length ? Math.max(...times) : null;
  }
  /**
   * The stalled-lead watchdog: every lead the board knows and every bot's conversation (Main's aside) that has
   * been active for LEAD_STALL_MS with no new thread event, while no agent it runs is logging work, is reported to
   * Main once per stall episode. An episode is its newest event: once the thread logs another, the next stall is
   * new. An episode counts as reported only once Main's conversation accepted the alert; unreadable logs never
   * alert, and a tick long after the last (sleep, clock jump) only re-baselines.
   */
  function watchStalls(now = Date.now()): Promise<{ alerted: string[] }> {
    watching ??= (async () => {
      const alerted: string[] = [];
      const gap = lastWatchAt === null ? 0 : now - lastWatchAt;
      lastWatchAt = now;
      if (gap < 0 || gap > LEAD_STALL_GAP_MS) return { alerted };
      const main = await deps.mainConversation?.().catch(() => null) ?? null;
      const leads = new Set(readRows().filter((row) => row.closedAt === null && row.leadThreadId).map((row) => row.leadThreadId!));
      for (const threadId of await deps.botConversations?.().catch(() => []) ?? []) leads.add(threadId);
      if (main) leads.delete(main);
      const threads = await liveThreads([...leads]);
      for (const threadId of leads) {
        const key = `stall:${threadId}`;
        const thread = threads.get(threadId);
        if (!thread) continue;
        const last = await lastEvent(thread);
        if (!last) continue;
        const looksStalled = leadStalled({ status: thread.status, pendingInteraction: thread.hasPendingInteraction === true, lastEventAt: last.at, now });
        if (!looksStalled || !leadStalled({ status: thread.status, pendingInteraction: thread.hasPendingInteraction === true, lastEventAt: last.at, now, childActivityAt: await childActivityAt(threadId) })) {
          // Working, waiting on live agents, or idle: forget the episode, so the next stall is reported.
          dropAck.run(key);
          continue;
        }
        if ((readAck.get(key) as { fingerprint: string } | undefined)?.fingerprint === last.episode) continue;
        const owner = await ownerOf(threadId);
        const text = formatStallAlert({ threadId, title: thread.title || thread.titleFallback || "", botName: owner ? deps.botName(owner) : null, quietMs: now - last.at });
        if (!main) {
          // Not recorded: once Main has a conversation, the next tick tells it. Logged once per episode.
          if (!unsent.has(`${key}:${last.episode}`)) bb.log.warn(`Worker board: ${text} (no Chief of Staff conversation to tell yet)`);
          unsent.add(`${key}:${last.episode}`);
          continue;
        }
        try {
          await sendFromThread(bb, { threadId: main, mode: sendMode(null), senderThreadId: threadId, input: frameStallAlert(text) });
          writeAck.run(key, last.episode, now);
          alerted.push(threadId);
        } catch (error) { bb.log.warn(`Worker board: stall alert for ${threadId}: ${errorText(error)}`); }
      }
      return { alerted };
    // Cleared in a later microtask: a tick that returns before its first await would otherwise clear the
    // guard before it is assigned, and leave it set for good.
    })().finally(() => { watching = null; });
    return watching;
  }

  bb.background.schedule("lead-stall-watch", LEAD_STALL_CRON, async () => {
    if (!(await settingsHandle.get()).workerBoardSweep) return;
    await watchStalls();
  });

  return {
    sweep,
    watchStalls,
    /** The board as the next sweep would see it, from live reads. Writes nothing. */
    board: async (now = Date.now()) => (await plan(now, { countTicks: false })).rows,
    plan,
    stored: readRows,
    /** One task's pull requests as the board reads them now (a bot's `done` is refused while one is open). */
    taskPullRequests: async (taskKey: string) => (await plan(Date.now(), { countTicks: false, taskKey, withArchived: true })).rows
      .filter((row) => row.prState !== null).map((row) => ({ number: row.prNumber, state: row.prState! })),
    /** Whether any agent the board tracks is running a turn or background work now (a question alone is not running). */
    agentsRunning: async () => {
      const ids = [...new Set(readRows().filter((row) => row.closedAt === null).map((row) => row.threadId))];
      const threads = await liveThreads(ids);
      // BB keeps a turn active while it waits on a question; waiting for Dhiyaan is not working.
      return [...threads.values()].some((thread) => !thread.hasPendingInteraction && sdkThreadBusy(thread));
    },
    /**
     * When the work on a task began: its earliest agent's creation, tracked or attached since the last
     * sweep (a worker the board has not swept yet still started the work), or null when it has none.
     */
    workStartedAt: async (taskKey: string) => {
      const attached = (await plan(Date.now(), { countTicks: false, taskKey, withArchived: true })).rows.filter((row) => row.taskKey === taskKey);
      const ids = [...new Set([...readRows().filter((row) => row.taskKey === taskKey), ...attached].map((row) => row.threadId))];
      const created = await Promise.all(ids.map((threadId) => bb.sdk.threads.get({ threadId }).then((thread) => thread.createdAt, () => null)));
      const times = created.filter((at): at is number => typeof at === "number");
      return times.length ? Math.min(...times) : null;
    },
    /** Threads the sweep tracks; idle-time auto-complete leaves them to it. */
    trackedThreadIds: () => new Set(readRows().filter((row) => row.closedAt === null).map((row) => row.threadId)),
  };
}
