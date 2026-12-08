// A worker under a bot does not open question dialogs to Dhiyaan (it spams his sidebar and bypasses
// Main). BB has no hook that runs before a provider's question is shown, so the server answers it the
// moment BB announces it (`interaction.pending`): the worker is told to send its options and
// recommendation to its parent and carry on, and the question itself is forwarded to the parent.
// This works for every provider; the Claude Code PreToolUse hook in the config repo covers only Claude.
// Codex and ACP harnesses have no native question BB can show, so BB gives them the AskUserQuestion
// tool of its built-in ask-user-question plugin. That question is the plugin's form, not a provider
// `user_question`, and it is answered with `interactions.respond` instead of `resolve`.
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { isTyped } from "./message-lanes";

export type UserQuestion = {
  id: string;
  prompt: string;
  shortLabel?: string;
  options?: readonly { label: string; value: string; description?: string }[];
  allowFreeText: boolean;
};

export type QuestionResolution = Parameters<BbPluginApi["sdk"]["threads"]["interactions"]["resolve"]>[0]["resolution"];
type Interaction = PluginThreadEventPayloads["interaction.pending"]["interaction"];

/** BB's built-in plugin behind the AskUserQuestion tool of Codex and ACP harnesses. */
export const ASK_USER_QUESTION_PLUGIN = "ask-user-question";

/** BB refuses a free-text answer longer than this (BB 0.51.0, `User question free text cannot exceed`). */
export const FREE_TEXT_LIMIT = 4096;
const FORWARD_LIMIT = 12_000;

const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The answer the worker gets instead of Dhiyaan's. */
export function workerAnswer(parentThreadId: string, forwarded: boolean): string {
  const tell = `bb thread tell ${quote(parentThreadId)} --mode queue '<question, options, your recommendation and why>'`;
  return [
    "This question was not shown to the user. You are a worker under a bot, so questions go to your parent thread, never to the user directly.",
    forwarded
      ? `Bots Sidebar forwarded the question to your parent thread ${parentThreadId}. Send it your options and your recommendation: ${tell}`
      : `Forwarding it to your parent thread ${parentThreadId} failed, so send it yourself: ${tell}`,
    "Then carry on with your recommended option (or the safest reversible one) and note the decision in your final report. Stop only before something irreversible.",
  ].join("\n\n");
}

const isQuestion = (value: unknown): value is UserQuestion => {
  const question = value as Partial<UserQuestion> | null;
  return typeof question?.id === "string" && typeof question.prompt === "string" && typeof question.allowFreeText === "boolean"
    && (question.options === undefined || (Array.isArray(question.options) && question.options.every((option) => typeof option?.label === "string")));
};

/**
 * The questions a pending interaction asks the user: a provider's question, or the form of BB's
 * ask-user-question plugin. Null for anything else (approvals, other plugins' forms, a form whose
 * shape changed), which stays with the user.
 */
export function askedQuestions(interaction: Interaction): { form: boolean; questions: readonly UserQuestion[] } | null {
  if (interaction.payload.kind === "user_question") return { form: false, questions: interaction.payload.questions as readonly UserQuestion[] };
  const origin = interaction.origin;
  if (interaction.payload.kind !== "plugin" || origin?.kind !== "plugin" || origin.pluginId !== ASK_USER_QUESTION_PLUGIN) return null;
  const questions = (interaction.payload.data as { questions?: unknown } | null)?.questions;
  return Array.isArray(questions) && questions.length > 0 && questions.every(isQuestion) ? { form: true, questions } : null;
}

/** Every question gets the instruction as its free-text answer: Codex rejects an answer with nothing in it. */
function freeTextAnswers(questions: readonly Pick<UserQuestion, "id">[], text: string) {
  const freeText = clip(text, FREE_TEXT_LIMIT);
  return Object.fromEntries(questions.map((question) => [question.id, { selected: [] as string[], freeText }]));
}

export function workerResolution(questions: readonly Pick<UserQuestion, "id">[], text: string): QuestionResolution {
  return { kind: "user_answer", answers: freeTextAnswers(questions, text) };
}

/** The ask-user-question form's value: the same free-text answer, no option picked. */
export function workerFormValue(questions: readonly Pick<UserQuestion, "id">[], text: string) {
  return { answers: freeTextAnswers(questions, text) };
}

/** True when some question only takes a listed option: BB refuses a free-text answer to it. */
export function needsSeparateNote(questions: readonly Pick<UserQuestion, "allowFreeText">[]): boolean {
  return questions.some((question) => !question.allowFreeText);
}

/** The queued message the parent gets: the questions as the worker asked them. */
export function forwardedQuestion(worker: { id: string; title?: string | null }, questions: readonly UserQuestion[]): string {
  const name = worker.title?.trim() ? `${worker.id} (${worker.title.trim()})` : worker.id;
  const lines = [
    `Your worker ${name} tried to ask the user a question. Bots Sidebar kept it out of the user's sidebar and told the worker to send you its options and recommendation and carry on.`,
  ];
  questions.forEach((question, index) => {
    const heading = questions.length > 1 ? `Question ${index + 1}` : "Question";
    lines.push("", `${heading}${question.shortLabel?.trim() ? `: ${question.shortLabel.trim()}` : ""}`, question.prompt.trim());
    for (const option of question.options ?? []) lines.push(`- ${option.label}${option.description?.trim() ? `: ${option.description.trim()}` : ""}`);
  });
  lines.push("", `Answer it with bb thread tell ${quote(worker.id)} '<answer>', or relay it to the user's Main bot if only the user can decide.`);
  return clip(lines.join("\n"), FORWARD_LIMIT);
}

type TurnRequested = { type?: unknown; data?: unknown };
type TurnRequestedData = { source?: unknown; initiator?: unknown; senderThreadId?: unknown; originPluginId?: unknown; input?: unknown };

/**
 * Whether Dhiyaan typed into the thread after the spawn brief: a `tell` (not the `spawn` that carried
 * the brief) that he sent himself. An agent's tell carries its sender thread, so it does not count.
 */
export function userTypedAfterBrief(events: readonly TurnRequested[], pluginId: string): boolean {
  return events.some((event) => {
    const data = event.type === "client/turn/requested" && event.data && typeof event.data === "object" ? event.data as TurnRequestedData : undefined;
    if (!data || data.source !== "tell") return false;
    return isTyped({
      initiator: data.initiator as never,
      senderThreadId: typeof data.senderThreadId === "string" ? data.senderThreadId : null,
      originPluginId: typeof data.originPluginId === "string" ? data.originPluginId : null,
      content: Array.isArray(data.input) ? data.input : [],
    }, pluginId);
  });
}

/** The "Worker questions" setting: bot IDs whose workers may still ask the user directly. */
export function parseDirectAskBots(raw: unknown): Set<string> {
  const value: unknown = JSON.parse(String(raw ?? "[]").trim() || "[]");
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !/^bot_[a-z0-9]+$/.test(id))) {
    throw new Error("Use a JSON array of bot IDs, for example [\"bot_abc123\"].");
  }
  return new Set(value as string[]);
}
