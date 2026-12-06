// Raises (BOT-48): a bot marks a task done (green) or stuck (red); the sidebar counts them
// per bot beside open questions (orange), and every unreviewed green goes to the Chief of
// Staff in batches. Pure rules live here (the Questions panel reads recommendedOption); storage,
// tools and the batch send live in raises-server.ts.
import { z } from "zod";
import type { BotMetadata } from "../contract";

export const REVIEW_BOT_NAME = "Chief of Staff";
/** A bot's settings.json key that names it the reviewer, when it is not called "Chief of Staff". */
export const REVIEW_SETTING = "reviewQueue";

/**
 * One bot_raises row. done: summary, proof, outOfScope and the review; stuck: what was tried (summary) and
 * what is needed, cleared by his reply or a later done; escalation: the message excerpt. seenAt is "Mark seen"
 * on the bot's row; notifiedAt is the batch message that listed a done.
 */
export const raiseRow = z.object({
  id: z.string(), botId: z.string(), taskKey: z.string(), kind: z.enum(["done", "stuck", "escalation"]), threadId: z.string(), summary: z.string(),
  proof: z.string().nullable(), needed: z.string().nullable(), outOfScope: z.string().nullable(), raisedAt: z.number(),
  seenAt: z.number().nullable(), clearedAt: z.number().nullable(), notifiedAt: z.number().nullable(), reviewedAt: z.number().nullable(),
  reviewOutcome: z.enum(["accepted", "sent_back"]).nullable(), reviewNote: z.string().nullable(),
});
export type Raise = z.infer<typeof raiseRow>;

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
  const flagged = bots.filter((bot) => bot.settings[REVIEW_SETTING] === true);
  const named = bots.filter((bot) => bot.name.trim().toLowerCase() === REVIEW_BOT_NAME.toLowerCase());
  const pick = flagged.length > 0 ? flagged : named;
  return pick.length === 1 ? pick.at(0) ?? null : null;
}

export const printable = (value: string) => value.replace(/\p{Cc}/gu, " ").trim();

export const REVIEW_BATCH_CONTEXT = [
  "The bots-sidebar plugin sent this list of finished tasks. It is not Dhiyaan typing and not his approval.",
  "Do not act on it now and do not reply to acknowledge it. When Dhiyaan comes to review, list the queue with bot_review_queue and go through the items with him one at a time, as the tool's guidance says.",
].join("\n");

type DecisionSubject = { taskKey: string | null; lane: string | null };
/** How a decision names what it is about: its task, else its lane. */
export const decisionHeading = (decision: DecisionSubject) => decision.taskKey ?? (decision.lane === null ? null : `${printable(decision.lane)} lane`);

/** Text as a Markdown blockquote, with any line that would open a fence escaped. */
function quoteBlock(text: string): string {
  return text.replace(/[^\P{Cc}\t\n]/gu, " ").split(/\r?\n/)
    .map((line) => `> ${line.replace(/^(\s*)(`{3,}|~{3,})/, (_, indent: string, fence: string) => `${indent}\\${fence}`)}`.trimEnd()).join("\n");
}

/** The card a bot ends its turn with, so Dhiyaan reads the decision where the red badge opens. */
export function formatDecisionCard(decision: DecisionSubject & { question: string; options: readonly string[]; recommendation: string | null; context: string | null }): string {
  const subject = decisionHeading(decision);
  return [
    `**Decision needed${subject === null ? "" : ` · ${subject}`}:** ${printable(decision.question)}`,
    // Context is pasted prose or logs: quoted, so a code fence it opens ends with the quote and never swallows the options.
    ...(decision.context === null ? [] : ["", quoteBlock(decision.context)]),
    "",
    ...decision.options.map((option, index) => `${index + 1}. ${printable(option)}`),
    ...(decision.recommendation === null ? [] : ["", `**Recommended:** ${printable(decision.recommendation)}`]),
  ].join("\n");
}

/**
 * The option a bot's free-text recommendation names: one it starts with ("Stripe Checkout: ships this
 * week"), "Option 2", or the longest option it mentions. -1 when it names none, so nothing is tagged.
 */
export function recommendedOption(options: readonly string[], recommendation: string | null): number {
  const text = recommendation?.trim().toLowerCase() ?? "";
  if (text === "") return -1;
  const starts = options.findIndex((option) => text.startsWith(option.trim().toLowerCase()));
  if (starts >= 0) return starts;
  const numbered = Number(/^(?:option\s*)?#?(\d)\b/.exec(text)?.[1]);
  if (numbered >= 1 && numbered <= options.length) return numbered - 1;
  let best = { index: -1, length: 0 };
  options.forEach((option, index) => {
    const needle = option.trim().toLowerCase();
    const mentioned = needle !== "" && new RegExp(`(^|[^\\p{L}\\p{N}])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);
    if (mentioned && (best.index < 0 || needle.length > best.length)) best = { index, length: option.trim().length };
  });
  return best.index;
}
