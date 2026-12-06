import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isNotFound } from "./kernel";
import { USER_WORDS_MARKER } from "./message-lanes";

// BB draws a plugin send without a sender thread as the user's own right-aligned bubble, the
// same as a message Dhiyaan types; with one it draws its own "Message from <thread>" row
// (docs/spikes/BOT-39.md, BOT-50.md). So every message this plugin sends goes through
// sendFromThread, and the sender is required. tests/plugin-sends.test.ts fails on any other
// send call. The plugin's sends of his own words are thread spawns (bot starts, harness
// switches, failover retries) and sendUserWords below (answers from the Questions panel).

type SendArgs = Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0];
export type PluginSendArgs = Omit<SendArgs, "senderThreadId"> & { senderThreadId: string };

export function sendFromThread(bb: BbPluginApi, request: PluginSendArgs) {
  if (request.senderThreadId === "") throw new Error("A plugin message needs a sender thread.");
  if (request.senderThreadId === request.threadId) throw new Error("A plugin message cannot name its recipient as its sender.");
  return bb.sdk.threads.send(request);
}

/** A plugin message's input: the visible text, then the agent-only context. */
export const pluginInput = (visible: string, agentOnly: string) => [
  { type: "text" as const, text: visible, mentions: [] },
  { type: "text" as const, text: agentOnly, mentions: [], visibility: "agent-only" as const },
];

/**
 * His own words, sent for him into a thread with no sender, so BB draws his bubble. The input must
 * carry userWordsPart() (lib/message-lanes.ts), which keeps it in his lane (BOT-49). Only the
 * Questions panel uses this: what it sends is what he picked and typed there.
 */
export function sendUserWords(bb: BbPluginApi, request: Omit<SendArgs, "senderThreadId">) {
  const marked = request.input.some((part) => part.type === "text" && part.visibility === "agent-only" && part.text.startsWith(USER_WORDS_MARKER));
  if (!marked) throw new Error("A send of the user's own words must carry userWordsPart().");
  return bb.sdk.threads.send(request);
}

/** Title of the stand-in sender: BB shows it on the message row while the thread is listed. */
export const STAND_IN_SENDER_TITLE = "bb bots message";
const STAND_IN_PROMPT = "This thread only stands in as the sender of messages sent with bb bots message from a command line, where no agent thread is sending. It never runs.";
// The stand-in's only input is scheduled this far ahead and deleted at once, so it never runs a turn.
const NEVER_MS = 10 * 365 * 24 * 60 * 60 * 1000;

type Near = { projectId: string; environmentId: string | null };
export type StandInSender = (near: Near) => Promise<string>;

/**
 * Who a plugin message about other threads comes from, so BB draws "Message from <that thread>": the
 * first listed thread that still exists, preferring one not archived (BB names an archived sender only
 * "Agent"; it refuses a deleted one), never the recipient; else the stand-in sender next to `near`.
 */
export async function senderFor(bb: BbPluginApi, recipientId: string, candidates: readonly string[], near: () => Promise<Near>, standIn: StandInSender): Promise<string> {
  const threads = await Promise.all([...new Set(candidates)].filter((id) => id !== recipientId)
    .map((threadId) => bb.sdk.threads.get({ threadId }).catch(() => null)));
  const existing = threads.flatMap((thread) => thread !== null && thread.deletedAt === null ? [thread] : []);
  return (existing.find((thread) => thread.archivedAt === null) ?? existing.at(0))?.id ?? standIn(await near());
}

/**
 * The sender for a message with no agent thread behind it (`bb bots message` from a bare command
 * line). One hidden thread per plugin install, created on first use next to the recipient: it never
 * runs a turn, and it is archived at once, so BB refuses any reply to it (HTTP 409) and nothing
 * starts a turn nobody reads. It carries this plugin's origin, so routing never binds it to a bot.
 * A deleted stand-in is replaced on the next send.
 */
export function createStandInSender(bb: BbPluginApi, state: { get(): string | null; set(threadId: string): void }): StandInSender {
  let creating: Promise<string> | null = null;
  async function create(near: Near): Promise<string> {
    const thread = await bb.sdk.threads.spawn({
      projectId: near.projectId, title: STAND_IN_SENDER_TITLE, visibility: "hidden",
      // A scheduled conversation has no environment until its first turn. The stand-in never runs a
      // turn either, so the project's default is never built for it.
      environment: near.environmentId === null ? { type: "project-default" } : { type: "reuse", environmentId: near.environmentId },
      sendAt: Date.now() + NEVER_MS,
      input: [{ type: "text", text: STAND_IN_PROMPT, mentions: [], visibility: "agent-only" }],
    });
    state.set(thread.id);
    for (const queued of await bb.sdk.threads.queuedMessages.list({ threadId: thread.id })) {
      await bb.sdk.threads.queuedMessages.delete({ threadId: thread.id, queuedMessageId: queued.id });
    }
    await bb.sdk.threads.archive({ threadId: thread.id });
    return thread.id;
  }
  return async function standInSender(near) {
    const saved = state.get();
    if (saved !== null) {
      // A temporary BB error says nothing about the stand-in: keep it rather than create another.
      const thread = await bb.sdk.threads.get({ threadId: saved }).catch((error: unknown) => isNotFound(error) ? null : "unknown" as const);
      if (thread === "unknown") return saved;
      if (thread?.deletedAt === null) {
        // An earlier creation that failed after the spawn, or a stand-in someone unarchived, could take replies.
        if (thread.archivedAt === null) await bb.sdk.threads.archive({ threadId: saved });
        return saved;
      }
    }
    creating ??= create(near).finally(() => { creating = null; });
    return creating;
  };
}
