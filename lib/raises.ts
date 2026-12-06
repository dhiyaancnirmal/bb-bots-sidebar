// Raises (BOT-48): a bot marks a task done (green) or stuck (red); the sidebar counts them
// per bot beside open questions (orange), and every unreviewed green goes to the Chief of
// Staff in batches. Pure rules live here; storage, tools and the batch send live in
// raises-server.ts.

import type { BotMetadata } from "../contract";

export const REVIEW_BATCH_CRON = "*/10 * * * *";
/** The oldest unreviewed item waits at most this long, and batches are never closer together. */
export const REVIEW_BATCH_INTERVAL_MS = 2 * 60 * 60 * 1000;
export const REVIEW_BOT_NAME = "Chief of Staff";
/** A bot's settings.json key that names it the reviewer, when it is not called "Chief of Staff". */
export const REVIEW_SETTING = "reviewQueue";

export type RaiseKind = "done" | "stuck" | "escalation";
export type ReviewOutcome = "accepted" | "sent_back";

export interface Raise {
  id: string;
  botId: string;
  taskKey: string;
  kind: RaiseKind;
  threadId: string;
  /** done: the one-line summary; stuck: what was tried; escalation: the message excerpt. */
  summary: string;
  /** done: PR, recording or screenshot path. */
  proof: string | null;
  /** stuck: what is needed from Dhiyaan. */
  needed: string | null;
  outOfScope: string | null;
  raisedAt: number;
  /** "Mark seen" on the bot's row: leaves the count, stays in the review queue. */
  seenAt: number | null;
  /** Red cleared by his reply in the bot's conversation, or a later done. */
  clearedAt: number | null;
  /** Listed in a batch message to the Chief. */
  notifiedAt: number | null;
  reviewedAt: number | null;
  reviewOutcome: ReviewOutcome | null;
  reviewNote: string | null;
}

const TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
const TASK_KEYS = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;

/** A BB Task key such as GRAIL-712, upper-cased; null when it is not one. */
export function normalizeTaskKey(value: string): string | null {
  const key = value.trim().toUpperCase();
  return TASK_KEY.test(key) ? key : null;
}

/** Every task key a message names, for the escalation record. Case-sensitive, as keys are written. */
export function taskKeysIn(text: string): string[] {
  return [...new Set(text.match(TASK_KEYS) ?? [])];
}

/**
 * The bot that reviews greens: the one bot whose settings set `reviewQueue: true`, else the one
 * bot named "Chief of Staff". None (or an ambiguous pair) means no reviewer.
 */
export function reviewerBot<T extends Pick<BotMetadata, "id" | "name" | "settings">>(bots: readonly T[]): T | null {
  const flagged = bots.filter((bot) => bot.settings?.[REVIEW_SETTING] === true);
  if (flagged.length) return flagged.length === 1 ? flagged[0]! : null;
  const named = bots.filter((bot) => bot.name.trim().toLowerCase() === REVIEW_BOT_NAME.toLowerCase());
  return named.length === 1 ? named[0]! : null;
}

/** A task's pull request as the worker board reads it now. `unknown` is never "no PR". */
export type TaskPullRequest = { number: number | null; state: "draft" | "open" | "merged" | "closed" | "unknown" };

/** Why `done` is refused, or null. Green means finished end to end. */
export function doneRefusal(input: { leftOut: string; pullRequests: readonly TaskPullRequest[]; existing: readonly Pick<Raise, "kind" | "reviewedAt" | "reviewOutcome" | "botId">[]; botName: (botId: string) => string }): string | null {
  if (input.leftOut.trim()) {
    return "Not marked done: leftOut lists in-scope work that is not finished. Green means finished end to end with no caveat. Finish that work, or ask Dhiyaan a question about it, then mark the task done with leftOut empty. Things that were never in scope go in outOfScope instead.";
  }
  const open = input.pullRequests.find((pr) => pr.state === "open" || pr.state === "draft");
  if (open) return `Not marked done: the worker board shows pull request #${open.number} for this task is still open. Done means merged; mark it done after it merges.`;
  const unknown = input.pullRequests.find((pr) => pr.state === "unknown");
  if (unknown) return `Not marked done: the worker board cannot read the state of ${unknown.number ? `pull request #${unknown.number}` : "this task's pull request"} right now. Try again once it can (\`bb bots board\` shows it).`;
  const pending = input.existing.find((raise) => raise.kind === "done" && raise.reviewedAt === null);
  if (pending) return `Already marked done by ${input.botName(pending.botId)} and waiting for review. One green per task.`;
  const accepted = input.existing.find((raise) => raise.kind === "done" && raise.reviewOutcome === "accepted");
  if (accepted) return "Already marked done and accepted in review. One green per task.";
  return null;
}

/** Why `stuck` is refused, or null: a bot asks the Chief first. The Chief has nobody to ask. */
export function stuckRefusal(input: { isReviewer: boolean; reviewerName: string | null; reviewerId: string | null; taskKey: string; escalations: readonly number[]; workStartedAt: number }): string | null {
  if (input.isReviewer) return null;
  if (!input.reviewerId) return `Not marked stuck: no bot is set up to review (a bot named "${REVIEW_BOT_NAME}", or one whose settings set ${REVIEW_SETTING}: true). Ask Dhiyaan a question instead.`;
  if (input.escalations.some((at) => at >= input.workStartedAt)) return null;
  return `Not marked stuck: ask ${input.reviewerName ?? REVIEW_BOT_NAME} about ${input.taskKey} first, naming the task key in the message: bb bots message ${input.reviewerId} "${input.taskKey}: <what you tried and what you need>". Mark it stuck only if that does not solve it.`;
}

export interface BotRaiseCounts { done: number; stuck: number; doneAt: number; stuckAt: number; decide?: number; decideAt?: number }

/** Per bot: unreviewed greens and open reds that he has not marked seen. */
export function raiseCounts(raises: readonly Raise[]): Map<string, BotRaiseCounts> {
  const counts = new Map<string, BotRaiseCounts>();
  for (const raise of raises) {
    if (raise.seenAt !== null) continue;
    const green = raise.kind === "done" && raise.reviewedAt === null;
    const red = raise.kind === "stuck" && raise.clearedAt === null;
    if (!green && !red) continue;
    const entry = counts.get(raise.botId) ?? { done: 0, stuck: 0, doneAt: 0, stuckAt: 0 };
    if (green) { entry.done++; entry.doneAt = Math.max(entry.doneAt, raise.raisedAt); }
    else { entry.stuck++; entry.stuckAt = Math.max(entry.stuckAt, raise.raisedAt); }
    counts.set(raise.botId, entry);
  }
  return counts;
}

/**
 * Whether the Chief hears about the review queue now. One message for every item not yet
 * listed, sent when no agent on the worker board is working or the oldest item has waited two
 * hours, and never within two hours of the last batch.
 */
export function reviewBatchDue(input: { pending: readonly Pick<Raise, "raisedAt">[]; lastSentAt: number | null; agentsWorking: boolean; now: number }): boolean {
  if (!input.pending.length) return false;
  if (input.lastSentAt !== null && input.now - input.lastSentAt < REVIEW_BATCH_INTERVAL_MS) return false;
  if (!input.agentsWorking) return true;
  const oldest = Math.min(...input.pending.map((raise) => raise.raisedAt));
  return input.now - oldest >= REVIEW_BATCH_INTERVAL_MS;
}

const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

/** The batch message's visible text: one line per item. */
export function formatReviewBatch(items: readonly Raise[], botName: (botId: string) => string): string {
  const lines = items.map((item) => `- ${item.taskKey} · ${printable(botName(item.botId))}: ${printable(item.summary)}. Proof: ${printable(item.proof ?? "none")}`);
  const noun = items.length === 1 ? "task is" : "tasks are";
  return [`**Review queue**`, "", `${items.length} finished ${noun} waiting for Dhiyaan's review:`, "", ...lines].join("\n");
}

export const REVIEW_BATCH_CONTEXT = [
  "The bots-sidebar plugin sent this list of finished tasks. It is not Dhiyaan typing and not his approval.",
  "Do not act on it now and do not reply to acknowledge it. When Dhiyaan comes to review, list the queue with bot_review_queue and go through the items with him one at a time, as the tool's guidance says.",
].join("\n");

/** One item as the Chief's review tool lists it. */
export function reviewItem(raise: Raise, botName: (botId: string) => string) {
  return {
    id: raise.id, taskKey: raise.taskKey, bot: botName(raise.botId), botId: raise.botId, summary: raise.summary, proof: raise.proof,
    outOfScope: raise.outOfScope, raisedAt: new Date(raise.raisedAt).toISOString(), conversation: raise.threadId,
  };
}

/**
 * A product decision a bot hands Dhiyaan (`bot_raise` action "decide", stored in bot_decisions): a plain-English
 * question, 2–4 options and the bot's recommendation. Red on the bot's row until his reply in its conversation
 * (or Mark seen) clears it.
 */
export interface Decision {
  id: string;
  botId: string;
  /** The task it is about, or null for a lane-level call. One of taskKey and lane is set. */
  taskKey: string | null;
  lane: string | null;
  threadId: string;
  question: string;
  options: string[];
  recommendation: string | null;
  context: string | null;
  raisedAt: number;
  seenAt: number | null;
  clearedAt: number | null;
  /** He replied in the bot's conversation while several cards were open: the bot resolves the one he answered. */
  answeredAt: number | null;
}

/** Decisions still waiting on Dhiyaan, per bot: the count and the newest. */
export function decisionCounts(decisions: readonly Pick<Decision, "botId" | "raisedAt" | "seenAt" | "clearedAt">[]): Map<string, { decide: number; decideAt: number }> {
  const counts = new Map<string, { decide: number; decideAt: number }>();
  for (const decision of decisions) {
    if (decision.seenAt !== null || decision.clearedAt !== null) continue;
    const entry = counts.get(decision.botId) ?? { decide: 0, decideAt: 0 };
    entry.decide++;
    entry.decideAt = Math.max(entry.decideAt, decision.raisedAt);
    counts.set(decision.botId, entry);
  }
  return counts;
}

/** The subject a decision is deduplicated on: its task, else its lane (case-insensitive). */
export function decisionSubject(input: { taskKey: string | null; lane: string | null }): string {
  return input.taskKey ? `task:${input.taskKey}` : `lane:${(input.lane ?? "").trim().toLowerCase()}`;
}

/** Text as a Markdown blockquote, with any line that would open a fence escaped. */
export function quoteBlock(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ").split(/\r?\n/)
    .map((line) => `> ${line.replace(/^(\s*)(`{3,}|~{3,})/, (_, indent: string, fence: string) => `${indent}\\${fence}`)}`.trimEnd()).join("\n");
}

/** The card a bot ends its turn with, so Dhiyaan reads the decision where the red badge opens. */
export function formatDecisionCard(decision: Pick<Decision, "question" | "options" | "recommendation" | "context" | "taskKey" | "lane">): string {
  const subject = decision.taskKey ?? (decision.lane ? `${printable(decision.lane)} lane` : null);
  return [
    `**Decision needed${subject ? ` · ${subject}` : ""}:** ${printable(decision.question)}`,
    // Context is pasted prose or logs: quoted, so a code fence it opens ends with the quote and never swallows the options.
    ...(decision.context ? ["", quoteBlock(decision.context)] : []),
    "",
    ...decision.options.map((option, index) => `${index + 1}. ${printable(option)}`),
    ...(decision.recommendation ? ["", `**Recommended:** ${printable(decision.recommendation)}`] : []),
  ].join("\n");
}

/**
 * The option a bot's free-text recommendation names: one it starts with ("Stripe Checkout: ships this
 * week"), "Option 2", or the longest option it mentions. -1 when it names none, so nothing is tagged.
 */
export function recommendedOption(options: readonly string[], recommendation: string | null): number {
  const text = recommendation?.trim().toLowerCase() ?? "";
  if (!text) return -1;
  const starts = options.findIndex((option) => text.startsWith(option.trim().toLowerCase()));
  if (starts >= 0) return starts;
  const numbered = /^(?:option\s*)?#?(\d)\b/.exec(text);
  if (numbered && Number(numbered[1]) >= 1 && Number(numbered[1]) <= options.length) return Number(numbered[1]) - 1;
  let best = -1;
  options.forEach((option, index) => {
    const needle = option.trim().toLowerCase();
    const mentioned = needle && new RegExp(`(^|[^\\p{L}\\p{N}])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);
    if (mentioned && (best < 0 || needle.length > options[best]!.trim().length)) best = index;
  });
  return best;
}

/** First line of the agent-only part on a batch of answers from the Questions panel. */
export const DECISION_ANSWERS_MARKER = "[decision answers]";

/** One answer from the Questions panel: a picked option, his own words, or both. */
export interface DecisionAnswer { decisionId: string; selectedOption?: string | null; customText?: string | null }

/**
 * The one message the Questions panel sends for him: each question he answered with his answer, in his
 * voice, and an agent-only note saying which cards the plugin already resolved.
 */
export function formatDecisionAnswers(
  answered: readonly { decision: Pick<Decision, "id" | "question" | "taskKey" | "lane">; answer: DecisionAnswer }[],
  stillOpen: readonly Pick<Decision, "id" | "taskKey" | "lane">[],
): { visible: string; agentOnly: string } {
  const subject = (decision: Pick<Decision, "taskKey" | "lane">) => decision.taskKey ?? (decision.lane ? `${printable(decision.lane)} lane` : null);
  const blocks = answered.map(({ decision, answer }, index) => {
    const option = answer.selectedOption?.trim() ? printable(answer.selectedOption) : null;
    const note = answer.customText?.trim() ? answer.customText.trim().split(/\r?\n/).map(printable).filter(Boolean).join("\n   ") : null;
    const reply = option && note ? `${option}. ${note}` : option ?? note ?? "";
    const head = subject(decision);
    return `${answered.length > 1 ? `${index + 1}. ` : ""}**${head ? `${head} · ` : ""}${printable(decision.question)}**\n${answered.length > 1 ? "   " : ""}${reply}`;
  });
  const visible = [answered.length > 1 ? "Answers to your open questions:" : "Answer to your open question:", "", blocks.join("\n\n")].join("\n");
  const label = (decision: Pick<Decision, "id" | "taskKey" | "lane">) => `${decision.id}${subject(decision) ? ` (${subject(decision)})` : ""}`;
  const agentOnly = [
    `${DECISION_ANSWERS_MARKER} The Bots plugin already resolved ${answered.map(({ decision }) => label(decision)).join(", ")}. Act on these answers; do not call bot_raise resolve for them.`,
    ...(stillOpen.length ? [`Still open and unanswered: ${stillOpen.map(label).join(", ")}. Keep waiting on those.`] : []),
  ].join(" ");
  return { visible, agentOnly };
}
