import type { BbPluginApi } from "@get-bb/plugin-sdk";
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
  if (!request.senderThreadId) throw new Error("A plugin message needs a sender thread.");
  if (request.senderThreadId === request.threadId) throw new Error("A plugin message cannot name its recipient as its sender.");
  return bb.sdk.threads.send(request);
}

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

export interface StandInState { get(): string | null; set(threadId: string): void }

/**
 * The sender for a message with no agent thread behind it (`bb bots message` from a bare command
 * line). One hidden thread per plugin install, created on first use next to the recipient: it never
 * runs a turn, and it is archived at once, so BB refuses any reply to it (HTTP 409) and nothing
 * starts a turn nobody reads. It carries this plugin's origin, so routing never binds it to a bot.
 * A deleted stand-in is replaced on the next send.
 */
// BB answers a thread that no longer exists with HTTP 404 ("HTTP 404: Thread not found").
export function isNotFound(error: unknown) {
  return (error as { status?: unknown } | null)?.status === 404 || (error instanceof Error && /^HTTP 404\b/.test(error.message));
}

export function createStandInSender(bb: BbPluginApi, state: StandInState) {
  let creating: Promise<string> | null = null;
  async function create(near: { projectId: string; environmentId: string | null }): Promise<string> {
    const thread = await bb.sdk.threads.spawn({
      projectId: near.projectId, title: STAND_IN_SENDER_TITLE, visibility: "hidden",
      // A scheduled conversation has no environment until its first turn. The stand-in never runs a
      // turn either, so the project's default is never built for it.
      environment: near.environmentId ? { type: "reuse", environmentId: near.environmentId } : { type: "project-default" },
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
  return async function standInSender(near: { projectId: string; environmentId: string | null }): Promise<string> {
    const saved = state.get();
    if (saved) {
      const thread = await bb.sdk.threads.get({ threadId: saved }).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        // A temporary BB error says nothing about the stand-in: keep it rather than create another.
        return undefined;
      });
      if (thread === undefined) return saved;
      if (thread && !thread.deletedAt) {
        // An earlier creation that failed after the spawn, or a stand-in someone unarchived, could take replies.
        if (!thread.archivedAt) await bb.sdk.threads.archive({ threadId: saved });
        return saved;
      }
    }
    creating ??= create(near).finally(() => { creating = null; });
    return creating;
  };
}
