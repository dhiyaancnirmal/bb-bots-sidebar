import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotMetadata } from "../contract";
import { isRecord } from "./boundary";
import { readRow, readRows } from "./sql-store";
import { sendFromThread, sendUserWords } from "./plugin-send";
import { isTyped, userWordsPart } from "./message-lanes";
import {
  decisionCounts, decisionSubject, doneRefusal, formatDecisionAnswers, formatDecisionCard, formatReviewBatch, normalizeTaskKey, raiseCounts, REVIEW_BATCH_CONTEXT, REVIEW_BATCH_CRON, REVIEW_BATCH_INTERVAL_MS, REVIEW_BOT_NAME, reviewBatchDue, reviewerBot, reviewItem, stuckRefusal, taskKeysIn,
  type Decision, type DecisionAnswer, type Raise, type RaiseKind, type TaskPullRequest,
} from "./raises";

const line = (max: number) => z.string().trim().max(max).regex(/^[^\r\n]*$/, "Keep it to one line");
export const raiseToolSchema = z.object({
  action: z.enum(["done", "stuck", "decide", "resolve"]).describe("done: the task is finished end to end. stuck: it cannot be finished without Dhiyaan. decide: a product call or one-way door only Dhiyaan can make, shown as a red decision card on your row. resolve: Dhiyaan answered one of several open decisions; clears that card."),
  decisionId: z.string().trim().max(64).nullish().describe("resolve: the id decide returned. Or pass the card's taskKey or lane."),
  taskKey: z.string().trim().min(1).max(20).nullish().describe("The BB Task key, such as GRAIL-712. Required for done and stuck; decide takes taskKey or lane."),
  summary: line(300).nullish().describe("done: one line on what was delivered. Otherwise omit."),
  proof: z.string().trim().max(500).nullish().describe("done: the PR link, recording or screenshot path that shows it works. Otherwise omit."),
  leftOut: z.string().trim().max(2000).nullish().describe("done: in-scope work that was not done, or a limitation Dhiyaan would not expect. Must be empty for done; if it is not, finish the work or ask him instead."),
  outOfScope: z.string().trim().max(1000).nullish().describe("done, optional: things that were never in the task's scope. Does not block done."),
  tried: z.string().trim().max(2000).nullish().describe("stuck: what was tried, including asking the Chief of Staff."),
  needed: z.string().trim().max(1000).nullish().describe("stuck: what is needed from Dhiyaan."),
  question: line(300).nullish().describe("decide: the decision in one plain-English line, as Dhiyaan would ask it."),
  options: z.array(line(160).min(1)).min(2).max(4).nullish().describe("decide: 2 to 4 concise plain-English choices."),
  recommendation: line(300).nullish().describe("decide: which option you recommend and why, in one line."),
  context: z.string().trim().max(1000).nullish().describe("decide, optional: what he needs to know to choose, in plain English."),
  lane: line(60).nullish().describe("decide, when no task fits: the area it is about, such as design or billing."),
}).strict();

export const reviewToolSchema = z.object({
  action: z.enum(["list", "review"]).describe("list: the unreviewed finished tasks, oldest first. review: record Dhiyaan's decision on one item."),
  itemId: z.string().trim().max(64).nullish().describe("review: the item id from list."),
  outcome: z.enum(["accepted", "sent_back"]).nullish().describe("review: accepted, or sent_back with a note."),
  note: z.string().trim().max(2000).nullish().describe("review, required for sent_back: what Dhiyaan wants changed. It goes to the bot that marked the task done."),
}).strict();

export const REVIEW_GUIDANCE = [
  "You review finished tasks with Dhiyaan. Every task another bot marks done waits in your review queue; the plugin tells you about new items in one batch message now and then.",
  "Do not act on a batch message beyond noting it, and do not reply to acknowledge it. When Dhiyaan comes to review, call bot_review_queue({\"action\":\"list\"}) and go through the items one at a time: show the task, the bot, its summary and its proof (open the PR, recording or screenshot), then ask what he decides.",
  "Mark each one as he decides with bot_review_queue({\"action\":\"review\",\"itemId\":\"…\",\"outcome\":\"accepted\"}), or outcome sent_back with his note, which goes to the bot that did the work. Only record a decision he made.",
].join("\n\n");

const raiseRowSchema = z.object({
  id: z.string(),
  botId: z.string(),
  taskKey: z.string(),
  kind: z.enum(["done", "stuck", "escalation"]),
  threadId: z.string(),
  summary: z.string(),
  proof: z.string().nullable(),
  needed: z.string().nullable(),
  outOfScope: z.string().nullable(),
  raisedAt: z.number(),
  seenAt: z.number().nullable(),
  clearedAt: z.number().nullable(),
  notifiedAt: z.number().nullable(),
  reviewedAt: z.number().nullable(),
  reviewOutcome: z.enum(["accepted", "sent_back"]).nullable(),
  reviewNote: z.string().nullable(),
});
const decisionRowSchema = z.object({
  id: z.string(),
  botId: z.string(),
  taskKey: z.string().nullable(),
  lane: z.string().nullable(),
  threadId: z.string(),
  question: z.string(),
  options: z.string(),
  recommendation: z.string().nullable(),
  context: z.string().nullable(),
  raisedAt: z.number(),
  seenAt: z.number().nullable(),
  clearedAt: z.number().nullable(),
  answeredAt: z.number().nullable(),
});
const openDecisionSummarySchema = z.object({
  id: z.string(),
  botId: z.string(),
  raisedAt: z.number(),
  seenAt: z.number().nullable(),
  clearedAt: z.number().nullable(),
});
const lastNotifiedRowSchema = z.object({ at: z.number().nullable() });

const DECISION_COLUMNS = `id, bot_id AS botId, task_key AS taskKey, lane, thread_id AS threadId, question, options, recommendation, context, raised_at AS raisedAt, seen_at AS seenAt, cleared_at AS clearedAt, answered_at AS answeredAt`;
const readDecision = (row: z.infer<typeof decisionRowSchema>): Decision => {
  let options: unknown = [];
  try { options = JSON.parse(row.options); } catch { /* a torn row reads as no options */ }
  return { ...row, options: Array.isArray(options) ? options.filter((option): option is string => typeof option === "string") : [] };
};

const RAISE_COLUMNS = `id, bot_id AS botId, task_key AS taskKey, kind, thread_id AS threadId, summary, proof, needed, out_of_scope AS outOfScope, raised_at AS raisedAt,
  seen_at AS seenAt, cleared_at AS clearedAt, notified_at AS notifiedAt, reviewed_at AS reviewedAt, review_outcome AS reviewOutcome, review_note AS reviewNote`;

export interface RaiseDeps {
  bots: () => BotMetadata[];
  /** The bot a thread belongs to, never persisting a binding; subagents have none. */
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  /**
   * Whether a thread is one of the bot's conversation segments. An agent that the owned-project
   * default bound to the bot is the bot's thread, but it is not the bot's conversation.
   */
  isConversation: (botId: string, threadId: string) => Promise<boolean>;
  taskPullRequests: (taskKey: string) => Promise<TaskPullRequest[]>;
  agentsRunning: () => Promise<boolean>;
  workStartedAt: (taskKey: string) => Promise<number | null>;
  publish: () => void;
  /** The hidden stand-in sender (lib/plugin-send.ts), when no thread of a listed item still exists. */
  standInSender: (near: { projectId: string; environmentId: string | null }) => Promise<string>;
}

/**
 * The one send of a review batch to the Chief's conversation, queued while the Chief is mid-turn. It
 * comes from the oldest listed item's thread that still exists (live first), so BB draws "Message
 * from <that thread>" and never Dhiyaan's bubble; else from the stand-in sender.
 */
export async function sendReviewBatch(bb: BbPluginApi, threadId: string, items: readonly Pick<Raise, "threadId">[], text: string, standInSender: RaiseDeps["standInSender"]) {
  const candidates = await Promise.all([...new Set(items.map((item) => item.threadId))].filter((id) => id !== threadId)
    .map((id) => bb.sdk.threads.get({ threadId: id }).catch(() => null)));
  const existing = candidates.filter((thread) => thread !== null && !thread.deletedAt);
  let senderThreadId = (existing.find((thread) => !thread!.archivedAt) ?? existing[0])?.id ?? null;
  if (!senderThreadId) {
    const chief = await bb.sdk.threads.get({ threadId });
    senderThreadId = await standInSender({ projectId: chief.projectId, environmentId: chief.environmentId });
  }
  await sendFromThread(bb, { threadId, mode: "queue-if-active", senderThreadId, input: [
    { type: "text", text, mentions: [] },
    { type: "text", text: REVIEW_BATCH_CONTEXT, mentions: [], visibility: "agent-only" },
  ] });
}

// A batch from the Questions panel (DECISION_ANSWERS_MARKER) resolves exactly the cards he answered in
// bot_decisions_answer, so it is not a generic reply that would clear or mark the cards he left open.
const AGENT_ONLY_PLUGIN_MARKERS = /^\[(?:worker board|bot message|bot digest|bb-bot-start:|decision answers\])/;

type MessageAuthor = { initiator: string; senderThreadId: string | null; originPluginId: string | null; content?: readonly unknown[] };

/**
 * A message that is Dhiyaan's own (lib/message-lanes.ts isTyped: typed by him, no sender thread, no other
 * plugin's origin), carrying nothing this plugin adds to its own sends. Another plugin's notice sent as
 * initiator "user" is not his.
 */
export function isHumanReply(author: MessageAuthor, pluginId: string): boolean {
  if (author.initiator !== "user" || author.senderThreadId !== null || author.originPluginId === "mixed") return false;
  if (!isTyped(author, pluginId)) return false;
  return !(author.content ?? []).some((block) => isRecord(block) && block.type === "text" && typeof block.text === "string"
    && (block.text === REVIEW_BATCH_CONTEXT || (block.visibility === "agent-only" && AGENT_ONLY_PLUGIN_MARKERS.test(block.text))));
}

/** The dispatch hook's view of who sent a message, in the shape the queue events use. */
export function dispatchAuthor(ctx: Pick<MessageDispatchHookContext, "initiator" | "senderThreadId" | "originPluginId" | "input">): MessageAuthor {
  return { initiator: ctx.initiator, senderThreadId: ctx.senderThreadId, originPluginId: ctx.originPluginId, content: ctx.input.blocks };
}

export function createRaises(bb: BbPluginApi, deps: RaiseDeps) {
  const db = bb.storage.database();
  // bot_raises is created by the bot store's append-only migrations.
  const selectAllRaises = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises`);
  const selectRaisesForBot = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE bot_id = ?`);
  const selectUnseenActiveRaises = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE seen_at IS NULL AND ((kind = 'done' AND reviewed_at IS NULL) OR (kind = 'stuck' AND cleared_at IS NULL))`);
  const selectForTask = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE task_key = ?`);
  const selectHasOpenDone = db.prepare("SELECT 1 FROM bot_raises WHERE kind = 'done' AND seen_at IS NULL AND reviewed_at IS NULL LIMIT 1");
  const selectHasOpenStuck = db.prepare("SELECT 1 FROM bot_raises WHERE kind = 'stuck' AND cleared_at IS NULL LIMIT 1");
  const selectHasOpenDecision = db.prepare("SELECT 1 FROM bot_decisions WHERE cleared_at IS NULL AND seen_at IS NULL LIMIT 1");
  const selectAllDecisions = db.prepare(`SELECT ${DECISION_COLUMNS} FROM bot_decisions`);
  const selectOpenDecisionsAll = db.prepare("SELECT id, bot_id AS botId, raised_at AS raisedAt, seen_at AS seenAt, cleared_at AS clearedAt FROM bot_decisions WHERE cleared_at IS NULL AND seen_at IS NULL");
  const selectOpenDecisionsForBot = db.prepare(`SELECT ${DECISION_COLUMNS} FROM bot_decisions WHERE bot_id = ? AND cleared_at IS NULL AND seen_at IS NULL`);
  const selectPendingReview = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE kind = 'done' AND reviewed_at IS NULL ORDER BY raised_at, rowid`);
  const selectUnnotifiedReview = db.prepare(`SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE kind = 'done' AND reviewed_at IS NULL AND notified_at IS NULL ORDER BY raised_at, rowid`);
  const selectLastNotified = db.prepare("SELECT MAX(notified_at) AS at FROM bot_raises WHERE kind = 'done'");
  const all = (): Raise[] => readRows(selectAllRaises, raiseRowSchema);
  const forBot = (botId: string): Raise[] => readRows(selectRaisesForBot, raiseRowSchema, botId);
  const forTask = (taskKey: string): Raise[] => readRows(selectForTask, raiseRowSchema, taskKey);
  const insert = db.prepare(`INSERT INTO bot_raises(id, bot_id, task_key, kind, thread_id, summary, proof, needed, out_of_scope, raised_at)
    VALUES (@id, @botId, @taskKey, @kind, @threadId, @summary, @proof, @needed, @outOfScope, @raisedAt)`);
  const botName = (botId: string) => deps.bots().find((bot) => bot.id === botId)?.name ?? "a deleted bot";
  const reviewer = () => reviewerBot(deps.bots());

  function add(fields: Pick<Raise, "botId" | "taskKey" | "kind" | "threadId" | "summary"> & Partial<Pick<Raise, "proof" | "needed" | "outOfScope">>, now: number): Raise {
    const raise = { id: `raise_${randomUUID().replaceAll("-", "")}`, proof: null, needed: null, outOfScope: null, ...fields, raisedAt: now };
    insert.run(raise);
    return { ...raise, seenAt: null, clearedAt: null, notifiedAt: null, reviewedAt: null, reviewOutcome: null, reviewNote: null };
  }

  // bot_decisions is created by the bot store's append-only migrations (#35).
  // Answers BB accepted whose clear did not reach the database yet: never open again, so never sent twice.
  const delivered = new Map<string, number>();
  const clearAnswered = (ids: readonly string[], now: number) => {
    const clear = db.prepare("UPDATE bot_decisions SET cleared_at = ?, answered_at = COALESCE(answered_at, ?) WHERE id = ? AND cleared_at IS NULL");
    db.transaction(() => { for (const id of ids) clear.run(now, now, id); })();
    for (const id of ids) delivered.delete(id);
  };
  const flushDelivered = () => {
    if (delivered.size) {
      try { for (const [id, at] of delivered) clearAnswered([id], at); } catch { /* Still pending; hidden below. */ }
    }
  };
  const decisions = () => {
    flushDelivered();
    return readRows(selectAllDecisions, decisionRowSchema).map(readDecision)
      .filter((row) => !delivered.has(row.id));
  };
  const openDecisions = (botId: string) => {
    flushDelivered();
    return readRows(selectOpenDecisionsForBot, decisionRowSchema, botId).map(readDecision)
      .filter((row) => !delivered.has(row.id));
  };

  /** A product call for Dhiyaan: one open card per bot and task (or lane), like stuck. */
  function decide(botId: string, threadId: string, input: z.infer<typeof raiseToolSchema>, now: number) {
    const question = input.question?.trim();
    const options = (input.options ?? []).map((option) => option.trim()).filter(Boolean);
    if (!question || options.length < 2 || options.length > 4) throw new Error("decide needs a one-line question and 2 to 4 plain-English options.");
    if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) throw new Error("decide options must differ from each other.");
    const taskKey = input.taskKey ? normalizeTaskKey(input.taskKey) : null;
    if (input.taskKey && !taskKey) throw new Error("taskKey must be a BB Task key such as GRAIL-712.");
    const lane = input.lane?.trim() || null;
    if (!taskKey && !lane) throw new Error("decide needs the taskKey it is about, or a lane when no task fits.");
    const subject = decisionSubject({ taskKey, lane });
    const result = db.transaction(() => {
      const existing = openDecisions(botId).find((row) => decisionSubject(row) === subject);
      if (existing) return { existing, created: null };
      const decision: Decision = {
        id: `decide_${randomUUID().replaceAll("-", "")}`, botId, taskKey, lane, threadId, question, options,
        recommendation: input.recommendation?.trim() || null, context: input.context?.trim() || null, raisedAt: now, seenAt: null, clearedAt: null, answeredAt: null,
      };
      db.prepare(`INSERT INTO bot_decisions(id, bot_id, task_key, lane, thread_id, question, options, recommendation, context, raised_at)
        VALUES (@id, @botId, @taskKey, @lane, @threadId, @question, @options, @recommendation, @context, @raisedAt)`).run({ id: decision.id, botId, taskKey, lane, threadId, question, options: JSON.stringify(options), recommendation: decision.recommendation, context: decision.context, raisedAt: now });
      return { existing: null, created: decision };
    }).immediate();
    if (result.existing) {
      return { marked: "decide", ...(taskKey ? { taskKey } : { lane }), id: result.existing.id, card: formatDecisionCard(result.existing), note: "Already waiting on Dhiyaan's decision and still red on your row. Do not raise it again; his reply in your conversation clears it." };
    }
    deps.publish();
    return { marked: "decide", ...(taskKey ? { taskKey } : { lane }), id: result.created!.id, card: formatDecisionCard(result.created!), note: "Counted as a red decision on your row. End your turn with this card, verbatim, then wait: his reply in your conversation clears it when it is your only open decision. With several open, call bot_raise resolve with this id once he has answered it. Do not also message the Chief about it." };
  }

  async function raise(threadId: string, input: z.infer<typeof raiseToolSchema>, now = Date.now()) {
    const botId = await deps.resolveOwner(threadId);
    if (!botId || !await deps.isConversation(botId, threadId)) throw new Error("Only a bot's own conversation can mark tasks done or stuck; an agent reports to its bot instead.");
    if (input.action === "decide") return decide(botId, threadId, input, now);
    if (input.action === "resolve") return resolve(botId, input, now);
    const taskKey = normalizeTaskKey(input.taskKey ?? "");
    if (!taskKey) throw new Error("taskKey must be a BB Task key such as GRAIL-712.");
    if (input.action === "done") {
      const summary = input.summary?.trim(); const proof = input.proof?.trim();
      if (!summary || !proof) throw new Error("done needs a one-line summary and proof (a PR link, recording or screenshot path).");
      if (input.leftOut === undefined || input.leftOut === null) throw new Error("done needs leftOut: the in-scope work that was not done. Pass an empty string only when nothing in scope is left.");
      const refusal = doneRefusal({ leftOut: input.leftOut, pullRequests: input.leftOut.trim() ? [] : await deps.taskPullRequests(taskKey).catch((): TaskPullRequest[] => [{ number: null, state: "unknown" }]), existing: forTask(taskKey), botName });
      if (refusal) throw new Error(refusal);
      // One green per task: the check and the write share a transaction.
      const created = db.transaction(() => {
        const again = doneRefusal({ leftOut: "", pullRequests: [], existing: forTask(taskKey), botName });
        if (again) throw new Error(again);
        // Finishing the task settles any red on it.
        db.prepare("UPDATE bot_raises SET cleared_at = ? WHERE task_key = ? AND kind = 'stuck' AND cleared_at IS NULL").run(now, taskKey);
        return add({ botId, taskKey, kind: "done", threadId, summary, proof, outOfScope: input.outOfScope?.trim() || null }, now);
      })();
      deps.publish();
      return { marked: "done", taskKey, id: created.id, note: "Counted green on your row and queued for review with the Chief of Staff." };
    }
    const tried = input.tried?.trim(); const needed = input.needed?.trim();
    if (!tried || !needed) throw new Error("stuck needs what was tried and what is needed from Dhiyaan.");
    const chief = reviewer();
    const isReviewer = chief?.id === botId;
    const refusal = stuckRefusal({
      isReviewer, reviewerId: chief?.id ?? null, reviewerName: chief?.name ?? null, taskKey,
      escalations: forTask(taskKey).filter((row) => row.kind === "escalation" && row.botId === botId).map((row) => row.raisedAt),
      workStartedAt: isReviewer ? 0 : await deps.workStartedAt(taskKey) ?? 0,
    });
    if (refusal) throw new Error(refusal);
    const existing = forTask(taskKey).find((row) => row.kind === "stuck" && row.botId === botId && row.clearedAt === null && row.seenAt === null);
    if (existing) return { marked: "stuck", taskKey, id: existing.id, note: "Already marked stuck and still red on your row." };
    const created = add({ botId, taskKey, kind: "stuck", threadId, summary: tried, needed }, now);
    deps.publish();
    return { marked: "stuck", taskKey, id: created.id, note: "Counted red on your row. Wait for Dhiyaan; his reply in your conversation clears it." };
  }

  /** `bb bots message` from one bot to the Chief: each task key it names counts as escalated. */
  function recordMessage(fromBotId: string | null, toBotId: string, threadId: string | null, text: string, now = Date.now()) {
    const chief = reviewer();
    if (!fromBotId || !threadId || !chief || toBotId !== chief.id || fromBotId === chief.id) return;
    const keys = taskKeysIn(text);
    if (!keys.length) return;
    db.transaction(() => { for (const taskKey of keys) add({ botId: fromBotId, taskKey, kind: "escalation", threadId, summary: text.slice(0, 300) }, now); })();
  }

  function markGreensSeen(botId: string, openedAt: number, now = Date.now()) {
    const changed = db.prepare("UPDATE bot_raises SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND kind = 'done' AND reviewed_at IS NULL AND raised_at <= ?").run(now, botId, openedAt).changes;
    if (changed) deps.publish();
    return { cleared: changed };
  }

  function markSeen(botId: string, now = Date.now()) {
    const changed = db.prepare("UPDATE bot_raises SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND ((kind = 'done' AND reviewed_at IS NULL) OR (kind = 'stuck' AND cleared_at IS NULL))").run(now, botId).changes
      + db.prepare("UPDATE bot_decisions SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND cleared_at IS NULL").run(now, botId).changes;
    if (changed) deps.publish();
    return { cleared: changed };
  }

  /** Opening or focusing a bot's conversation marks only its greens seen. Never throws into navigation. */
  async function conversationOpened(threadId: string, openedAt?: number, now = Date.now()) {
    try {
      if (!selectHasOpenDone.get()) return { cleared: 0 };
      const botId = await deps.resolveOwner(threadId);
      if (!botId || !await deps.isConversation(botId, threadId)) return { cleared: 0 };
      return markGreensSeen(botId, Math.min(openedAt ?? now, now), now);
    } catch (error) {
      bb.log.warn(`Raises: could not clear green on open: ${error instanceof Error ? error.message : String(error)}`);
      return { cleared: 0 };
    }
  }

  /**
   * His message went to a bot's conversation: its stuck reds clear. One open decision clears too; with several
   * open, each is marked answered and stays red until the bot resolves the ones he answered (bot_raise resolve),
   * so a reply about one card never clears another. Never throws into his send.
   */
  async function userMessage(threadId: string, now = Date.now(), known?: { botId: string; isConversation: boolean } | null) {
    try {
      const open = selectHasOpenStuck.get() ?? selectHasOpenDecision.get();
      if (!open) return;
      const botId = known !== undefined ? (known?.isConversation ? known.botId : null) : await conversationBot(threadId);
      if (!botId) return;
      const cards = openDecisions(botId).filter((row) => row.raisedAt <= now);
      const changed = db.transaction(() => db.prepare("UPDATE bot_raises SET cleared_at = ? WHERE bot_id = ? AND kind = 'stuck' AND cleared_at IS NULL AND raised_at <= ?").run(now, botId, now).changes
        + (cards.length === 1
          ? db.prepare("UPDATE bot_decisions SET cleared_at = ?, answered_at = ? WHERE id = ? AND cleared_at IS NULL").run(now, now, cards[0]!.id).changes
          : (cards.forEach((card) => db.prepare("UPDATE bot_decisions SET answered_at = ? WHERE id = ? AND cleared_at IS NULL").run(now, card.id)), 0)))();
      if (changed) deps.publish();
    } catch (error) {
      bb.log.warn(`Raises: could not clear red on reply: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * His message sent straight into the thread. A message that queues first is handled when it actually goes
   * (message.dispatched, which also covers BB's Send now), never when it is only admitted.
   */
  async function onDispatch(ctx: MessageDispatchHookContext, now = Date.now(), known?: { botId: string; isConversation: boolean } | null) {
    if (ctx.queuedMessages.length || !isHumanReply(dispatchAuthor(ctx), bb.pluginId)) return;
    await userMessage(ctx.thread.id, now, known);
  }
  bb.events.on("message.dispatched", async ({ entry }) => {
    if (isHumanReply(entry, bb.pluginId)) await userMessage(entry.threadId);
  });

  /** The bot records that Dhiyaan answered one open card: it clears. Only a card he has replied to since it was raised. */
  function resolve(botId: string, input: z.infer<typeof raiseToolSchema>, now: number) {
    const cards = openDecisions(botId);
    const taskKey = input.taskKey ? normalizeTaskKey(input.taskKey) : null;
    const card = input.decisionId ? cards.find((row) => row.id === input.decisionId)
      : cards.find((row) => decisionSubject(row) === decisionSubject({ taskKey, lane: input.lane?.trim() || null }));
    if (!card) throw new Error("No open decision of yours matches. Pass the decisionId from decide, or its taskKey or lane.");
    if (card.answeredAt === null) throw new Error("Dhiyaan has not replied since this decision was raised. Wait for his answer; resolve only the card he answered.");
    db.prepare("UPDATE bot_decisions SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL").run(now, card.id);
    deps.publish();
    return { marked: "resolved", id: card.id, remaining: openDecisions(botId).length };
  }

  /** The bot conversation a thread is, or null for any other thread. */
  async function conversationBot(threadId: string) {
    const botId = await deps.resolveOwner(threadId);
    return botId && await deps.isConversation(botId, threadId) ? botId : null;
  }

  /** The Questions panel: the open decisions of the bot whose conversation this is, oldest first. */
  async function openForThread(threadId: string) {
    // Most threads open with no decision waiting anywhere: answer without resolving the owner.
    if (!selectHasOpenDecision.get()) return { botId: null, decisions: [] };
    const botId = await conversationBot(threadId);
    if (!botId) return { botId: null, decisions: [] };
    return { botId, decisions: openDecisions(botId).sort((a, b) => a.raisedAt - b.raisedAt) };
  }

  // Decisions whose answers are on their way to BB, so a second pane cannot send the same answer twice.
  const answering = new Set<string>();

  /**
   * His answers from the Questions panel, sent into the bot's conversation as one message in his own words.
   * Only the decisions he answered clear, and only once BB has accepted the send; the rest stay open.
   */
  async function answer(threadId: string, answers: readonly DecisionAnswer[], now = Date.now()) {
    const botId = await conversationBot(threadId);
    if (!botId) throw new Error("Questions can only be answered from that bot's own conversation.");
    if (!answers.length) throw new Error("Answer at least one question.");
    if (new Set(answers.map((entry) => entry.decisionId)).size !== answers.length) throw new Error("Answer each question once.");
    const open = openDecisions(botId).sort((a, b) => a.raisedAt - b.raisedAt);
    const answered = answers.map((entry) => {
      const decision = open.find((row) => row.id === entry.decisionId);
      if (!decision) throw new Error("A question was answered or cleared meanwhile. Check the panel and send again.");
      const option = entry.selectedOption?.trim() || null;
      if (option && !decision.options.includes(option)) throw new Error(`"${option}" is not one of the options for "${decision.question}".`);
      if (!option && !entry.customText?.trim()) throw new Error(`Pick an option or write an answer for "${decision.question}".`);
      return { decision, answer: { decisionId: decision.id, selectedOption: option, customText: entry.customText?.trim() || null } };
    });
    if (answered.some(({ decision }) => answering.has(decision.id))) throw new Error("These answers are already being sent.");
    const ids = answered.map(({ decision }) => decision.id);
    for (const id of ids) answering.add(id);
    try {
      const { visible, agentOnly } = formatDecisionAnswers(answered, open.filter((row) => !ids.includes(row.id)));
      const target = await deps.botConversation(botId).catch(() => null) ?? threadId;
      await sendUserWords(bb, { threadId: target, mode: "queue-if-active", input: [
        { type: "text", text: visible, mentions: [] },
        userWordsPart(),
        { type: "text", text: agentOnly, mentions: [], visibility: "agent-only" },
      ] });
      // BB has the message: from here on this is a success, whatever the database says.
      try { clearAnswered(ids, now); } catch (error) {
        for (const id of ids) delivered.set(id, now);
        bb.log.warn(`Raises: answers were sent but their decisions could not be cleared yet: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      for (const id of ids) answering.delete(id);
    }
    deps.publish();
    return { sent: ids.length, remaining: openDecisions(botId).length };
  }

  const pendingReview = (): Raise[] => readRows(selectPendingReview, raiseRowSchema);

  async function review(threadId: string, input: z.infer<typeof reviewToolSchema>, now = Date.now()) {
    const botId = await deps.resolveOwner(threadId);
    const chief = reviewer();
    if (!botId || !chief || botId !== chief.id || !await deps.isConversation(botId, threadId)) throw new Error(`Only the ${REVIEW_BOT_NAME}'s own conversation reviews finished tasks.`);
    if (input.action === "list") {
      const items = pendingReview();
      return { total: items.length, items: items.slice(0, 50).map((item) => reviewItem(item, botName)) };
    }
    if (!input.itemId || !input.outcome) throw new Error("review needs itemId and outcome (accepted or sent_back).");
    const note = input.note?.trim() || null;
    if (input.outcome === "sent_back" && !note) throw new Error("sent_back needs Dhiyaan's note on what to change.");
    const item = pendingReview().find((row) => row.id === input.itemId);
    if (!item) throw new Error("No unreviewed item has that id. List the queue again.");
    const changed = db.prepare("UPDATE bot_raises SET reviewed_at = ?, review_outcome = ?, review_note = ? WHERE id = ? AND reviewed_at IS NULL").run(now, input.outcome, note, item.id).changes;
    if (!changed) throw new Error("That item was reviewed meanwhile. List the queue again.");
    let delivered: string | null = null;
    if (input.outcome === "sent_back" && item.botId !== chief.id) {
      // The claim above keeps a second review from sending the note twice; a failed send releases it,
      // so the item stays in the queue and the note can be sent again.
      try {
        const target = await deps.botConversation(item.botId).catch(() => null) ?? item.threadId;
        const message = `Dhiyaan sent ${item.taskKey} back in review: ${note}\n\nFinish it and mark it done again with bot_raise when it is finished end to end.`;
        await sendToBot(bb, { threadId: target, senderThreadId: threadId, sender: chief, text: message });
        delivered = target;
      } catch (error) {
        db.prepare("UPDATE bot_raises SET reviewed_at = NULL, review_outcome = NULL, review_note = NULL WHERE id = ? AND reviewed_at = ?").run(item.id, now);
        throw new Error(`The note did not reach ${botName(item.botId)}, so ${item.taskKey} is still in the queue. Try the review again. (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    deps.publish();
    return { reviewed: item.id, taskKey: item.taskKey, outcome: input.outcome, ...(delivered ? { sentTo: delivered } : {}), remaining: pendingReview().length };
  }

  let batching: Promise<{ sent: number }> | null = null;
  let lastNoChiefWarning: string | null = null;
  /** The batch rule, run every 10 minutes. Items are stamped only after the send succeeds. */
  function batch(now = Date.now()): Promise<{ sent: number }> {
    // Clear the guard in a later microtask: a sweep with nothing to send finishes synchronously, and
    // clearing it inside the run would happen before the assignment and leave it set for good.
    batching ??= (async () => {
      const pending = readRows(selectUnnotifiedReview, raiseRowSchema);
      if (!pending.length) { lastNoChiefWarning = null; return { sent: 0 }; }
      const last = readRow(selectLastNotified, lastNotifiedRowSchema)?.at ?? null;
      // Avoid listing live board threads while inside the 2-hour cooldown or once the oldest item already waited 2 hours.
      if (last !== null && now - last < REVIEW_BATCH_INTERVAL_MS) return { sent: 0 };
      const oldest = Math.min(...pending.map((item) => item.raisedAt));
      const agentsWorking = now - oldest >= REVIEW_BATCH_INTERVAL_MS ? false : await deps.agentsRunning();
      const due = reviewBatchDue({ pending, lastSentAt: last, agentsWorking, now });
      if (!due) return { sent: 0 };
      const chief = reviewer();
      const threadId = chief ? await deps.botConversation(chief.id).catch(() => null) : null;
      if (!threadId) {
        const key = `${chief?.id ?? ""}:${pending.length}`;
        if (lastNoChiefWarning !== key) {
          lastNoChiefWarning = key;
          bb.log.warn(`Raises: ${pending.length} finished tasks wait for review, but there is no ${REVIEW_BOT_NAME} conversation to tell.`);
        }
        return { sent: 0 };
      }
      lastNoChiefWarning = null;
      await sendReviewBatch(bb, threadId, pending, formatReviewBatch(pending, botName), deps.standInSender);
      const stamp = db.prepare("UPDATE bot_raises SET notified_at = ? WHERE id = ?");
      db.transaction(() => { for (const item of pending) stamp.run(now, item.id); })();
      return { sent: pending.length };
    })().finally(() => { batching = null; });
    return batching;
  }

  bb.background.schedule("review-batch", REVIEW_BATCH_CRON, async () => { await batch(); });

  return {
    raise, review, recordMessage, markSeen, conversationOpened, onDispatch, batch, all, forBot, openForThread, answer,
    /** Per-bot sidebar counts (reads only unseen/open rows). */
    counts: () => {
      flushDelivered();
      const merged = new Map([...raiseCounts(readRows(selectUnseenActiveRaises, raiseRowSchema))].map(([botId, counts]) => [botId, { ...counts }]));
      const openDecs = readRows(selectOpenDecisionsAll, openDecisionSummarySchema)
        .filter((row) => !delivered.has(row.id));
      for (const [botId, { decide, decideAt }] of decisionCounts(openDecs)) merged.set(botId, { ...merged.get(botId) ?? { done: 0, stuck: 0, doneAt: 0, stuckAt: 0 }, decide, decideAt });
      return [...merged].map(([botId, counts]) => ({ botId, ...counts }));
    },
    decisions,
    reviewerId: () => reviewer()?.id ?? null,
  };
}

/** A message from the Chief's conversation to another bot's, drawn by BB as sent by that conversation. */
async function sendToBot(bb: BbPluginApi, { threadId, senderThreadId, sender, text }: { threadId: string; senderThreadId: string; sender: BotMetadata; text: string }) {
  await sendFromThread(bb, { threadId, mode: "queue-if-active", senderThreadId, input: [
    { type: "text", text: `**From ${sender.name}**\n\n${text}`, mentions: [] },
    { type: "text", mentions: [], visibility: "agent-only", text: `This is ${sender.name} relaying Dhiyaan's review decision, not Dhiyaan typing. Reply only if you need something: bb bots message ${sender.id} '<reply>' --thread ${senderThreadId}` },
  ] });
}

export type { RaiseKind };
