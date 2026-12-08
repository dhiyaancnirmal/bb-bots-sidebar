// Applies lib/worker-questions.ts: answers a worker's question dialog for it as soon as BB announces it.
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { isTyped, sendMode } from "./message-lanes";
import { sendFromThread } from "./plugin-send";
import { askedQuestions, forwardedQuestion, needsSeparateNote, userTypedAfterBrief, workerAnswer, workerFormValue, workerResolution } from "./worker-questions";

type Pending = PluginThreadEventPayloads["interaction.pending"];
type Role = { botId: string; kind: "conversation" | "agent" | "routine" } | null;

const EVENT_PAGE = 100; // BB's page limit for thread events
const MAX_PAGES = 50;
const HANDLED_LIMIT = 500;

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function createWorkerQuestionGuard({ bb, roleOf, asksDirectly }: {
  bb: BbPluginApi;
  /** Which bot the thread belongs to and how; "agent" is a worker below a bot. */
  roleOf: (threadId: string) => Promise<Role>;
  /** The bot's workers may still ask the user directly (the "Worker questions" setting). */
  asksDirectly: (botId: string) => boolean;
}) {
  const handled = new Set<string>();

  async function userTyped(threadId: string): Promise<boolean> {
    // A message he typed while the worker runs waits in its queue until the turn ends.
    const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
    if (queued.some((row) => isTyped(row, bb.pluginId))) return true;
    let afterSeq: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "asc", limit: String(EVENT_PAGE), ...(afterSeq ? { afterSeq } : {}) });
      if (userTypedAfterBrief(events, bb.pluginId)) return true;
      if (events.length < EVENT_PAGE) return false;
      afterSeq = String(events[events.length - 1]!.seq);
    }
    return false;
  }

  /** Whether this question is one to keep from the user; null when it should be shown. */
  async function parentFor({ thread, interaction }: Pending): Promise<string | null> {
    if (!askedQuestions(interaction) || interaction.status !== "pending") return null;
    const parent = thread.parentThreadId;
    if (!parent) return null;
    const role = await roleOf(thread.id);
    if (role?.kind !== "agent" || asksDirectly(role.botId)) return null;
    // He talks to this worker himself: its questions are for him.
    if (await userTyped(thread.id)) return null;
    return parent;
  }

  async function onPending(event: Pending) {
    const { thread, interaction } = event;
    if (handled.has(interaction.id)) return;
    let parent: string | null;
    try { parent = await parentFor(event); } catch (error) {
      bb.log.warn(`Worker questions: could not check ${thread.id}; the question stays with the user. ${errorText(error)}`);
      return;
    }
    const asked = askedQuestions(interaction);
    if (!parent || !asked) return;
    handled.add(interaction.id);
    if (handled.size > HANDLED_LIMIT) handled.delete(handled.values().next().value!);
    const { form, questions } = asked;
    let forwarded = false;
    try {
      await sendFromThread(bb, { threadId: parent, senderThreadId: thread.id, mode: sendMode(null), input: [{ type: "text", text: forwardedQuestion(thread, questions), mentions: [] }] });
      forwarded = true;
    } catch (error) {
      bb.log.warn(`Worker questions: forwarding ${thread.id}'s question to ${parent} failed: ${errorText(error)}`);
    }
    const answer = workerAnswer(parent, forwarded);
    const target = { threadId: thread.id, interactionId: interaction.id };
    let answered = false;
    // Codex and Claude Code take free text on every question. BB refuses free text on a question that
    // only takes a listed option (ACP forms), and picking an option would decide for the worker.
    if (!needsSeparateNote(questions)) {
      try {
        if (form) await bb.sdk.threads.interactions.respond({ ...target, value: workerFormValue(questions, answer) });
        else await bb.sdk.threads.interactions.resolve({ ...target, resolution: workerResolution(questions, answer) });
        answered = true;
      } catch (error) {
        bb.log.info(`Worker questions: answering ${interaction.id} in ${thread.id} failed: ${errorText(error)}`);
      }
    }
    if (!answered) {
      // Answered first by someone else, or withdrawn: nothing is waiting any more.
      const current = await bb.sdk.threads.interactions.get(target).catch(() => null);
      if (current?.status !== "pending") return;
      // BB can only withdraw a provider's question by stopping the turn that waits on it. A plugin form
      // has no turn waiting on it (its tool returned at once), so it is cancelled. The instruction then
      // starts the worker's next turn.
      try {
        if (form) await bb.sdk.threads.interactions.cancel(target);
        else await bb.sdk.threads.stop({ threadId: thread.id });
      } catch (error) {
        bb.log.warn(`Worker questions: could not withdraw ${interaction.id} in ${thread.id}; it stays with the user. ${errorText(error)}`);
        return;
      }
      await sendFromThread(bb, { threadId: thread.id, senderThreadId: parent, mode: sendMode(null), input: [{ type: "text", text: answer, mentions: [] }] })
        .catch((error: unknown) => bb.log.warn(`Worker questions: telling ${thread.id} where its question went failed: ${errorText(error)}`));
    }
    bb.log.info(`Worker questions: routed ${interaction.id} from ${thread.id} to ${parent}${answered ? "" : form ? " (form cancelled)" : " (turn stopped)"}${forwarded ? "" : " (forward failed)"}`);
  }

  bb.events.on("interaction.pending", (event) => onPending(event).catch((error: unknown) => {
    bb.log.warn(`Worker questions: ${errorText(error)}`);
  }));
  return { onPending };
}
