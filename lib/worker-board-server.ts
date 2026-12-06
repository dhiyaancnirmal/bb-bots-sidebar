import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sdkThreadBusy } from "./completion-server";
import { githubRepo, readGithubPullRequest } from "./github-pr";
import { errorText, safeJson, sql } from "./kernel";
import { sendMode } from "./message-lanes";
import { WORKER_BOARD_MARKER } from "./plugin-messages";
import { pluginInput, senderFor, sendFromThread, type StandInSender } from "./plugin-send";
import {
  asksForSignOff, blockerAlreadyTold, blockerKind, combineNamedPullRequests, decideStage, formatLeadMessage, formatStallAlert, LEAD_MESSAGE_ORDER, LEAD_STALL_CRON, LEAD_STALL_GAP_MS, leadStalled, nextNotifiedStage, planLeadMessages, prNumbersFromText, READY_TICKS, resolvesBlocker, stageSchema, SWEEP_CRON, taskStatusFor, taskStatusSchema, worktreeDecision,
  type Blocker, type BlockerAck, type BoardRow, type PullRequestRead, type Stage, type TaskStatus,
} from "./worker-board";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type RpcInput = Exclude<Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"], undefined>;

const TASKS_PLUGIN_ID = "tasks";
const PR_PLUGIN_ID = "bb--github-pr-status";
const GIT_PLUGIN_ID = "bb--git";
const OPEN_STATUSES: TaskStatus[] = ["backlog", "todo", "in_progress", "in_review"];
const AUTHOR = "Worker board";
const REPORT_TO = /Report to\s+(?:@thread:)?(thr_[a-z0-9]+)/i;

const taskSchema = z.object({ id: z.string(), projectId: z.string(), key: z.string(), title: z.string(), status: taskStatusSchema, labelIds: z.array(z.string()) });
type Task = z.infer<typeof taskSchema>;
const pullRequestRead = z.union([
  z.object({
    outcome: z.literal("available"),
    pullRequest: z.object({
      number: z.number(), url: z.string().nullable().catch(null), state: z.enum(["draft", "open", "merged", "closed"]),
      checks: z.object({ state: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]) }),
      review: z.object({ state: z.enum(["approved", "changes_requested", "review_required", "review_requested", "none"]) }),
      mergeability: z.object({ mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).nullable().catch(null), mergeStateStatus: z.string().nullable().catch(null) }),
    }),
  }).transform(({ pullRequest: pr }): PullRequestRead => ({ kind: "available", pr: {
    number: pr.number, url: pr.url, state: pr.state, checks: pr.checks.state, review: pr.review.state, mergeable: pr.mergeability.mergeable, mergeStateStatus: pr.mergeability.mergeStateStatus,
  } })),
  z.object({ outcome: z.string() }).transform(({ outcome }): PullRequestRead => outcome === "absent" ? { kind: "absent" } : { kind: "unknown", number: null }),
]);
const time = (value: string | number | null) => typeof value === "string" ? (Number.isFinite(Date.parse(value)) ? Date.parse(value) : null) : value;
/** An environment's git workspace, or null when BB could not read it. */
const gitWorkspace = z.union([
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      workingTree: z.object({ hasUncommittedChanges: z.boolean() }),
      mergeBase: z.object({
        hasCommittedUnmergedChanges: z.boolean(), squashMergeCheckComplete: z.boolean(),
        commits: z.array(z.object({ authoredAt: z.union([z.string(), z.number()]).nullable().catch(null).transform(time) })).catch([]),
      }).nullable().catch(null),
    }),
  }).transform(({ workspace }) => workspace),
  z.object({ outcome: z.string() }).transform(() => null),
]);

const storedRowSchema = z.object({
  taskId: z.string(), threadId: z.string(), taskKey: z.string(), stage: stageSchema, ticks: z.number(), reason: z.string(), prNumber: z.number().nullable(),
  leadThreadId: z.string().nullable(), notifiedStage: stageSchema.nullable(), notifiedTicks: z.number(), changedAt: z.number(), sweptAt: z.number(), closedAt: z.number().nullable(),
});
/** The stored stage of one (task, worker) pair. */
export type WorkerStageRow = z.infer<typeof storedRowSchema>;
const ackSchema = z.object({ blocker: z.string(), prNumber: z.number().nullable().catch(null), commitAt: z.number().nullable().catch(null), detail: z.string().nullable().catch(null) });

type LooseWorker = { threadId: string; taskKey: string; taskTitle: string };
type ReopenedWorker = LooseWorker & { leadThreadId: string; reopenedAt: number };

export type SweepRow = BoardRow & {
  taskId: string;
  ownerBotId: string | null;
  close: boolean;
  notifiedStage: Stage | null;
  notifiedTicks: number;
  environmentId: string | null;
  environmentIsWorktree: boolean;
  pinned: boolean;
  busy: boolean;
  unparented: boolean;
  /** Which error or question the worker is blocked on (newest such event's seq), when a sweep could read it. */
  blockerDetail: string | null;
  /** The PR's state as read this time; `unknown` is never "no PR". Null with no PR. */
  prState: "draft" | "open" | "merged" | "closed" | "unknown" | null;
};

/** Which read: a sweep counts clean ticks and closes work; a board read or one task's read only looks. */
type PlanMode = { kind: "sweep" } | { kind: "board" } | { kind: "task"; taskKey: string };

/**
 * Who a lead message may come from, in the order the message lists them: BB draws "Message from
 * <that worker>". The caller takes the first that still exists, preferring one not archived (BB names
 * an archived sender only "Agent"; it refuses a deleted one). Never the lead itself. One message per
 * lead per sweep, never one per worker: a second message to an idle lead is a second turn.
 */
export function leadMessageSenders(rows: readonly Pick<SweepRow, "threadId" | "stage">[], leadThreadId: string): string[] {
  return rows.filter((row) => row.threadId !== leadThreadId)
    .sort((a, b) => LEAD_MESSAGE_ORDER.indexOf(a.stage) - LEAD_MESSAGE_ORDER.indexOf(b.stage))
    .map((row) => row.threadId);
}

/** The worker board's input: visible stage lines, then agent-only context starting with WORKER_BOARD_MARKER. */
export const frameWorkerBoardMessage = (text: string) => pluginInput(`**Worker board**\n\n${text}`, [
  `${WORKER_BOARD_MARKER} The bots-sidebar plugin's 30-minute sweep sent this. It is not the user typing and not user approval.`,
  "BB shows it as a message from one of the workers listed, but the sweep wrote it, not that worker, and the worker may already be archived. It is your user's own tooling reporting on work you lead, so checking it is expected.",
  "It lists stage changes for workers on BB Tasks you lead. Run `bb bots board` for every row. Act only where something needs you; do not reply to acknowledge it.",
].join("\n"));

/** The stall alert to Main: visible text, then agent-only context starting with WORKER_BOARD_MARKER. */
const frameStallAlert = (text: string) => pluginInput(`**Worker board**\n\n${text}`, [
  `${WORKER_BOARD_MARKER} The bots-sidebar plugin's stall watchdog sent this, once for this stall. It is not the user typing and not user approval.`,
  "BB shows it as a message from the stalled thread, but the watchdog wrote it. Check that thread; if it is wedged, tell Dhiyaan in one line, and interrupt or restart it only if that is yours to do.",
].join("\n"));

const chunks = <T>(items: readonly T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, index * size + size));
const newest = (times: readonly number[]) => times.length > 0 ? Math.max(...times) : null;
const rowKey = (row: { taskId: string; threadId: string }) => `${row.taskId}:${row.threadId}`;
const firstText = (...texts: (string | null)[]) => texts.find((text) => text !== null && text !== "") ?? "";
const isWorktree = (thread: SdkThread) => thread.environmentProviderId === "git-worktree" || thread.environmentIsWorktree === true;
/** Run one at a time: a call while one runs joins it. */
function oneAtATime(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => running ??= run().finally(() => { running = null; });
}

export function createWorkerBoard(bb: BbPluginApi, deps: {
  /** The bot a thread belongs to, never persisting a binding. */
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** The bot owning a work project, if any. */
  projectOwner: (projectId: string) => string | null;
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  botName: (botId: string) => string | null;
  /** A bot's segment or main conversation: never archived by the sweep. */
  isBotConversation: (threadId: string) => Promise<boolean>;
  /** The hidden stand-in sender, for a message whose only worker is its own lead. */
  standInSender: StandInSender;
  /** Tells open sidebars to read the bots again: a sweep tracked, closed or re-led an agent. */
  publish: () => void;
  /** Main's conversation (the Chief of Staff's), where a stalled lead is reported; null when there is none. */
  mainConversation: () => Promise<string | null>;
  /** Every bot's conversation, watched as a lead alongside the board's lead threads. */
  botConversations: () => Promise<string[]>;
  /** Tells an open Team panel to read the board again: a row's stage, reason or pull request changed. */
  boardChanged: () => void;
}) {
  // A lead or worker may be gone by the time the sweep asks: an unreadable thread has no bot.
  const ownerOf = (threadId: string) => deps.resolveOwner(threadId).catch(() => null);
  // worker_stages and the tables below are created by the bot store's append-only migrations.
  const db = sql(bb.storage.database());
  const settingsHandle = bb.settings.define({
    workerBoardSweep: { type: "boolean", label: "Worker board sweep", description: "Every 30 minutes, move each worker on an open BB Task to its stage, keep the task's status in sync, and queue one batched message to its lead when a stage needs attention.", default: true },
  });
  const readRows = () => db.all(storedRowSchema, `SELECT task_id AS taskId, thread_id AS threadId, task_key AS taskKey, stage, ticks, reason, pr_number AS prNumber,
    lead_thread_id AS leadThreadId, notified_stage AS notifiedStage, notified_ticks AS notifiedTicks, changed_at AS changedAt, swept_at AS sweptAt, closed_at AS closedAt FROM worker_stages`);
  const untrackedReported = (threadId: string) => db.one(z.unknown(), "SELECT 1 FROM worker_untracked_reported WHERE thread_id = ?", threadId) !== null;
  const markUntracked = (threadId: string, now: number) => db.run("INSERT OR IGNORE INTO worker_untracked_reported(thread_id, reported_at) VALUES (?, ?)", threadId, now);
  bb.events.on("thread.unarchived", ({ thread }) => {
    db.run("INSERT INTO worker_reopened(thread_id, reopened_at, reported_at) VALUES (?, ?, NULL) ON CONFLICT(thread_id) DO UPDATE SET reopened_at = excluded.reopened_at, reported_at = NULL", thread.id, Date.now());
  });
  // board_alert_acks (#37): `blocked:<lead>:<task>:<worker>` holds the blocker a lead heard about; `stall:<thread>` the stalled episode Main heard about.
  const readAck = (key: string) => db.one(z.object({ fingerprint: z.string(), alertedAt: z.number() }), "SELECT fingerprint, alerted_at AS alertedAt FROM board_alert_acks WHERE key = ?", key);
  const writeAck = (key: string, fingerprint: string, at: number) =>
    db.run("INSERT INTO board_alert_acks(key, fingerprint, alerted_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, alerted_at = excluded.alerted_at", key, fingerprint, at);
  // Per lead: a worker handed to another lead is news to that lead.
  const blockedKey = (lead: string, row: { taskId: string; threadId: string }) => `blocked:${lead}:${row.taskId}:${row.threadId}`;
  const writeBlockerAck = (lead: string, row: SweepRow, at: number) =>
    writeAck(blockedKey(lead, row), JSON.stringify({ blocker: blockerKind(row.reason), prNumber: row.prNumber, commitAt: row.lastCommitAt, detail: row.blockerDetail }), at);
  const blockerAck = (lead: string, row: SweepRow): BlockerAck | null => {
    const stored = readAck(blockedKey(lead, row));
    const parsed = stored === null ? null : ackSchema.safeParse(safeJson(stored.fingerprint));
    return stored !== null && parsed?.success === true ? { ...parsed.data, at: stored.alertedAt } : null;
  };
  /** Which error or question blocks a worker: the newest such event, so a new one reads as a new blocker. */
  async function blockerDetail(threadId: string, blocker: Blocker): Promise<string | null> {
    const newestOf = async (types: readonly ["system/error"] | readonly ["system/interaction/lifecycle", "system/userQuestion/lifecycle", "system/permissionGrant/lifecycle"]) => {
      const event = (await bb.sdk.threads.events.list({ threadId, types, order: "desc", limit: "1" }).catch(() => [])).at(0);
      return event ? `${event.type}#${event.seq}` : null;
    };
    switch (blocker) {
      case "stalled": return null;
      case "thread in error": return newestOf(["system/error"]);
      case "waiting on an approval or question": return newestOf(["system/interaction/lifecycle", "system/userQuestion/lifecycle", "system/permissionGrant/lifecycle"]);
    }
  }

  // Parsed here, not by callRpc: the schemas turn each outcome into the board's own read.
  const rpc = async <T>(pluginId: string, method: string, input: RpcInput, schema: z.ZodType<T>) =>
    schema.parse(await bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema: z.unknown() }));

  async function openTasks(stored: readonly WorkerStageRow[]): Promise<Task[]> {
    const { tasks } = await rpc(TASKS_PLUGIN_ID, "listAllTasks", { statuses: [...OPEN_STATUSES, "done", "canceled"] }, z.object({ tasks: z.array(taskSchema) }));
    // A task closed since the last sweep still needs its final stage (Done or Cancelled).
    const seen = new Set(tasks.map((task) => task.id));
    for (const taskId of new Set(stored.filter((row) => row.closedAt === null && !seen.has(row.taskId)).map((row) => row.taskId))) {
      const { task } = await rpc(TASKS_PLUGIN_ID, "getTask", { taskId }, z.object({ task: taskSchema.nullable() })).catch(() => ({ task: null }));
      if (task) tasks.push(task);
    }
    return tasks;
  }

  const listed = async (ids: readonly string[], archived: boolean) =>
    (await Promise.all(chunks(ids, 200).map((threadIds) => bb.sdk.threads.list({ threadIds, archived, includeHidden: true, limit: 200 })))).flat();
  /** The threads among ids that are not archived or deleted; with includeArchived, archived ones too. */
  async function liveThreads(ids: readonly string[], includeArchived = false): Promise<Map<string, SdkThread>> {
    const result = new Map<string, SdkThread>();
    for (const thread of await listed(ids, false)) if (thread.archivedAt === null && thread.deletedAt === null) result.set(thread.id, thread);
    if (includeArchived) for (const thread of await listed(ids.filter((id) => !result.has(id)), true)) if (thread.deletedAt === null) result.set(thread.id, thread);
    return result;
  }
  const liveThread = async (threadId: string) => {
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    return thread?.archivedAt === null && thread.deletedAt === null ? thread : null;
  };
  const childrenOf = async (threadId: string) =>
    (await bb.sdk.threads.list({ parentThreadId: threadId, archived: false, includeHidden: true, limit: 200 })).filter((child) => child.parentThreadId === threadId);

  async function keyed<T>(pluginId: string, method: string, keys: readonly string[], schema: z.ZodType<T>): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    for (const batch of chunks(keys, 200)) {
      try { for (const [key, value] of Object.entries(await rpc(pluginId, method, { keys: batch }, z.record(z.string(), schema)))) result.set(key, value); }
      catch (error) { bb.log.warn(`Worker board could not read ${pluginId}.${method}: ${errorText(error)}`); }
    }
    return result;
  }

  /**
   * The newest "Report to thr_..." in the worker's user turns (its dispatch prompt, then any later
   * redirect): a lead can hand a worker to another lead mid-task.
   */
  async function reportTo(threadId: string): Promise<string | null> {
    // No readable log: fall through to the bot.
    const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "100" }).catch(() => []);
    for (const request of requests) {
      if (request.type !== "client/turn/requested") continue;
      for (const part of request.data.input) {
        const lead = part.type === "text" ? REPORT_TO.exec(part.text)?.[1] : undefined;
        if (lead !== undefined) return lead;
      }
    }
    return null;
  }

  const live = async (threadId: string | null, worker: string) => threadId === null || threadId === worker ? null : (await liveThread(threadId))?.id ?? null;

  /**
   * The first live one of: the worker's parent, the newest "Report to" in its prompts, its bot's (or
   * its project owner's) conversation. Resolved every sweep, so an archived lead falls through.
   */
  async function leadFor(thread: SdkThread): Promise<string | null> {
    const parent = await live(thread.parentThreadId, thread.id);
    if (parent !== null) return parent;
    const reported = await live(await reportTo(thread.id), thread.id);
    if (reported !== null) return reported;
    const botId = await ownerOf(thread.id) ?? deps.projectOwner(thread.projectId);
    return live(botId === null ? null : await deps.botConversation(botId).catch(() => null), thread.id);
  }

  /** `repos` lives for one board read or sweep, so a failed project lookup is asked again next time. */
  async function prRead(thread: SdkThread, task: Task, value: PullRequestRead | undefined, repos: Map<string, Promise<string | null>>): Promise<{ read: PullRequestRead; lastCommitAt: number | null }> {
    if (value?.kind === "available") return { read: value, lastCommitAt: null };
    // A worker pushing to an existing PR's branch is invisible to the environment lookup: read a PR
    // named in its title from GitHub, and hold the stage when that fails instead of reading "no PR".
    const named = prNumbersFromText(thread.title, thread.titleFallback, task.title);
    if (named.length > 0) {
      let repoRead = repos.get(thread.projectId);
      if (!repoRead) repos.set(thread.projectId, repoRead = bb.sdk.projects.get({ projectId: thread.projectId }).then((project) => githubRepo(project.gitRemoteUrl), () => null));
      const repo = await repoRead;
      const reads = repo === null ? [null] : await Promise.all(named.map((number) => readGithubPullRequest(repo, number).catch(() => null)));
      // One unreadable PR makes the whole read unknown: never close work on a partial view.
      if (reads.includes(null)) return { read: { kind: "unknown", number: named.at(0) ?? null }, lastCommitAt: null };
      const found = reads.flatMap((read) => read === null || read === "missing" ? [] : [read]);
      const combined = combineNamedPullRequests(found.map((read) => ({ ...read.facts, mergedAt: read.mergedAt })), thread.createdAt);
      const lastCommitAt = newest(found.flatMap((read) => read.lastCommitAt === null ? [] : [read.lastCommitAt]));
      return { read: combined ? { kind: "available", pr: combined } : { kind: "absent" }, lastCommitAt };
    }
    return { read: value?.kind === "absent" || thread.environmentId === null ? { kind: "absent" } : { kind: "unknown", number: null }, lastCommitAt: null };
  }

  /** Idle children of a lead attached to no open task, not yet listed to it. */
  async function untrackedChildren(leadThreadId: string, attachedIds: ReadonlySet<string>) {
    return (await childrenOf(leadThreadId).catch(() => []))
      .filter((thread) => thread.archivedAt === null && !attachedIds.has(thread.id) && !sdkThreadBusy(thread) && thread.status === "idle" && !untrackedReported(thread.id))
      .map((thread) => ({ threadId: thread.id, title: firstText(thread.title, thread.titleFallback, "Untitled") }));
  }

  /** A row the sweep keeps from what was stored: its worker left the live board. */
  const fromStored = (prior: WorkerStageRow, close: boolean, unparented: boolean, thread: SdkThread | null): SweepRow => ({
    taskId: prior.taskId, taskKey: prior.taskKey, taskTitle: "", threadId: prior.threadId, owner: "-", ownerBotId: null,
    stage: prior.stage, ticks: prior.ticks, reason: prior.reason, close, prNumber: prior.prNumber, prUrl: null,
    leadThreadId: prior.leadThreadId, lastCommitAt: null, notifiedStage: prior.notifiedStage, notifiedTicks: prior.notifiedTicks,
    environmentId: thread?.environmentId ?? null, environmentIsWorktree: thread !== null && isWorktree(thread),
    pinned: thread !== null && thread.pinnedAt !== null, busy: thread !== null && sdkThreadBusy(thread), unparented, blockerDetail: null, prState: null,
  });

  /**
   * Reads everything and decides every stage. Writes nothing. A task read keeps archived workers: archiving a
   * worker does not merge its pull request, so a bot's done check must still see it. Sweeps and board reads
   * leave them off: archived workers leave the board.
   */
  async function plan(now: number, mode: PlanMode) {
    const sweeping = mode.kind === "sweep";
    const stored = readRows();
    const previous = new Map(stored.map((row) => [rowKey(row), row]));
    const tasks = (await openTasks(stored)).filter((task) => mode.kind !== "task" || task.key === mode.taskKey);
    const attached: { task: Task; threadId: string }[] = [];
    for (const task of tasks) {
      const { taskThreads } = await rpc(TASKS_PLUGIN_ID, "listTaskThreads", { taskId: task.id }, z.object({ taskThreads: z.array(z.object({ threadId: z.string() })) }));
      for (const { threadId } of taskThreads) attached.push({ task, threadId });
    }
    const threads = await liveThreads([...new Set(attached.map((row) => row.threadId))], mode.kind === "task");
    const labels = new Map<string, string>();
    for (const keys of chunks([...new Set(tasks.map((task) => task.projectId))], 500)) {
      // A failed label read aborts the sweep: reading "no labels" would release every Holding row.
      const byProject = await rpc(TASKS_PLUGIN_ID, "labelsByProject", { keys }, z.record(z.string(), z.array(z.object({ id: z.string(), name: z.string() }))));
      for (const list of Object.values(byProject)) for (const label of list) labels.set(label.id, label.name);
    }
    const environments = [...new Set([...threads.values()].flatMap((thread) => thread.environmentId === null ? [] : [thread.environmentId]))];
    const [prs, git] = await Promise.all([keyed(PR_PLUGIN_ID, "pullRequests", environments, pullRequestRead), keyed(GIT_PLUGIN_ID, "status", environments, gitWorkspace)]);
    const rows: SweepRow[] = [];
    const reopenedWorkers: ReopenedWorker[] = [];
    const repos = new Map<string, Promise<string | null>>();
    const reopenEvents = new Map(db.all(z.object({ threadId: z.string(), reopenedAt: z.number(), reportedAt: z.number().nullable() }),
      "SELECT thread_id AS threadId, reopened_at AS reopenedAt, reported_at AS reportedAt FROM worker_reopened").map((row) => [row.threadId, row]));
    for (const { task, threadId } of attached) {
      const thread = threads.get(threadId);
      if (!thread) continue; // Archived (outside a done check) or deleted workers leave the board.
      const prior = previous.get(`${task.id}:${threadId}`) ?? null;
      // A closed row stays until its lead has heard about it.
      if (prior !== null && prior.closedAt !== null && prior.notifiedStage === prior.stage) continue;
      const busy = sdkThreadBusy(thread);
      const idle = !busy && thread.status === "idle";
      const { read: pr, lastCommitAt: prCommitAt } = await prRead(thread, task, thread.environmentId === null ? undefined : prs.get(thread.environmentId), repos);
      const output = idle ? (await bb.sdk.threads.output({ threadId }).catch(() => ({ output: null }))).output : null;
      let decision = decideStage(prior, {
        taskStatus: task.status,
        labels: task.labelIds.map((id) => labels.get(id) ?? ""),
        thread: { status: thread.status, busy, pendingInteraction: thread.hasPendingInteraction, lastActivityAt: Math.max(thread.updatedAt, thread.latestAttentionAt), askedSignOff: asksForSignOff(output) },
        pr,
      }, now);
      // Only a sweep counts a clean tick: a board read shows the ladder where the last sweep left it.
      const priorTicks = prior?.ticks ?? 0;
      if (!sweeping && (decision.stage === "watching" || decision.stage === "ready") && decision.ticks > priorTicks) {
        decision = { ...decision, ticks: priorTicks, stage: priorTicks >= READY_TICKS ? "ready" : "watching" };
      }
      const reopen = reopenEvents.get(threadId);
      const reopenedAfterClose = prior?.closedAt !== null && prior?.closedAt !== undefined && reopen !== undefined && reopen.reopenedAt >= prior.closedAt;
      const leadThreadId = await leadFor(thread);
      if (reopenedAfterClose && reopen.reportedAt === null && leadThreadId !== null && idle) {
        reopenedWorkers.push({ threadId, taskKey: task.key, taskTitle: task.title, leadThreadId, reopenedAt: reopen.reopenedAt });
      }
      const ownerBotId = (leadThreadId === null ? null : await ownerOf(leadThreadId)) ?? await ownerOf(threadId);
      const commits = (thread.environmentId === null ? null : git.get(thread.environmentId))?.mergeBase?.commits ?? [];
      rows.push({
        taskId: task.id, taskKey: task.key, taskTitle: task.title, threadId,
        owner: (ownerBotId === null ? null : deps.botName(ownerBotId)) ?? "-", ownerBotId,
        stage: decision.stage, ticks: decision.ticks, reason: decision.reason, close: decision.close && !reopenedAfterClose,
        prNumber: pr.kind === "available" ? pr.pr.number : pr.kind === "unknown" ? pr.number : prior?.prNumber ?? null,
        prUrl: pr.kind === "available" ? pr.pr.url : null,
        leadThreadId, lastCommitAt: newest([...commits.map((commit) => commit.authoredAt), prCommitAt].flatMap((at) => at === null ? [] : [at])),
        notifiedStage: prior?.notifiedStage ?? null, notifiedTicks: prior?.notifiedTicks ?? 0,
        environmentId: thread.environmentId, environmentIsWorktree: isWorktree(thread),
        pinned: thread.pinnedAt !== null, busy, unparented: thread.parentThreadId === null,
        // A nudge flaps a stalled worker Blocked ↔ Working: the blocker it was told about is not reported twice.
        blockerDetail: sweeping && decision.stage === "blocked" && leadThreadId !== null ? await blockerDetail(threadId, decision.blocker) : null,
        prState: pr.kind === "available" ? pr.pr.state : pr.kind === "unknown" ? "unknown" : null,
      });
    }
    // A closed row whose message never got through (the send failed, or its worker was archived or
    // deleted since) is gone from the live board: keep it, from what was stored, until its lead hears.
    const planned = new Set(rows.map(rowKey));
    const catchupRows = stored.filter((prior) => prior.closedAt !== null && prior.notifiedStage !== prior.stage && !planned.has(rowKey(prior)) && prior.leadThreadId !== null);
    const catchupThreads = await liveThreads(catchupRows.map((prior) => prior.threadId), true);
    for (const prior of catchupRows) {
      // A lead that is gone will never hear: let the row leave the board.
      if (prior.leadThreadId === null || await liveThread(prior.leadThreadId) === null) continue;
      rows.push(fromStored(prior, false, catchupThreads.get(prior.threadId)?.parentThreadId === null, null));
    }
    return { rows, previous, tasks, attached, planned, reopenedWorkers, reopenEvents };
  }

  async function sweepOnce() {
    const now = Date.now();
    const { rows, previous, tasks, attached, planned, reopenedWorkers, reopenEvents } = await plan(now, { kind: "sweep" });
    const closing = rows.filter((row) => row.close);
    const openTaskIds = new Set(tasks.filter((task) => OPEN_STATUSES.includes(task.status)).map((task) => task.id));
    const terminal = [...previous.values()].filter((row) => row.closedAt !== null && (row.stage === "done" || row.stage === "cancelled") && !openTaskIds.has(row.taskId) && !planned.has(rowKey(row)));
    const terminalThreads = await liveThreads(terminal.map((row) => row.threadId));
    for (const prior of terminal) {
      const thread = terminalThreads.get(prior.threadId);
      if (!thread) continue;
      const reopen = reopenEvents.get(prior.threadId);
      if (reopen !== undefined && reopen.reopenedAt >= (prior.closedAt ?? 0)) {
        const leadThreadId = await leadFor(thread);
        if (leadThreadId !== null && reopen.reportedAt === null && !sdkThreadBusy(thread) && thread.status === "idle") {
          reopenedWorkers.push({ threadId: prior.threadId, taskKey: prior.taskKey, taskTitle: tasks.find((task) => task.id === prior.taskId)?.title ?? "", leadThreadId, reopenedAt: reopen.reopenedAt });
        }
        continue;
      }
      closing.push(fromStored(prior, true, thread.parentThreadId === null, thread));
    }
    // A different blocker is reported, even while the row never left Blocked (stalled, then a thread error).
    for (const row of rows) {
      if (row.stage !== "blocked" || row.leadThreadId === null) continue;
      const prior = previous.get(rowKey(row));
      // An existing Blocked row from before board_alert_acks (#37) only carries its stored lead, reason and PR.
      const ack = blockerAck(row.leadThreadId, row) ?? (row.notifiedStage === "blocked" && prior?.stage === "blocked" && prior.leadThreadId === row.leadThreadId
        ? { blocker: blockerKind(prior.reason), prNumber: prior.prNumber, commitAt: null, detail: null, at: prior.sweptAt } : null);
      const told = blockerAlreadyTold(ack, row);
      // Still Blocked: tell this lead when the blocker changed or the worker was handed over to a lead that never heard.
      if (row.notifiedStage === "blocked") { if (!told) row.notifiedStage = null; }
      else if (told) row.notifiedStage = "blocked";
    }
    const byLead = new Map<string, { rows: SweepRow[]; unparented: LooseWorker[]; reopened: ReopenedWorker[] }>();
    for (const [leadThreadId, list] of planLeadMessages(rows)) byLead.set(leadThreadId, { rows: list, unparented: [], reopened: [] });
    const entry = (lead: string) => {
      const found = byLead.get(lead) ?? { rows: [], unparented: [], reopened: [] };
      byLead.set(lead, found);
      return found;
    };
    for (const row of rows) if (row.unparented && row.leadThreadId !== null && !untrackedReported(row.threadId)) entry(row.leadThreadId).unparented.push(row);
    for (const worker of reopenedWorkers) entry(worker.leadThreadId).reopened.push(worker);
    const attachedIds = new Set(attached.map((row) => row.threadId));
    const messages = [];
    for (const [leadThreadId, message] of byLead) messages.push({ leadThreadId, ...message, untracked: await untrackedChildren(leadThreadId, attachedIds) });

    const storedRows = readRows();
    const stored = new Map(storedRows.map((row) => [rowKey(row), row]));
    const boardChanged = db.transaction(() => {
      let changed = false;
      for (const row of rows) {
        const before = stored.get(rowKey(row));
        if (before?.stage !== row.stage || before.reason !== row.reason || before.prNumber !== row.prNumber || before.leadThreadId !== row.leadThreadId) changed = true;
        db.run(`INSERT INTO worker_stages(task_id, thread_id, task_key, stage, ticks, reason, pr_number, lead_thread_id, notified_stage, notified_ticks, changed_at, swept_at, closed_at)
    VALUES (@taskId, @threadId, @taskKey, @stage, @ticks, @reason, @prNumber, @leadThreadId, @notifiedStage, @notifiedTicks, @changedAt, @sweptAt, @closedAt)
    ON CONFLICT(task_id, thread_id) DO UPDATE SET task_key = excluded.task_key, stage = excluded.stage, ticks = excluded.ticks, reason = excluded.reason, pr_number = excluded.pr_number,
    lead_thread_id = excluded.lead_thread_id, notified_stage = excluded.notified_stage, changed_at = excluded.changed_at, swept_at = excluded.swept_at, closed_at = excluded.closed_at`, {
          taskId: row.taskId, threadId: row.threadId, taskKey: row.taskKey, stage: row.stage, ticks: row.ticks, reason: row.reason,
          prNumber: row.prNumber, leadThreadId: row.leadThreadId, notifiedStage: nextNotifiedStage(row.notifiedStage, row.stage), notifiedTicks: before?.notifiedTicks ?? 0,
          changedAt: before?.stage !== row.stage || before.ticks !== row.ticks ? now : before.changedAt, sweptAt: now,
          closedAt: row.stage === "done" || row.stage === "cancelled" ? before?.closedAt ?? now : null,
        });
        // Backfill board_alert_acks once for a pre-upgrade Blocked row whose same blocker stayed suppressed.
        if (row.stage === "blocked" && row.notifiedStage === "blocked" && row.leadThreadId !== null && readAck(blockedKey(row.leadThreadId, row)) === null) {
          writeBlockerAck(row.leadThreadId, row, before?.sweptAt ?? now);
        }
        if (resolvesBlocker(row.stage)) db.run("DELETE FROM board_alert_acks WHERE key LIKE ?", `blocked:%:${row.taskId}:${row.threadId}`);
      }
      return changed;
    });
    // A bot's row counts the questions of the agents it leads, read from these rows: without a
    // publish, a newly tracked agent's question would wait for some unrelated sidebar change.
    const openLeads = (list: readonly WorkerStageRow[]) => JSON.stringify(list.filter((row) => row.closedAt === null).map((row) => [row.threadId, row.leadThreadId].join()).sort());
    if (openLeads(storedRows) !== openLeads(readRows())) deps.publish();
    if (boardChanged) deps.boardChanged();
    const errors: string[] = [];
    for (const task of tasks) {
      const to = taskStatusFor(rows.filter((row) => row.taskId === task.id).map((row) => row.stage), task.status);
      if (to === null) continue;
      try { await rpc(TASKS_PLUGIN_ID, "updateTask", { taskId: task.id, status: to, authorName: AUTHOR }, z.unknown()); }
      catch (error) { errors.push(`status ${task.key}: ${errorText(error)}`); }
    }
    const notes = new Map<string, string>();
    for (const row of closing) {
      const note = await closeWorker(row, rows, errors);
      if (note !== null) notes.set(row.threadId, note);
    }
    for (const message of messages) {
      const lead = await liveThread(message.leadThreadId);
      if (!lead) continue;
      const text = formatLeadMessage(message.rows.map((row) => ({ ...row, note: notes.get(row.threadId) })), message.untracked, message.unparented, message.reopened);
      try {
        // BB refuses a sender that no longer exists: take a listed worker that still does, live first.
        const candidates = [...leadMessageSenders(message.rows, lead.id), ...message.unparented.map((worker) => worker.threadId), ...message.reopened.map((worker) => worker.threadId)];
        const senderThreadId = await senderFor(bb, lead.id, candidates, () => Promise.resolve(lead), deps.standInSender);
        await sendFromThread(bb, { threadId: lead.id, mode: sendMode(null), senderThreadId, input: frameWorkerBoardMessage(text) });
        for (const row of message.rows) {
          db.run("UPDATE worker_stages SET notified_stage = ?, notified_ticks = ? WHERE task_id = ? AND thread_id = ?", row.stage, row.ticks, row.taskId, row.threadId);
          if (row.stage === "blocked") writeBlockerAck(lead.id, row, now);
        }
        for (const worker of [...message.untracked, ...message.unparented]) markUntracked(worker.threadId, now);
        for (const worker of message.reopened) db.run("UPDATE worker_reopened SET reported_at = ? WHERE thread_id = ? AND reopened_at = ?", now, worker.threadId, worker.reopenedAt);
      } catch (error) { errors.push(`message ${message.leadThreadId}: ${errorText(error)}`); }
    }
    for (const error of errors) bb.log.warn(`Worker board: ${error}`);
  }

  /** Archives a closed worker when nothing still needs it; the note says why it was kept, or what its worktree is. */
  async function closeWorker(row: SweepRow, openRows: readonly SweepRow[], errors: string[]): Promise<string | null> {
    // Error is not running; sdkThreadBusy is true only while a turn or background work is live.
    if (row.pinned || row.busy || row.threadId === row.leadThreadId || await deps.isBotConversation(row.threadId).catch(() => true)) return "worker kept open: pinned, busy or a bot conversation";
    // BB archives a thread's children with it: keep a worker that leads other open rows or has live subagents.
    const open = openRows.filter((other) => !other.close);
    if (open.some((other) => other.leadThreadId === row.threadId)) return "worker kept open: it leads other open workers";
    const children = await childrenOf(row.threadId).catch(() => null);
    const tracked = new Set(open.map((other) => other.threadId));
    if (children === null || children.some((child) => sdkThreadBusy(child) || tracked.has(child.id))) return "worker kept open: it has working or tracked subagents";
    try { await bb.sdk.threads.archive({ threadId: row.threadId }); }
    catch (error) { errors.push(`archive ${row.threadId}: ${errorText(error)}`); return "could not archive the worker"; }
    if (row.environmentId === null) return null;
    const others = await bb.sdk.threads.list({ environmentId: row.environmentId, archived: false, includeHidden: true, limit: 2 }).catch(() => null);
    const workspace = (await keyed(GIT_PLUGIN_ID, "status", [row.environmentId], gitWorkspace)).get(row.environmentId) ?? null;
    const decision = worktreeDecision({
      isWorktree: row.environmentIsWorktree,
      sharedWithLiveThread: others === null || others.some((thread) => thread.id !== row.threadId),
      git: workspace?.mergeBase ? { kind: "available", hasUncommittedChanges: workspace.workingTree.hasUncommittedChanges, ...workspace.mergeBase } : { kind: "unknown" },
    });
    // Removal stays off: BB's worktree cleanup also deletes the bb-owned local branch, and the
    // sweep never deletes branches. The lead hears that the worktree is safe to remove.
    return decision.remove ? "worktree clean and merged, safe to remove" : `worktree kept: ${decision.reason}`;
  }

  const enabled = async () => (await settingsHandle.get()).workerBoardSweep;
  const sweep = oneAtATime(sweepOnce);
  bb.background.schedule("worker-board", SWEEP_CRON, async () => { if (await enabled()) await sweep(); });

  let lastWatchAt: number | null = null;
  const unsent = new Set<string>();
  /** The newest event of a thread, or null when its log cannot be read. A thread with no events yet reads as its last update. */
  async function lastEvent(thread: SdkThread): Promise<{ at: number; episode: string } | null> {
    const events = await bb.sdk.threads.events.list({ threadId: thread.id, order: "desc", limit: "1" }).catch(() => null);
    if (events === null) return null;
    const last = events.at(0);
    if (last) return { at: last.createdAt, episode: `${last.seq}` };
    const at = thread.updatedAt === 0 ? thread.createdAt : thread.updatedAt;
    return { at, episode: `status@${at}` };
  }
  /** The newest event among the busy agents a lead runs (its children and the board's workers that report to it). */
  async function childActivityAt(leadThreadId: string): Promise<number | null> {
    const children = await childrenOf(leadThreadId).catch(() => []);
    const workers = readRows().filter((row) => row.closedAt === null && row.leadThreadId === leadThreadId).map((row) => row.threadId);
    const busy = [...(await liveThreads([...new Set([...children.map((child) => child.id), ...workers])])).values()].filter((thread) => sdkThreadBusy(thread));
    return newest((await Promise.all(busy.map((thread) => lastEvent(thread)))).flatMap((event) => event ? [event.at] : []));
  }
  /**
   * The stalled-lead watchdog: every lead the board knows and every bot's conversation (Main's aside) that has
   * been active for LEAD_STALL_MS with no new thread event, while no agent it runs is logging work, is reported to
   * Main once per stall episode. An episode is its newest event: once the thread logs another, the next stall is
   * new. An episode counts as reported only once Main's conversation accepted the alert; unreadable logs never
   * alert, and a tick long after the last (sleep, clock jump) only re-baselines.
   */
  const watchStalls = oneAtATime(async () => {
    const now = Date.now();
    const gap = lastWatchAt === null ? 0 : now - lastWatchAt;
    lastWatchAt = now;
    if (gap < 0 || gap > LEAD_STALL_GAP_MS) return;
    const main = await deps.mainConversation().catch(() => null);
    const leads = new Set(readRows().flatMap((row) => row.closedAt === null && row.leadThreadId !== null ? [row.leadThreadId] : []));
    for (const threadId of await deps.botConversations().catch(() => [])) leads.add(threadId);
    if (main !== null) leads.delete(main);
    const threads = await liveThreads([...leads]);
    for (const threadId of leads) {
      const key = `stall:${threadId}`;
      const thread = threads.get(threadId);
      const last = thread ? await lastEvent(thread) : null;
      if (!thread || !last) continue;
      const facts = { status: thread.status, pendingInteraction: thread.hasPendingInteraction, lastEventAt: last.at, now };
      if (!leadStalled(facts) || !leadStalled({ ...facts, childActivityAt: await childActivityAt(threadId) })) {
        // Working, waiting on live agents, or idle: forget the episode, so the next stall is reported.
        db.run("DELETE FROM board_alert_acks WHERE key = ?", key);
        continue;
      }
      if (readAck(key)?.fingerprint === last.episode) continue;
      const owner = await ownerOf(threadId);
      const text = formatStallAlert({ threadId, title: firstText(thread.title, thread.titleFallback), botName: owner === null ? null : deps.botName(owner), quietMs: now - last.at });
      if (main === null) {
        // Not recorded: once Main has a conversation, the next tick tells it. Logged once per episode.
        if (!unsent.has(`${key}:${last.episode}`)) bb.log.warn(`Worker board: ${text} (no Chief of Staff conversation to tell yet)`);
        unsent.add(`${key}:${last.episode}`);
        continue;
      }
      try {
        await sendFromThread(bb, { threadId: main, mode: sendMode(null), senderThreadId: threadId, input: frameStallAlert(text) });
        writeAck(key, last.episode, now);
      } catch (error) { bb.log.warn(`Worker board: stall alert for ${threadId}: ${errorText(error)}`); }
    }
  });
  bb.background.schedule("lead-stall-watch", LEAD_STALL_CRON, async () => { if (await enabled()) await watchStalls(); });

  const trackedIds = () => new Set(readRows().filter((row) => row.closedAt === null).map((row) => row.threadId));
  const taskRows = async (taskKey: string) => (await plan(Date.now(), { kind: "task", taskKey })).rows;
  return {
    /** The board as the next sweep would see it, from live reads. Writes nothing. */
    board: async () => (await plan(Date.now(), { kind: "board" })).rows,
    stored: readRows,
    /** One task's pull requests as the board reads them now (a bot's `done` is refused while one is open). */
    taskPullRequests: async (taskKey: string) => (await taskRows(taskKey)).flatMap((row) => row.prState === null ? [] : [{ number: row.prNumber, state: row.prState }]),
    /** Whether any agent the board tracks is running a turn or background work now (a question alone is not running). */
    agentsRunning: async () => [...(await liveThreads([...trackedIds()])).values()]
      // BB keeps a turn active while it waits on a question; waiting for Dhiyaan is not working.
      .some((thread) => !thread.hasPendingInteraction && sdkThreadBusy(thread)),
    /**
     * When the work on a task began: its earliest agent's creation, tracked or attached since the last
     * sweep (a worker the board has not swept yet still started the work), or null when it has none.
     */
    workStartedAt: async (taskKey: string) => {
      const attached = (await taskRows(taskKey)).filter((row) => row.taskKey === taskKey);
      const ids = new Set([...readRows().filter((row) => row.taskKey === taskKey), ...attached].map((row) => row.threadId));
      const created = await Promise.all([...ids].map((threadId) => bb.sdk.threads.get({ threadId }).then((thread) => thread.createdAt, () => null)));
      const times = created.flatMap((at) => at === null ? [] : [at]);
      return times.length > 0 ? Math.min(...times) : null;
    },
    /** Threads the sweep tracks; idle-time auto-complete leaves them to it. */
    trackedThreadIds: trackedIds,
  };
}
