import { execFile } from "node:child_process";
import { z } from "zod";
import { safeJson } from "./kernel";
import type { PullRequestFacts } from "./worker-board";

// A worker that pushes to an existing PR's branch is invisible to BB's per-environment PR lookup.
// For a PR named in a title, the sweep reads it from GitHub with the host's signed-in gh.

const GH_FIELDS = "number,url,state,isDraft,mergedAt,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,commits";

export type GithubPullRequest = {
  facts: PullRequestFacts;
  mergedAt: number | null;
  /** The newest commit on the PR, for the board's last-commit column. */
  lastCommitAt: number | null;
};

const check = z.object({ status: z.string().nullish(), conclusion: z.string().nullish(), state: z.string().nullish() });
const ghPullRequest = z.object({
  number: z.number(), state: z.string().min(1), url: z.string().nullish(), isDraft: z.boolean().nullish(), mergedAt: z.string().nullish(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).nullable().catch(null), mergeStateStatus: z.string().nullish(), reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(check).nullish(), commits: z.array(z.object({ committedDate: z.string().nullish(), authoredDate: z.string().nullish() })).nullish(),
});
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const REVIEW: Record<string, PullRequestFacts["review"]> = { CHANGES_REQUESTED: "changes_requested", APPROVED: "approved", REVIEW_REQUIRED: "review_required" };

function checksState(rollup: readonly z.infer<typeof check>[]): PullRequestFacts["checks"] {
  if (rollup.length === 0) return "no_checks";
  let pending = false;
  for (const { status, conclusion, state } of rollup) {
    const outcome = ([conclusion, state].find((value) => (value ?? "") !== "") ?? "").toUpperCase();
    if (FAILED.has(outcome)) return "failing";
    if ((status !== undefined && status !== null && status !== "" && status.toUpperCase() !== "COMPLETED") || ["PENDING", "EXPECTED", ""].includes(outcome)) pending = true;
  }
  return pending ? "pending" : "passing";
}

/** Map `gh pr view --json` output to the board's PR facts; null when it is not a PR. */
export function githubPullRequestFacts(raw: unknown): GithubPullRequest | null {
  const parsed = ghPullRequest.safeParse(raw);
  if (!parsed.success) return null;
  const pr = parsed.data;
  const upper = pr.state.toUpperCase();
  const times = (pr.commits ?? []).map((commit) => Date.parse(commit.committedDate ?? commit.authoredDate ?? "")).filter(Number.isFinite);
  const mergedAt = Date.parse(pr.mergedAt ?? "");
  return {
    facts: {
      number: pr.number, url: pr.url ?? null, state: upper === "MERGED" ? "merged" : upper === "CLOSED" ? "closed" : pr.isDraft === true ? "draft" : "open",
      checks: checksState(pr.statusCheckRollup ?? []), mergeable: pr.mergeable, mergeStateStatus: pr.mergeStateStatus ?? null, review: REVIEW[pr.reviewDecision ?? ""] ?? "none",
    },
    mergedAt: Number.isFinite(mergedAt) ? mergedAt : null,
    lastCommitAt: times.length > 0 ? Math.max(...times) : null,
  };
}

/** "owner/repo" from a GitHub remote URL, or null for any other host. */
export function githubRepo(remoteUrl: string | null | undefined): string | null {
  const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remoteUrl ?? "");
  return match ? match.slice(1, 3).join("/") : null;
}

/** Read one PR with gh: "missing" when GitHub has no such PR, null when gh is missing, signed out or fails. */
export function readGithubPullRequest(repo: string, number: number): Promise<GithubPullRequest | "missing" | null> {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "view", String(number), "--repo", repo, "--json", GH_FIELDS], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) resolve(/no pull requests? found|could not resolve to a pullrequest/i.test(stderr) ? "missing" : null);
      else resolve(githubPullRequestFacts(safeJson(stdout)));
    });
  });
}
