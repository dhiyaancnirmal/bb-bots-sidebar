import { execFile } from "node:child_process";
import { z } from "zod";
import type { PullRequestFacts } from "./worker-board";

// A worker that pushes to an existing PR's branch is invisible to BB's per-environment PR lookup.
// For a PR named in a title, the sweep reads it from GitHub with the host's signed-in gh.

export const GH_FIELDS = "number,url,state,isDraft,mergedAt,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,commits";

export interface GithubPullRequest {
  facts: PullRequestFacts;
  mergedAt: number | null;
  /** The newest commit on the PR, for the board's last-commit column. */
  lastCommitAt: number | null;
}

const checkSchema = z.object({
  __typename: z.string().optional(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
});
const ghPullRequestSchema = z.object({
  number: z.number(),
  url: z.string().optional(),
  state: z.string().min(1),
  isDraft: z.boolean().optional(),
  mergedAt: z.string().nullish(),
  mergeable: z.string().optional(),
  mergeStateStatus: z.string().optional(),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(checkSchema).nullish(),
  commits: z.array(z.object({ committedDate: z.string().optional(), authoredDate: z.string().optional() })).nullish(),
});
type Check = z.infer<typeof checkSchema>;
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

function checksState(rollup: readonly Check[] | null | undefined): PullRequestFacts["checks"] {
  if (!rollup?.length) return "no_checks";
  let pending = false;
  for (const check of rollup) {
    const outcome = (check.conclusion || check.state || "").toUpperCase();
    if (FAILED.has(outcome)) return "failing";
    if ((check.status && check.status.toUpperCase() !== "COMPLETED") || outcome === "PENDING" || outcome === "EXPECTED" || outcome === "") pending = true;
  }
  return pending ? "pending" : "passing";
}

/** Map `gh pr view --json` output to the board's PR facts; null when it is not a PR. */
export function githubPullRequestFacts(raw: unknown): GithubPullRequest | null {
  const parsed = ghPullRequestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const pr = parsed.data;
  const state = pr.state.toUpperCase() === "MERGED" ? "merged" : pr.state.toUpperCase() === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  const mergeable = pr.mergeable === "MERGEABLE" || pr.mergeable === "CONFLICTING" || pr.mergeable === "UNKNOWN" ? pr.mergeable : null;
  const review = pr.reviewDecision === "CHANGES_REQUESTED" ? "changes_requested" : pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "REVIEW_REQUIRED" ? "review_required" : "none";
  const times = (pr.commits ?? []).map((commit) => Date.parse(commit.committedDate ?? commit.authoredDate ?? "")).filter(Number.isFinite);
  return {
    facts: { number: pr.number, url: pr.url ?? null, state, checks: checksState(pr.statusCheckRollup), mergeable, mergeStateStatus: pr.mergeStateStatus ?? null, review },
    mergedAt: pr.mergedAt && Number.isFinite(Date.parse(pr.mergedAt)) ? Date.parse(pr.mergedAt) : null,
    lastCommitAt: times.length ? Math.max(...times) : null,
  };
}

/** "owner/repo" from a GitHub remote URL, or null for any other host. */
export function githubRepo(remoteUrl: string | null | undefined): string | null {
  const match = remoteUrl?.match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** "owner/repo" and number from a GitHub pull request URL, or null. */
export function githubPullRequestRef(url: string | null | undefined): { repo: string; number: number } | null {
  const match = url?.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/);
  return match ? { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) } : null;
}

/** Read one PR with gh: "missing" when GitHub has no such PR, null when gh is missing, signed out or fails. */
export function readGithubPullRequest(repo: string, number: number): Promise<GithubPullRequest | "missing" | null> {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "view", String(number), "--repo", repo, "--json", GH_FIELDS], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return resolve(/no pull requests? found|could not resolve to a pullrequest/i.test(String(stderr)) ? "missing" : null);
      try { resolve(githubPullRequestFacts(JSON.parse(stdout))); } catch { resolve(null); }
    });
  });
}

/**
 * Every PR GitHub has for a head branch, newest first: [] when it has none, null when gh is missing,
 * signed out or fails.
 */
export function readGithubPullRequestsForBranch(repo: string, branch: string): Promise<GithubPullRequest[] | null> {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", "10", "--json", GH_FIELDS], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const raw: unknown = JSON.parse(stdout);
        resolve(Array.isArray(raw) ? raw.map(githubPullRequestFacts).filter((read): read is GithubPullRequest => read !== null) : null);
      } catch { resolve(null); }
    });
  });
}
