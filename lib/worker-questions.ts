// A worker under a bot does not open question dialogs to Dhiyaan (it spams his sidebar and bypasses
// Main). BB has no hook that runs before a provider's question is shown, so the server answers it the
// moment BB announces it (`interaction.pending`): the worker is told to send its options and
// recommendation to its parent and carry on, and the question itself is forwarded to the parent.
// This works for every provider; the Claude Code PreToolUse hook in the config repo covers only Claude.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isTyped } from "./message-lanes";

export type UserQuestion = {
  id: string;
  prompt: string;
  shortLabel?: string;
  options?: readonly { label: string; value: string; description?: string }[];
  allowFreeText: boolean;
};

export type QuestionResolution = Parameters<BbPluginApi["sdk"]["threads"]["interactions"]["resolve"]>[0]["resolution"];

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

/** Every question gets the instruction as its free-text answer: Codex rejects an answer with nothing in it. */
export function workerResolution(questions: readonly Pick<UserQuestion, "id">[], text: string): QuestionResolution {
  const freeText = clip(text, FREE_TEXT_LIMIT);
  return { kind: "user_answer", answers: Object.fromEntries(questions.map((question) => [question.id, { selected: [], freeText }])) };
}

/** True when some question only takes a listed option: ACP providers then cannot pass the text on. */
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
