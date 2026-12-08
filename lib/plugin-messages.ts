// Until BOT-50, the worker board sweep and `bb bots message` from a bare CLI sent without a
// sender thread, and BB drew those as user bubbles, as if Dhiyaan typed them (BOT-39). Every send
// now names a sender (lib/plugin-send.ts) and BB draws "Message from …" itself. This module still
// labels the older messages already in timelines; a new send never matches, because a send with a
// sender is not shown as the user's.
//
// An all-agent-only send would hide the bubble, but BB then renders no message, so a
// `messageMetadata` line has nothing to sit on (docs/spikes/BOT-39.md). The visible text stays.

import { isRecord } from "./boundary";

/** First line of the agent-only part of a worker board message (`lib/worker-board-server.ts`). */
export const WORKER_BOARD_MARKER = "[worker board]";
/** First line of the agent-only part of a bot-to-bot message (`lib/bots-cli.ts`). */
export const BOT_MESSAGE_MARKER = "[bot message]";

export type PluginMessageKind = "worker-board" | "bot-message";
export type PluginMessageLabel = { kind: PluginMessageKind; label: string };

const LABELS: Record<PluginMessageKind, string> = {
  "worker-board": "Worker board · automatic",
  "bot-message": "Sent with bb bots message",
};

/** BB's id for a realized user message is `<threadId>:user-seed:<event seq>`. Anything else is not ours to label. */
export function parseUserMessageId(id: string): { threadId: string; seq: number } | null {
  const match = /^([A-Za-z0-9_-]{1,128}):user-seed:(\d{1,15})$/.exec(id);
  if (!match) return null;
  const seq = Number(match[2]);
  return Number.isSafeInteger(seq) && seq > 0 ? { threadId: match[1]!, seq } : null;
}

type TurnRequested = { type?: unknown; seq?: unknown; data?: { originPluginId?: unknown; initiator?: unknown; senderThreadId?: unknown; input?: unknown } };

/**
 * The label for one `client/turn/requested` event, or null. It must be this plugin's send,
 * shown as the user's (initiator "user", no sender: BB attributes sends with a sender itself),
 * and carry an agent-only text part that starts with one of our markers. A visible part with a
 * marker, another plugin's send, or our own send of Dhiyaan's words (bot starts, failover
 * resends) has none, so his own messages are never relabelled.
 */
export function pluginMessageLabel(event: TurnRequested, pluginId: string, seq: number): PluginMessageLabel | null {
  if (event.type !== "client/turn/requested" || event.seq !== seq) return null;
  const data = event.data;
  if (!data || data.originPluginId !== pluginId || data.initiator !== "user" || data.senderThreadId) return null;
  if (!Array.isArray(data.input)) return null;
  for (const part of data.input) {
    if (!isRecord(part) || part.type !== "text" || part.visibility !== "agent-only" || typeof part.text !== "string") continue;
    const kind: PluginMessageKind | null = part.text.startsWith(WORKER_BOARD_MARKER) ? "worker-board"
      : part.text.startsWith(BOT_MESSAGE_MARKER) ? "bot-message" : null;
    if (kind) return { kind, label: LABELS[kind] };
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
      if (cache.has(messageId)) return cache.get(messageId)!;
      const ref = parseUserMessageId(messageId);
      if (!ref) return null;
      let rows: readonly unknown[];
      try { rows = await sdk.threads.events.list({ threadId: ref.threadId, afterSeq: String(ref.seq - 1), limit: "1", types: ["client/turn/requested"] }); }
      catch { return null; }
      const first = rows[0];
      const event: TurnRequested | null = isRecord(first)
        ? { type: first.type, seq: first.seq, data: isRecord(first.data) ? first.data : undefined }
        : null;
      const value = event ? pluginMessageLabel(event, pluginId, ref.seq) : null;
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(messageId, value);
      return value;
    },
  };
}
