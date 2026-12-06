// Until BOT-50, the worker board sweep and `bb bots message` from a bare CLI sent without a
// sender thread, and BB drew those as user bubbles, as if Dhiyaan typed them (BOT-39). Every send
// now names a sender (lib/plugin-send.ts) and BB draws "Message from …" itself. This module still
// labels the older messages already in timelines; a new send never matches, because a send with a
// sender is not shown as the user's.
//
// An all-agent-only send would hide the bubble, but BB then renders no message, so a
// `messageMetadata` line has nothing to sit on (docs/spikes/BOT-39.md). The visible text stays.
import { z } from "zod";

/** First line of the agent-only part of a worker board message (`lib/worker-board-server.ts`). */
export const WORKER_BOARD_MARKER = "[worker board]";
/** First line of the agent-only part of a bot-to-bot message (`lib/bots-cli.ts`). */
export const BOT_MESSAGE_MARKER = "[bot message]";

export const pluginMessageLabelSchema = z.object({ kind: z.enum(["worker-board", "bot-message"]), label: z.string() }).strict();
export type PluginMessageLabel = z.infer<typeof pluginMessageLabelSchema>;

const LABELS: readonly (readonly [string, PluginMessageLabel])[] = [
  [WORKER_BOARD_MARKER, { kind: "worker-board", label: "Worker board · automatic" }],
  [BOT_MESSAGE_MARKER, { kind: "bot-message", label: "Sent with bb bots message" }],
];

/** BB's id for a realized user message is `<threadId>:user-seed:<event seq>`. Anything else is not ours to label. */
const USER_MESSAGE_ID = /^([A-Za-z0-9_-]{1,128}):user-seed:(\d{1,15})$/;

const turnRequested = z.object({
  type: z.literal("client/turn/requested"), seq: z.number(),
  data: z.object({ originPluginId: z.unknown(), initiator: z.unknown(), senderThreadId: z.string().nullish(), input: z.array(z.unknown()) }),
});
const agentOnlyText = z.object({ type: z.literal("text"), visibility: z.literal("agent-only"), text: z.string() });

/**
 * The label for one `client/turn/requested` event, or null. It must be this plugin's send,
 * shown as the user's (initiator "user", no sender: BB attributes sends with a sender itself),
 * and carry an agent-only text part that starts with one of our markers. A visible part with a
 * marker, another plugin's send, or our own send of Dhiyaan's words (bot starts, failover
 * resends) has none, so his own messages are never relabelled.
 */
function pluginMessageLabel(raw: unknown, pluginId: string, seq: number): PluginMessageLabel | null {
  const event = turnRequested.safeParse(raw).data;
  if (event?.seq !== seq) return null;
  const { data } = event;
  if (data.originPluginId !== pluginId || data.initiator !== "user" || (data.senderThreadId ?? "") !== "") return null;
  for (const raw of data.input) {
    const part = agentOnlyText.safeParse(raw).data;
    const found = part && LABELS.find(([marker]) => part.text.startsWith(marker));
    if (found) return found[1];
  }
  return null;
}

type EventReader = { threads: { events: { list(args: { threadId: string; afterSeq?: string; limit?: string; types?: readonly ["client/turn/requested"] }): Promise<readonly unknown[]> } } };
const CACHE_LIMIT = 2_000;

/** Reads the event behind a message id once; an event never changes, so results are cached. Fails closed: errors label nothing. */
export function createPluginMessageLabels(sdk: EventReader, pluginId: string) {
  const cache = new Map<string, PluginMessageLabel | null>();
  return {
    async label(messageId: string): Promise<PluginMessageLabel | null> {
      const cached = cache.get(messageId);
      if (cached !== undefined) return cached;
      const match = USER_MESSAGE_ID.exec(messageId);
      const seq = Number(match?.[2]);
      const threadId = match?.[1];
      if (threadId === undefined || !Number.isSafeInteger(seq) || seq <= 0) return null;
      let rows: readonly unknown[];
      try { rows = await sdk.threads.events.list({ threadId, afterSeq: String(seq - 1), limit: "1", types: ["client/turn/requested"] }); }
      catch { return null; }
      const value = pluginMessageLabel(rows.at(0), pluginId, seq);
      const oldest = cache.keys().next();
      if (cache.size >= CACHE_LIMIT && oldest.done !== true) cache.delete(oldest.value);
      cache.set(messageId, value);
      return value;
    },
  };
}
