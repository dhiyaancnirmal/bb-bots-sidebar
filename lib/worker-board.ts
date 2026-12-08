// The worker board: one stage per (BB Task, attached worker thread), moved by a
// deterministic sweep every 30 minutes. Pure decisions live here; reads, writes and
// sends live in worker-board-server.ts. No model calls anywhere.

export const SWEEP_CRON = "*/30 * * * *";
export const STALL_MS = 2 * 60 * 60 * 1000;
/** Clean sweeps from Working to Ready: Watching 1/3, 2/3, 3/3, then Ready. */
export const READY_TICKS = 4;

export type Stage = "working" | "watching" | "ready" | "holding" | "blocked" | "done" | "cancelled";
export type TaskStatus = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";

export interface PullRequestFacts {
  number: number;
  url: string | null;
  state: "draft" | "open" | "merged" | "closed";
  checks: "passing" | "failing" | "pending" | "no_checks" | "unknown";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  mergeStateStatus: string | null;
  review: "approved" | "changes_requested" | "review_required" | "review_requested" | "none";
}

/**
 * Three-valued PR read. `unknown` (machine offline, read failed, or a PR named only in a
 * title) holds the previous stage: it is never read as "no PR", so it never raises Stalled.
 */
export type PullRequestRead =
  | { kind: "available"; pr: PullRequestFacts }
  | { kind: "absent" }
  | { kind: "unknown"; number: number | null };

export interface StageFacts {
  taskStatus: TaskStatus;
  labels: readonly string[];
  thread: {
    status: string;
    /** A turn in flight, queued input or live background work. */
    busy: boolean;
    pendingInteraction: boolean;
    lastActivityAt: number;
    /** The worker's last reply asks Dhiyaan for a decision or sign-off. */
    askedSignOff: boolean;
  };
  pr: PullRequestRead;
}

export interface StageRecord {
  stage: Stage;
  /** Consecutive clean sweeps; Watching shows min(ticks, 3)/3 and READY_TICKS means Ready. */
  ticks: number;
}

export interface StageDecision extends StageRecord {
  reason: string;
  /** Done or Cancelled: archive the worker and consider its worktree. */
  close: boolean;
}

const HOLD_LABELS = new Set(["ask", "his-call"]);
const SIGN_OFF = /\b(sign[- ]?off|your call|your decision|need(?:s)? (?:your|dhiyaan'?s?) (?:go|approval|decision|input)|waiting (?:on|for) (?:you|dhiyaan)|ok(?:ay)? to (?:merge|ship|proceed)\?|should i (?:merge|ship|proceed)|approve (?:this|it)\?)/i;

/** Whether a worker's final reply hands a decision to Dhiyaan. */
export function asksForSignOff(text: string | null | undefined): boolean {
  if (!text) return false;
  // Only the closing paragraph: a report that quotes "sign-off" in its body is not a question.
  const tail = text.trim().split(/\n\s*\n/).slice(-2).join("\n");
  return SIGN_OFF.test(tail);
}

/**
 * Every PR named in the first title or branch that names any ("#1132 #1133", "bb/1192-..."), used
 * only when BB finds none for the worktree.
 */
export function prNumbersFromText(...texts: (string | null | undefined)[]): number[] {
  for (const text of texts) {
    if (!text) continue;
    const numbers = [...text.matchAll(/#(\d{2,6})\b/g)].map((match) => Number(match[1]));
    const branch = text.match(/^bb\/(\d{3,6})-/);
    if (branch) numbers.push(Number(branch[1]));
    if (numbers.length) return [...new Set(numbers)];
  }
  return [];
}

/**
 * One read for a worker that names several PRs: merged only when every one merged, otherwise the
 * first PR still open (its checks drive the ladder). PRs merged before the worker started are
 * earlier rounds, not its work, and are ignored.
 */
export function combineNamedPullRequests(prs: readonly (PullRequestFacts & { mergedAt: number | null })[], workerCreatedAt: number): PullRequestFacts | null {
  const current = prs.filter((pr) => !(pr.state === "merged" && pr.mergedAt !== null && pr.mergedAt < workerCreatedAt));
  if (!current.length) return null;
  return current.find((pr) => pr.state === "open" || pr.state === "draft") ?? current.find((pr) => pr.state !== "merged") ?? current[0]!;
}

type PrHealth = { kind: "clean" } | { kind: "pending" } | { kind: "dirty"; reason: string };
export function prHealth(pr: PullRequestFacts): PrHealth {
  if (pr.checks === "failing") return { kind: "dirty", reason: "checks failing" };
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") return { kind: "dirty", reason: "merge conflicts" };
  if (pr.review === "changes_requested") return { kind: "dirty", reason: "changes requested" };
  if (pr.checks === "pending" || pr.checks === "unknown" || pr.mergeable === "UNKNOWN" || pr.mergeable === null) return { kind: "pending" };
  // Drafts report mergeStateStatus DRAFT and BEHIND/BLOCKED/UNSTABLE need no worker action, so only
  // checks, conflicts and requested changes decide cleanliness.
  return { kind: "clean" };
}

const watching = (ticks: number, reason: string): StageDecision =>
  ticks >= READY_TICKS ? { stage: "ready", ticks: READY_TICKS, reason, close: false } : { stage: "watching", ticks, reason, close: false };

/**
 * One sweep's stage for one worker. First match wins:
 * canceled task, merged PR, task marked done, thread error, pending question, Holding (idle),
 * turn running, then the PR ladder or, with no PR, Stalled after STALL_MS idle.
 */
export function decideStage(previous: StageRecord | null, facts: StageFacts, now: number): StageDecision {
  const prior: StageRecord = previous ?? { stage: "working", ticks: 0 };
  const { thread, pr } = facts;
  if (facts.taskStatus === "canceled") return { stage: "cancelled", ticks: 0, reason: "task canceled", close: true };
  if (pr.kind === "available" && pr.pr.state === "merged") return { stage: "done", ticks: 0, reason: `#${pr.pr.number} merged`, close: true };
  if (facts.taskStatus === "done") return { stage: "done", ticks: 0, reason: "task marked done without a merged PR", close: true };
  if (thread.status === "error") return { stage: "blocked", ticks: 0, reason: "thread in error", close: false };
  if (thread.pendingInteraction) return { stage: "blocked", ticks: 0, reason: "waiting on an approval or question", close: false };
  if (!thread.busy) {
    const label = facts.labels.find((name) => HOLD_LABELS.has(name));
    if (label) return { stage: "holding", ticks: prior.ticks, reason: `task labelled ${label}`, close: false };
    if (thread.askedSignOff) return { stage: "holding", ticks: prior.ticks, reason: "asked Dhiyaan for sign-off", close: false };
  }
  if (thread.busy) return { stage: "working", ticks: 0, reason: "turn running", close: false };
  if (pr.kind === "unknown") {
    const held = prior.stage === "watching" || prior.stage === "ready" ? watching(prior.ticks, "") : null;
    const reason = pr.number ? `#${pr.number} state unknown` : "PR state unknown";
    return held ? { ...held, reason } : { stage: "working", ticks: 0, reason, close: false };
  }
  if (pr.kind === "available" && pr.pr.state !== "closed") {
    const health = prHealth(pr.pr);
    if (health.kind === "dirty") return { stage: "working", ticks: 0, reason: health.reason, close: false };
    // Waiting on CI is Watching, but a pending tick never counts toward the ladder.
    if (health.kind === "pending") return watching(prior.stage === "watching" || prior.stage === "ready" ? prior.ticks : 0, "checks pending");
    return watching(Math.min(prior.ticks + 1, READY_TICKS), "PR clean");
  }
  if (now - thread.lastActivityAt >= STALL_MS) {
    const hours = Math.floor((now - thread.lastActivityAt) / (60 * 60 * 1000));
    return { stage: "blocked", ticks: 0, reason: `stalled ${hours}h, no PR`, close: false };
  }
  return { stage: "working", ticks: 0, reason: "no PR yet", close: false };
}

export function stageLabel(record: StageRecord): string {
  switch (record.stage) {
    case "working": return "Working";
    case "watching": return `Watching ${Math.min(Math.max(record.ticks, 1), 3)}/3`;
    case "ready": return "Ready for review";
    case "holding": return "Holding";
    case "blocked": return "Blocked";
    case "done": return "Done";
    case "cancelled": return "Cancelled";
  }
}

/**
 * The stage a lead was last told about, after this sweep. A row that leaves the reported stage
 * forgets it, so coming back (Blocked, Working, Blocked again) wakes the lead again.
 */
export function nextNotifiedStage(notified: string | null, stage: Stage): string | null {
  return notified === stage ? notified : null;
}

/**
 * What a lead was told a Blocked worker is blocked on (board_alert_acks, #37). A nudge flaps a
 * stalled worker Blocked → Working → Blocked with nothing new: that is the same blocker, so the lead
 * is not told again ("stalled 5h", "6h", "7h"…). New progress (a commit or a PR), a different kind of
 * block, or a stage that settles it (anything but Working) makes the next Blocked a new one.
 */
export interface BlockerAck {
  /** The block's kind, never its age: "stalled", "thread in error", "waiting on an approval or question". */
  blocker: string;
  prNumber: number | null;
  /** The newest commit known when the lead was told; null when none could be read. */
  commitAt: number | null;
  /** Which error or which question: the newest such event's seq. Null when unread or not applicable. */
  detail?: string | null;
  /** When the lead was told. */
  at: number;
}

export function blockerKind(reason: string): string {
  return /^stalled \d+h\b/.test(reason) ? "stalled" : reason;
}

/** Whether this Blocked row is a blocker its lead already heard about, with no progress since. */
export function blockerAlreadyTold(ack: BlockerAck | null, row: { stage: Stage; reason: string; prNumber: number | null; lastCommitAt: number | null; blockerDetail?: string | null }): boolean {
  if (!ack || row.stage !== "blocked") return false;
  if (ack.blocker !== blockerKind(row.reason) || ack.prNumber !== row.prNumber) return false;
  // A different error or a different question is a new blocker; an unreadable one is not evidence of change.
  if (ack.detail && row.blockerDetail && ack.detail !== row.blockerDetail) return false;
  // A commit read as unknown is no progress; a known one counts only when it is newer than what the lead heard.
  return row.lastCommitAt === null || row.lastCommitAt <= (ack.commitAt ?? ack.at);
}

/** Stages that settle a blocker: the next Blocked is a new one. Working does not: nudges flap through it. */
export function resolvesBlocker(stage: Stage): boolean {
  return stage !== "working" && stage !== "blocked";
}

/**
 * A lead or orchestrator thread that has been active this long with no new thread event is reported
 * as stalled once (it may be wedged), and again only after it makes progress and stalls anew.
 */
export const LEAD_STALL_MS = 30 * 60 * 1000;
export const LEAD_STALL_CRON = "*/5 * * * *";

/** A watchdog tick this long after the last (a sleeping laptop, a clock jump) only re-baselines: every lead would look stalled. */
export const LEAD_STALL_GAP_MS = 15 * 60 * 1000;

/**
 * Whether a watched lead looks wedged: a turn active, nothing asked of Dhiyaan, no event for LEAD_STALL_MS, and
 * no agent it runs logging work within that window (a lead waiting on live children is not wedged). An event
 * stamped in the future (a clock that moved back) is never a stall.
 */
export function leadStalled(input: { status: string; pendingInteraction: boolean; lastEventAt: number; now: number; childActivityAt?: number | null }): boolean {
  if (input.status !== "active" || input.pendingInteraction) return false;
  const quiet = input.now - input.lastEventAt;
  if (quiet < LEAD_STALL_MS) return false;
  return input.childActivityAt == null || input.now - input.childActivityAt >= LEAD_STALL_MS || input.childActivityAt > input.now + 60_000;
}

/** The stall alert's visible text. */
export function formatStallAlert(input: { threadId: string; title: string; botName: string | null; quietMs: number }): string {
  const minutes = Math.floor(input.quietMs / 60000);
  const quiet = minutes >= 120 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`;
  const who = input.botName ? `${printable(input.botName)}'s conversation` : printable(input.title || "A lead thread");
  return `Stalled: ${who} (${input.threadId}) has been active for ${quiet} with no new events. It may be wedged: check it with \`bb thread log ${input.threadId}\`, and interrupt or restart it if it is.`;
}

/** Stages that wake a lead. Working and Watching steps ride along with the next wake. */
export function wakesLead(stage: Stage): boolean {
  return stage === "ready" || stage === "blocked" || stage === "holding" || stage === "done" || stage === "cancelled";
}

/**
 * The task status the workers imply, or null to keep the current one. Any Working or Watching
 * worker means in_progress; else any Ready means in_review; Holding and Blocked keep the status;
 * else merged work means done and cancelled work means canceled.
 */
export function taskStatusFor(stages: readonly Stage[], current: TaskStatus): TaskStatus | null {
  let next: TaskStatus | null = null;
  if (stages.some((stage) => stage === "working" || stage === "watching")) next = "in_progress";
  else if (stages.includes("ready")) next = "in_review";
  else if (stages.some((stage) => stage === "holding" || stage === "blocked")) next = null;
  else if (stages.includes("done")) next = "done";
  else if (stages.length && stages.every((stage) => stage === "cancelled")) next = "canceled";
  // A task closed by hand stays closed: the sweep only reads it.
  if (current === "done" || current === "canceled") return null;
  return next !== null && next !== current ? next : null;
}

export interface WorktreeFacts {
  /** Only BB's git-worktree environments are ever considered. */
  isWorktree: boolean;
  /** Another unarchived thread still runs in this environment. */
  sharedWithLiveThread: boolean;
  git:
    | { kind: "available"; hasUncommittedChanges: boolean; hasCommittedUnmergedChanges: boolean; squashMergeCheckComplete: boolean }
    | { kind: "unknown" };
}

export type WorktreeDecision = { remove: true } | { remove: false; reason: string };

/**
 * A worktree is removable only when nothing in it can be lost: a clean tree, and every commit
 * already in the base branch (merged or squash-merged). Pushed but unmerged commits keep it,
 * because the read cannot see the remote.
 */
export function worktreeDecision(facts: WorktreeFacts): WorktreeDecision {
  if (!facts.isWorktree) return { remove: false, reason: "not a worktree" };
  if (facts.sharedWithLiveThread) return { remove: false, reason: "another thread uses it" };
  if (facts.git.kind !== "available") return { remove: false, reason: "git status unavailable" };
  if (facts.git.hasUncommittedChanges) return { remove: false, reason: "uncommitted changes" };
  if (facts.git.hasCommittedUnmergedChanges || !facts.git.squashMergeCheckComplete) return { remove: false, reason: "commits not in the base branch" };
  return { remove: true };
}

export interface BoardRow {
  taskKey: string;
  taskTitle: string;
  owner: string;
  stage: Stage;
  ticks: number;
  reason: string;
  prNumber: number | null;
  prUrl: string | null;
  threadId: string;
  leadThreadId: string | null;
  lastCommitAt: number | null;
}

const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const utc = (at: number | null) => at === null ? "-" : new Date(at).toISOString().slice(0, 16).replace("T", " ") + "Z";

export function formatBoard(rows: readonly BoardRow[]): string {
  if (!rows.length) return "No workers on open tasks.";
  const header = ["TASK", "OWNER", "STAGE", "PR", "THREAD", "LAST COMMIT (UTC)", "WHY"];
  const body = rows.map((row) => [
    row.taskKey, printable(row.owner), stageLabel(row), row.prNumber ? `#${row.prNumber}` : "-", row.threadId, utc(row.lastCommitAt), printable(row.reason),
  ]);
  const widths = header.map((title, index) => Math.max(title.length, ...body.map((cells) => cells[index]!.length)));
  const line = (cells: string[]) => cells.map((cell, index) => index === cells.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ").trimEnd();
  return [line(header), ...body.map(line)].join("\n");
}

export interface StageChange {
  taskKey: string;
  threadId: string;
  prNumber: number | null;
  stage: Stage;
  ticks: number;
  reason: string;
  /** Extra note, for example why a worktree was kept. */
  note?: string;
}

/**
 * The batched lead message: one line per stage, in a fixed order, listing every change.
 * "Ready for review: GRAIL-712 #1192. Blocked: CONF-38 thr_x4y2i73uwg (stalled 2h, no PR)".
 */
/** The order a lead message lists stages in. */
export const LEAD_MESSAGE_ORDER: readonly Stage[] = ["blocked", "holding", "ready", "done", "cancelled", "watching", "working"];

export function formatLeadMessage(changes: readonly StageChange[], untracked: readonly { threadId: string; title: string }[] = [], unparented: readonly { threadId: string; taskKey: string; taskTitle: string }[] = [], reopened: readonly { threadId: string; taskKey: string; taskTitle: string }[] = []): string {
  const order = LEAD_MESSAGE_ORDER;
  const lines: string[] = [];
  for (const stage of order) {
    const items = changes.filter((change) => change.stage === stage);
    if (!items.length) continue;
    const label = stage === "watching" ? "Watching" : stageLabel({ stage, ticks: 0 });
    lines.push(`${label}: ${items.map((change) => {
      const subject = `${change.taskKey} ${change.prNumber ? `#${change.prNumber}` : change.threadId}`;
      const detail = [stage === "watching" ? stageLabel(change).slice("Watching ".length) : null, change.reason, change.note].filter(Boolean).join("; ");
      return detail ? `${subject} (${printable(detail)})` : subject;
    }).join(", ")}.`);
  }
  const loose = (worker: { threadId: string; taskKey: string; taskTitle: string }) => [worker.threadId, worker.taskKey, printable(worker.taskTitle)].filter(Boolean).join(" ");
  if (unparented.length) lines.push(`Unparented: ${unparented.map(loose).join(", ")}.`);
  if (reopened.length) lines.push(`Reopened and idle: ${reopened.map(loose).join(", ")}.`);
  // Idle children of the lead attached to no task, listed once so the lead attaches or archives them.
  if (untracked.length) lines.push(`Untracked: ${untracked.map((child) => `${child.threadId} ${printable(child.title)}`).join(", ")}.`);
  return lines.join("\n");
}

/**
 * Who hears about which rows this sweep: a lead is woken only when one of its rows reached a
 * waking stage it has not been told about, and then every unreported change rides along.
 */
export function planLeadMessages<T extends StageChange & { leadThreadId: string | null; notifiedStage: string | null; notifiedTicks: number }>(rows: readonly T[]): Map<string, T[]> {
  const unreported = (row: T) => row.notifiedStage !== row.stage || (row.stage === "watching" && row.notifiedTicks !== row.ticks);
  const byLead = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.leadThreadId || !unreported(row)) continue;
    const list = byLead.get(row.leadThreadId) ?? [];
    list.push(row);
    byLead.set(row.leadThreadId, list);
  }
  for (const [lead, list] of byLead) if (!list.some((row) => wakesLead(row.stage) && row.notifiedStage !== row.stage)) byLead.delete(lead);
  return byLead;
}
