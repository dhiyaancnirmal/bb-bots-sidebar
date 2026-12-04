import { describe, expect, it } from "vitest";
import {
  asksForSignOff, combineNamedPullRequests, decideStage, formatBoard, formatLeadMessage, nextNotifiedStage, planLeadMessages, prNumbersFromText, READY_TICKS, STALL_MS, stageLabel, taskStatusFor, worktreeDecision,
  type PullRequestFacts, type StageFacts, type StageRecord,
} from "../lib/worker-board";

const NOW = Date.UTC(2026, 11, 3, 18, 0);
const pr = (overrides: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
  number: 1192, url: "https://github.com/o/r/pull/1192", state: "open", checks: "passing", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", review: "none", ...overrides,
});
const facts = (overrides: Partial<Omit<StageFacts, "thread">> & { thread?: Partial<StageFacts["thread"]> } = {}): StageFacts => ({
  taskStatus: "in_progress", labels: [], pr: { kind: "available", pr: pr() }, ...overrides,
  thread: { status: "idle", busy: false, pendingInteraction: false, lastActivityAt: NOW - 10 * 60 * 1000, askedSignOff: false, ...overrides.thread },
});
const at = (stage: StageRecord["stage"], ticks = 0): StageRecord => ({ stage, ticks });
const decide = (previous: StageRecord | null, input: StageFacts) => { const { stage, ticks, close } = decideStage(previous, input, NOW); return { stage, ticks, close }; };

describe("stage transitions", () => {
  it("climbs the Watching ladder one clean sweep at a time, then Ready", () => {
    let record: StageRecord | null = null;
    const seen: string[] = [];
    for (let sweep = 0; sweep < READY_TICKS + 1; sweep++) {
      record = decideStage(record, facts(), NOW);
      seen.push(stageLabel(record));
    }
    expect(seen).toEqual(["Watching 1/3", "Watching 2/3", "Watching 3/3", "Ready for review", "Ready for review"]);
  });

  it.each([
    ["failing checks", pr({ checks: "failing" }), "checks failing"],
    ["conflicts", pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), "merge conflicts"],
    ["requested changes", pr({ review: "changes_requested" }), "changes requested"],
  ])("drops any ladder step back to Working on %s", (_name, dirty, reason) => {
    for (const previous of [at("watching", 1), at("watching", 3), at("ready", READY_TICKS)]) {
      const decision = decideStage(previous, facts({ pr: { kind: "available", pr: dirty } }), NOW);
      expect(decision).toMatchObject({ stage: "working", ticks: 0, reason });
    }
    // The ladder starts over: the next clean sweep is 1/3 again.
    expect(stageLabel(decideStage(at("working"), facts(), NOW))).toBe("Watching 1/3");
  });

  it("treats pending CI as Watching that never counts toward the ladder", () => {
    const pending = facts({ pr: { kind: "available", pr: pr({ checks: "pending" }) } });
    expect(decide(at("working"), pending)).toEqual({ stage: "watching", ticks: 0, close: false });
    expect(decide(at("watching", 2), pending)).toEqual({ stage: "watching", ticks: 2, close: false });
    expect(decide(at("ready", READY_TICKS), pending)).toEqual({ stage: "ready", ticks: READY_TICKS, close: false });
  });

  it("lets a draft PR climb: DRAFT, BEHIND and BLOCKED merge states are clean", () => {
    for (const mergeStateStatus of ["DRAFT", "BEHIND", "BLOCKED", "UNSTABLE"]) {
      expect(decide(at("watching", 1), facts({ pr: { kind: "available", pr: pr({ state: "draft", mergeStateStatus }) } })).stage).toBe("watching");
    }
    expect(decide(at("watching", 3), facts({ pr: { kind: "available", pr: pr({ state: "draft", mergeStateStatus: "DRAFT", checks: "no_checks" }) } })).stage).toBe("ready");
  });

  it("is Working whenever a turn runs, and resets the ladder", () => {
    expect(decide(at("watching", 3), facts({ thread: { busy: true } }))).toEqual({ stage: "working", ticks: 0, close: false });
  });

  it("is Done only when the PR merged, and then closes the worker", () => {
    expect(decide(at("ready", READY_TICKS), facts({ pr: { kind: "available", pr: pr({ state: "merged" }) } }))).toEqual({ stage: "done", ticks: 0, close: true });
    // A finished turn with an open PR is not Done.
    expect(decide(at("working"), facts({ thread: { busy: false } })).stage).toBe("watching");
    // A task closed by hand without a merge leaves the board without archive or worktree effects.
    expect(decide(at("watching", 2), facts({ taskStatus: "done", pr: { kind: "absent" } }))).toEqual({ stage: "done", ticks: 0, close: false });
  });

  it("is Cancelled when the task is canceled, whatever else holds", () => {
    expect(decide(at("working"), facts({ taskStatus: "canceled", thread: { busy: true } }))).toEqual({ stage: "cancelled", ticks: 0, close: true });
  });

  it("is Blocked on an errored thread or a pending approval or question", () => {
    expect(decideStage(at("watching", 2), facts({ thread: { status: "error" } }), NOW)).toMatchObject({ stage: "blocked", reason: "thread in error" });
    expect(decideStage(at("working"), facts({ thread: { pendingInteraction: true, busy: true } }), NOW)).toMatchObject({ stage: "blocked", reason: "waiting on an approval or question" });
  });

  it("is Holding for ask or his-call tasks and sign-off requests, but only while idle", () => {
    expect(decideStage(at("watching", 2), facts({ labels: ["design", "his-call"] }), NOW)).toMatchObject({ stage: "holding", reason: "task labelled his-call", ticks: 2 });
    expect(decideStage(at("working"), facts({ thread: { askedSignOff: true } }), NOW)).toMatchObject({ stage: "holding", reason: "asked Dhiyaan for sign-off" });
    expect(decide(at("holding"), facts({ labels: ["ask"], thread: { busy: true } })).stage).toBe("working");
  });

  it("marks an idle worker with no PR Stalled after two hours, and not before", () => {
    const noPr = (idleFor: number) => facts({ pr: { kind: "absent" }, thread: { lastActivityAt: NOW - idleFor } });
    expect(decideStage(at("working"), noPr(STALL_MS - 60_000), NOW)).toMatchObject({ stage: "working", reason: "no PR yet" });
    expect(decideStage(at("working"), noPr(STALL_MS), NOW)).toMatchObject({ stage: "blocked", reason: "stalled 2h, no PR" });
    expect(decideStage(null, noPr(26 * 60 * 60 * 1000), NOW)).toMatchObject({ stage: "blocked", reason: "stalled 26h, no PR" });
    // A closed, unmerged PR counts as no PR.
    expect(decideStage(null, facts({ pr: { kind: "available", pr: pr({ state: "closed" }) }, thread: { lastActivityAt: NOW - STALL_MS } }), NOW).stage).toBe("blocked");
  });

  it("holds the stage when the PR cannot be read, and never calls that Stalled", () => {
    const unknown = (number: number | null) => facts({ pr: { kind: "unknown", number }, thread: { lastActivityAt: NOW - 10 * STALL_MS } });
    expect(decideStage(at("watching", 2), unknown(null), NOW)).toMatchObject({ stage: "watching", ticks: 2, reason: "PR state unknown" });
    expect(decideStage(at("ready", READY_TICKS), unknown(1192), NOW)).toMatchObject({ stage: "ready", reason: "#1192 state unknown" });
    expect(decideStage(null, unknown(1192), NOW)).toMatchObject({ stage: "working", reason: "#1192 state unknown" });
  });
});

describe("task status sync", () => {
  it("maps stages to statuses and only reports a change", () => {
    expect(taskStatusFor(["working"], "todo")).toBe("in_progress");
    expect(taskStatusFor(["watching"], "in_review")).toBe("in_progress");
    expect(taskStatusFor(["ready"], "in_progress")).toBe("in_review");
    expect(taskStatusFor(["done"], "in_review")).toBe("done");
    expect(taskStatusFor(["cancelled"], "in_progress")).toBe("canceled");
    expect(taskStatusFor(["ready"], "in_review")).toBeNull();
  });

  it("keeps the status for Holding and Blocked, and combines several workers", () => {
    expect(taskStatusFor(["holding"], "in_review")).toBeNull();
    expect(taskStatusFor(["blocked", "blocked"], "in_progress")).toBeNull();
    expect(taskStatusFor(["ready", "watching"], "in_review")).toBe("in_progress");
    expect(taskStatusFor(["ready", "blocked"], "in_progress")).toBe("in_review");
    expect(taskStatusFor(["done", "blocked"], "in_progress")).toBeNull();
    expect(taskStatusFor(["done", "cancelled"], "in_review")).toBe("done");
    // A task closed by hand stays closed.
    expect(taskStatusFor(["working"], "done")).toBeNull();
  });
});

describe("lead messages", () => {
  const row = (threadId: string, stage: StageRecord["stage"], extra: { leadThreadId?: string | null; notifiedStage?: string | null; ticks?: number; notifiedTicks?: number; reason?: string; prNumber?: number | null; taskKey?: string } = {}) => ({
    taskKey: extra.taskKey ?? "GRAIL-712", threadId, prNumber: extra.prNumber ?? null, stage, ticks: extra.ticks ?? 0, reason: extra.reason ?? "",
    leadThreadId: extra.leadThreadId === undefined ? "lead-a" : extra.leadThreadId, notifiedStage: extra.notifiedStage ?? null, notifiedTicks: extra.notifiedTicks ?? 0,
  });

  it("batches one message per lead per sweep, with every unreported change riding along", () => {
    const plan = planLeadMessages([
      row("w1", "ready", { prNumber: 1192 }),
      row("w2", "blocked", { taskKey: "CONF-38", reason: "stalled 2h, no PR" }),
      row("w3", "watching", { ticks: 2, notifiedStage: "working" }),
      row("w4", "blocked", { leadThreadId: "lead-b" }),
    ]);
    expect([...plan.keys()]).toEqual(["lead-a", "lead-b"]);
    expect(plan.get("lead-a")!.map((entry) => entry.threadId)).toEqual(["w1", "w2", "w3"]);
    expect(formatLeadMessage(plan.get("lead-a")!)).toBe([
      "Blocked: CONF-38 w2 (stalled 2h, no PR).",
      "Ready for review: GRAIL-712 #1192.",
      "Watching: GRAIL-712 w3 (2/3).",
    ].join("\n"));
  });

  it("sends nothing when nothing changed, or when only Working and Watching moved", () => {
    expect(planLeadMessages([row("w1", "ready", { notifiedStage: "ready" }), row("w2", "blocked", { notifiedStage: "blocked" })]).size).toBe(0);
    expect(planLeadMessages([row("w1", "watching", { ticks: 1, notifiedStage: "working" }), row("w2", "working", { notifiedStage: "watching" })]).size).toBe(0);
    expect(planLeadMessages([row("w1", "ready")].map((entry) => ({ ...entry, leadThreadId: null }))).size).toBe(0);
  });

  it("wakes the lead again when a row comes back to a stage it already reported", () => {
    // Blocked (told) -> Working: the reported stage is forgotten, so Blocked again wakes the lead.
    const notified = nextNotifiedStage("blocked", "working");
    expect(notified).toBeNull();
    expect(planLeadMessages([row("w1", "blocked", { notifiedStage: nextNotifiedStage(notified, "blocked") })]).size).toBe(1);
    expect(nextNotifiedStage("ready", "ready")).toBe("ready");
  });

  it("wakes the lead for Holding, Done and Cancelled too", () => {
    for (const stage of ["holding", "done", "cancelled"] as const) expect(planLeadMessages([row("w1", stage, { notifiedStage: "working" })]).size).toBe(1);
  });
});

describe("worktree safety", () => {
  const clean = { kind: "available" as const, hasUncommittedChanges: false, hasCommittedUnmergedChanges: false, squashMergeCheckComplete: true };
  it("allows removal only for a clean, fully merged worktree no other thread uses", () => {
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: false, git: clean })).toEqual({ remove: true });
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: false, git: { ...clean, hasUncommittedChanges: true } })).toEqual({ remove: false, reason: "uncommitted changes" });
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: false, git: { ...clean, hasCommittedUnmergedChanges: true } })).toEqual({ remove: false, reason: "commits not in the base branch" });
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: false, git: { ...clean, squashMergeCheckComplete: false } })).toEqual({ remove: false, reason: "commits not in the base branch" });
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: false, git: { kind: "unknown" } })).toEqual({ remove: false, reason: "git status unavailable" });
    expect(worktreeDecision({ isWorktree: true, sharedWithLiveThread: true, git: clean })).toEqual({ remove: false, reason: "another thread uses it" });
    expect(worktreeDecision({ isWorktree: false, sharedWithLiveThread: false, git: clean })).toEqual({ remove: false, reason: "not a worktree" });
  });
});

describe("signals read from text", () => {
  it("spots a closing sign-off request, not a report that mentions sign-off earlier", () => {
    expect(asksForSignOff("Captures are attached.\n\nReady for your sign-off on the drawer.")).toBe(true);
    expect(asksForSignOff("Merged. Should I merge #1193 next?")).toBe(true);
    expect(asksForSignOff("The sign-off captures are in the sheet.\n\nCI is green.\n\nNothing else is open.")).toBe(false);
    expect(asksForSignOff(null)).toBe(false);
  });

  it("reads every PR number from the first title or bb branch that names one", () => {
    expect(prNumbersFromText(null, "#1192 gifting: disable Send while listed")).toEqual([1192]);
    expect(prNumbersFromText("GRAIL-766 Growth PRs #1132 #1133", "#9")).toEqual([1132, 1133]);
    expect(prNumbersFromText("bb/1181-auto-drawer-thr_x")).toEqual([1181]);
    expect(prNumbersFromText("BOT-36 · Worker board")).toEqual([]);
  });

  it("closes several named PRs only when all merged, and ignores rounds merged before the worker", () => {
    const named = (number: number, state: PullRequestFacts["state"], mergedAt: number | null = null) => ({ ...pr({ number, state }), mergedAt });
    expect(combineNamedPullRequests([named(1132, "merged", NOW), named(1133, "open")], NOW - 1)?.number).toBe(1133);
    expect(combineNamedPullRequests([named(1132, "merged", NOW), named(1133, "merged", NOW)], NOW - 1)?.state).toBe("merged");
    // "#1098 round 2": the first round merged before this worker existed.
    expect(combineNamedPullRequests([named(1098, "merged", NOW - 10 * STALL_MS)], NOW - STALL_MS)).toBeNull();
    expect(combineNamedPullRequests([named(1132, "merged", NOW), named(1133, "closed")], NOW - 1)?.state).toBe("closed");
  });

  it("prints the board with UTC commit times", () => {
    const text = formatBoard([{ taskKey: "CONF-38", taskTitle: "Media Viewer", owner: "Fixer", stage: "blocked", ticks: 0, reason: "stalled 26h, no PR", prNumber: null, prUrl: null, threadId: "thr_x4y2i73uwg", leadThreadId: null, lastCommitAt: Date.UTC(2026, 11, 2, 21, 6) }]);
    expect(text.split("\n")[1]).toMatch(/^CONF-38\s+Fixer\s+Blocked\s+-\s+thr_x4y2i73uwg\s+2026-12-02 21:06Z\s+stalled 26h, no PR$/);
  });
});

describe("GitHub reads for title-named PRs", () => {
  it("maps gh pr view output to PR facts and the newest commit", async () => {
    const { githubPullRequestFacts, githubRepo } = await import("../lib/github-pr");
    const base = { number: 1192, url: "https://github.com/o/r/pull/1192", state: "OPEN", isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", reviewDecision: null,
      commits: [{ committedDate: "2026-12-03T10:00:00Z" }, { committedDate: "2026-12-03T17:30:00Z" }] };
    const passing = [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", state: "SUCCESS" }];
    expect(githubPullRequestFacts({ ...base, statusCheckRollup: passing })).toEqual({
      facts: { number: 1192, url: base.url, state: "draft", checks: "passing", mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", review: "none" },
      mergedAt: null, lastCommitAt: Date.UTC(2026, 11, 3, 17, 30),
    });
    expect(githubPullRequestFacts({ ...base, statusCheckRollup: [...passing, { status: "IN_PROGRESS", conclusion: null }] })?.facts.checks).toBe("pending");
    expect(githubPullRequestFacts({ ...base, statusCheckRollup: [...passing, { status: "COMPLETED", conclusion: "FAILURE" }] })?.facts.checks).toBe("failing");
    expect(githubPullRequestFacts({ ...base, statusCheckRollup: [] })?.facts.checks).toBe("no_checks");
    expect(githubPullRequestFacts({ ...base, state: "MERGED", reviewDecision: "CHANGES_REQUESTED" })?.facts).toMatchObject({ state: "merged", review: "changes_requested" });
    expect(githubPullRequestFacts({ message: "not found" })).toBeNull();
    expect(githubRepo("git@github.com:dhiyaancnirmal/Grailstreet.git")).toBe("dhiyaancnirmal/Grailstreet");
    expect(githubRepo("https://github.com/o/r")).toBe("o/r");
    expect(githubRepo("https://gitlab.com/o/r.git")).toBeNull();
  });
});

describe("untracked children", () => {
  it("lists them on their own line after the stage changes", () => {
    expect(formatLeadMessage([{ taskKey: "GRAIL-712", threadId: "w1", prNumber: 1192, stage: "ready", ticks: 4, reason: "PR clean" }], [{ threadId: "thr_a", title: "#1181 Auto drawer" }, { threadId: "thr_b", title: "Battles" }]))
      .toBe("Ready for review: GRAIL-712 #1192 (PR clean).\nUntracked: thr_a #1181 Auto drawer, thr_b Battles.");
  });
});
