// Two lanes in every thread's queue (BOT-49). A message Dhiyaan typed is always ahead of every
// message a bot, an agent, a plugin or core sent, and it starts the next turn on its own. A
// message from anyone else never steers into a running turn unless `bb bots message --urgent`
// sent it with a reason from URGENT_REASONS. Enforced by the dispatch hook (`laneDecision`),
// not by instructions; the `message.queued` handler (`laneMoves`) makes BB's Queue box show the
// same order. Evidence: docs/spikes/BOT-49.md.
import type { MessageDispatchHookContext, MessageDispatchHookDecision, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isRecord } from "./boundary";
import { BOT_MESSAGE_MARKER } from "./plugin-messages";

type ThreadQueuedMessage = PluginThreadEventPayloads["message.queued"]["entry"];

export const URGENT_REASONS = {
  "stop-work": "the recipient must stop or change what it is doing now",
  "blocking-question": "the sender is blocked until the recipient answers",
  conflict: "the recipient's current work conflicts with other work in progress",
} as const;
const urgentReasonSchema = z.enum(["stop-work", "blocking-question", "conflict"]);
export type UrgentReason = z.infer<typeof urgentReasonSchema>;

export function parseUrgentReason(value: string): UrgentReason {
  const parsed = urgentReasonSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Unknown urgent reason "${value}". Use one of: ${Object.keys(URGENT_REASONS).join(", ")}. Without --urgent the message queues behind the running turn.`);
}

/** The agent-only line `bb bots message --urgent` adds right after BOT_MESSAGE_MARKER's line. */
export function urgentLine(reason: UrgentReason) {
  return `Urgent (${reason}): ${URGENT_REASONS[reason]}. It was sent into your running turn.`;
}
const URGENT_LINE = /^Urgent \(([a-z-]+)\): /m;

/** Every plugin send uses this mode; only a validated urgent reason steers. */
export function sendMode(urgent: UrgentReason | null): "queue-if-active" | "steer-if-active" {
  return urgent ? "steer-if-active" : "queue-if-active";
}

type Author = Pick<ThreadQueuedMessage, "initiator" | "senderThreadId" | "originPluginId"> & { content?: readonly unknown[] };
type TypedAuthor = { initiator: unknown; senderThreadId: string | null; originPluginId: string | null; content?: readonly unknown[] };
const agentOnlyTexts = (parts: readonly unknown[]): string[] => parts.flatMap((part) =>
  isRecord(part) && part.type === "text" && part.visibility === "agent-only" && typeof part.text === "string" ? [part.text] : []);

/** First line of the agent-only part this plugin adds when it sends Dhiyaan's own words for him. */
export const USER_WORDS_MARKER = "[user's own words]";
/** Add to a plugin send whose visible input is his: a bot start, a failover resend. Nothing else. */
export function userWordsPart(): { type: "text"; text: string; mentions: []; visibility: "agent-only" } {
  return { type: "text", text: `${USER_WORDS_MARKER} The visible message is the user's own; the Bots plugin sent it for them.`, mentions: [], visibility: "agent-only" };
}

/**
 * Dhiyaan's message: typed in the composer or with `bb thread tell` outside any thread (no sender
 * thread, no origin plugin), or his words this plugin resent for him (USER_WORDS_MARKER). A plugin
 * send without a sender is also initiator "user" (BOT-39), so originPluginId is what keeps the
 * worker board out of his lane.
 */
export function isTyped(row: TypedAuthor, pluginId: string): boolean {
  if (row.initiator === "user" && !row.senderThreadId && !row.originPluginId) return true;
  return row.originPluginId === pluginId && agentOnlyTexts(row.content ?? []).some((text) => text.startsWith(USER_WORDS_MARKER));
}

export const HELD_REASON = "Bot and agent messages wait for the running turn to end (bb bots message --urgent steers)";
export const BEHIND_REASON = "Waiting behind your message";

type DispatchContext = Pick<MessageDispatchHookContext, "attempt" | "initiator" | "senderThreadId" | "originPluginId" | "queuedMessages" | "experimental_submission"> & {
  input: { blocks: readonly unknown[] };
};

function urgent(ctx: DispatchContext, pluginId: string): boolean {
  if (ctx.originPluginId !== pluginId) return false;
  return agentOnlyTexts(ctx.input.blocks).some((text) => {
    const reason = text.startsWith(BOT_MESSAGE_MARKER) ? URGENT_LINE.exec(text)?.[1] : undefined;
    return reason !== undefined && Object.hasOwn(URGENT_REASONS, reason);
  });
}

/**
 * The dispatch hook's answer. `othersTyped` is whether the thread holds a typed message, not part
 * of this dispatch, that is waiting to go: theirs then waits so his starts the next turn.
 * Core notices (initiator "system", e.g. a child finished) and his own messages always proceed.
 */
export function laneDecision(ctx: DispatchContext, pluginId: string, othersTyped: boolean): MessageDispatchHookDecision {
  const rows: Author[] = ctx.queuedMessages.length ? ctx.queuedMessages : [{ initiator: ctx.initiator === "mixed" ? "agent" : ctx.initiator, senderThreadId: ctx.senderThreadId === "mixed" ? "mixed" : ctx.senderThreadId, originPluginId: ctx.originPluginId === "mixed" ? "mixed" : ctx.originPluginId, content: ctx.input.blocks }];
  if (ctx.experimental_submission || rows.some((row) => isTyped(row, pluginId)) || rows.every((row) => row.initiator === "system")) return { action: "proceed" };
  if (ctx.attempt === "join-turn") return urgent(ctx, pluginId) ? { action: "proceed" } : { action: "wait", reason: HELD_REASON };
  return othersTyped ? { action: "wait", reason: BEHIND_REASON } : { action: "proceed" };
}

/** A typed row still on its way to a turn: not dispatching, not given up, not scheduled for later. */
export function pendingTyped(row: Author & Pick<ThreadQueuedMessage, "state" | "sendAt">, pluginId: string, now: number): boolean {
  return isTyped(row, pluginId) && ["queued", "waiting", "failed_retrying"].includes(row.state) && (row.sendAt === null || row.sendAt <= now);
}

export type LaneMove = { queuedMessageId: string; previousQueuedMessageId: string | null; nextQueuedMessageId: string };
export type LaneGroup = { groupBoundaryQueuedMessageId: string; expectedGroupedPrefixQueuedMessageIds: string[] };
export type LaneOp = ({ kind: "move" } & LaneMove) | ({ kind: "group" } & LaneGroup);
type QueueRow = Pick<ThreadQueuedMessage, "id" | "state" | "groupWithNext" | "sendAt" | "model" | "reasoningLevel" | "permissionMode" | "serviceTier"> & Author;

/**
 * What to do to a thread's queue so BB shows and sends it in lanes (docs/spikes/BOT-49.md):
 * - His rows present: move them ahead of everyone else's, each lane keeping its order. BB's reorder
 *   also clears every group, so his go one turn each and theirs wait (the dispatch hook backs this up).
 * - Only theirs: group every row that is ready to go into one prefix, so they start one turn together.
 *   BB keeps each row's own sender in the combined turn.
 * Rows already dispatching stay at the head; nothing is grouped until they have left.
 */
export function lanePlan(rows: readonly QueueRow[], pluginId: string, now: number): LaneOp[] {
  const claimed = rows.filter((row) => row.state === "claimed").length;
  if (rows.slice(0, claimed).some((row) => row.state !== "claimed") || rows.slice(claimed).some((row) => row.state === "claimed")) return [];
  const rest = rows.slice(claimed);
  // A row scheduled for later goes last: it cannot be sent yet, and at the head it would stop theirs from
  // grouping. Once it is due, the hook holds theirs behind it.
  const later = (row: QueueRow) => row.sendAt !== null && row.sendAt > now;
  const his = (row: QueueRow) => isTyped(row, pluginId) && !later(row);
  const target = [...rows.slice(0, claimed), ...rest.filter(his), ...rest.filter((row) => !his(row) && !later(row)), ...rest.filter(later)].map((row) => row.id);
  if (target.some((id, index) => rows[index]!.id !== id)) {
    const order = rows.map((row) => row.id);
    const moves: LaneOp[] = [];
    for (let index = 0; index < target.length; index++) {
      const id = target[index]!;
      if (order[index] === id) continue;
      order.splice(order.indexOf(id), 1);
      moves.push({ kind: "move", queuedMessageId: id, previousQueuedMessageId: index ? target[index - 1]! : null, nextQueuedMessageId: order[index]! });
      order.splice(index, 0, id);
    }
    return moves;
  }
  if (claimed) return [];
  // His row starts a turn alone: clear any group that begins with it (a boundary at the head ungroups all).
  if (rest.some(his)) return rest.some((row) => row.groupWithNext) ? [{ kind: "group", groupBoundaryQueuedMessageId: rest[0]!.id, expectedGroupedPrefixQueuedMessageIds: [rest[0]!.id] }] : [];
  // BB groups only rows that share the head's sender thread and execution options; it refuses the rest.
  const head = rest[0];
  const joins = (row: QueueRow) => ["queued", "waiting"].includes(row.state) && (row.sendAt === null || row.sendAt <= now)
    && row.senderThreadId === head?.senderThreadId && row.model === head.model && row.reasoningLevel === head.reasoningLevel
    && row.permissionMode === head.permissionMode && row.serviceTier === head.serviceTier;
  const end = rest.findIndex((row) => !joins(row));
  const chunk = end < 0 ? rest : rest.slice(0, end);
  // Deleting a claimed non-lead row in BB 0.51.0 leaves its predecessor's groupWithNext true; clear dangling edges.
  if (chunk.length < 2) {
    return head && rest.some((row) => row.groupWithNext)
      ? [{ kind: "group", groupBoundaryQueuedMessageId: head.id, expectedGroupedPrefixQueuedMessageIds: [head.id] }]
      : [];
  }
  const grouped = rest.findIndex((row) => !row.groupWithNext) + 1;
  if (grouped === chunk.length && !rest.slice(chunk.length).some((row) => row.groupWithNext)) return [];
  return [{ kind: "group", groupBoundaryQueuedMessageId: chunk.at(-1)!.id, expectedGroupedPrefixQueuedMessageIds: chunk.map((row) => row.id) }];
}
