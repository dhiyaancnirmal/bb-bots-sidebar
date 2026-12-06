import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotMetadata, OpenDecision, RaiseCount } from "../contract";
import { errorText, safeJson, sql } from "./kernel";
import { isHumanDispatch, isHumanReply, userWordsPart } from "./message-lanes";
import { pluginInput, senderFor, sendFromThread, sendUserWords, type StandInSender } from "./plugin-send";
import {
  decisionHeading, formatDecisionCard, normalizeTaskKey, printable, raiseRow, REVIEW_BATCH_CONTEXT, REVIEW_BOT_NAME, REVIEW_SETTING, reviewerBot, taskKeysIn, type Raise,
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
type RaiseInput = z.infer<typeof raiseToolSchema>;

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

const REVIEW_BATCH_CRON = "*/10 * * * *";
/** The oldest unreviewed item waits at most this long, and batches are never closer together. */
const REVIEW_BATCH_INTERVAL_MS = 2 * 60 * 60 * 1000;
/** First line of the agent-only part on a batch of answers from the Questions panel. */
const DECISION_ANSWERS_MARKER = "[decision answers]";

const RAISE_COLUMNS = `id, bot_id AS botId, task_key AS taskKey, kind, thread_id AS threadId, summary, proof, needed, out_of_scope AS outOfScope, raised_at AS raisedAt,
  seen_at AS seenAt, cleared_at AS clearedAt, notified_at AS notifiedAt, reviewed_at AS reviewedAt, review_outcome AS reviewOutcome, review_note AS reviewNote`;
/**
 * A product decision a bot hands Dhiyaan (`bot_raise` action "decide", bot_decisions #35): a plain-English question,
 * 2–4 options and the bot's recommendation, about a task or else a lane. Open until his reply in its conversation
 * (or Mark seen) clears it; answeredAt marks a reply while several were open, so the bot resolves the one he answered.
 */
const decisionRow = z.object({
  id: z.string(), botId: z.string(), taskKey: z.string().nullable(), lane: z.string().nullable(), threadId: z.string(), question: z.string(),
  // A torn row reads as no options.
  options: z.string().transform((text) => { const value = safeJson(text); return Array.isArray(value) ? value.flatMap((option: unknown) => typeof option === "string" ? [option] : []) : []; }),
  recommendation: z.string().nullable(), context: z.string().nullable(), raisedAt: z.number(), seenAt: z.number().nullable(), clearedAt: z.number().nullable(), answeredAt: z.number().nullable(),
});
type Decision = z.infer<typeof decisionRow>;
const DECISION_COLUMNS = "id, bot_id AS botId, task_key AS taskKey, lane, thread_id AS threadId, question, options, recommendation, context, raised_at AS raisedAt, seen_at AS seenAt, cleared_at AS clearedAt, answered_at AS answeredAt";

/** Trimmed text, or null when there is none. */
const clean = (value: string | null | undefined) => { const text = value?.trim() ?? ""; return text === "" ? null : text; };
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
/** The subject a decision is deduplicated on: its task, else its lane (case-insensitive). */
const subjectOf = (decision: { taskKey: string | null; lane: string | null }) => decision.taskKey === null ? `lane:${(decision.lane ?? "").trim().toLowerCase()}` : `task:${decision.taskKey}`;
const filled = (text: string | null) => text !== null && text !== "";

/** A task's pull request as the worker board reads it now. `unknown` is never "no PR". */
type TaskPullRequest = { number: number | null; state: "draft" | "open" | "merged" | "closed" | "unknown" };

export function createRaises(bb: BbPluginApi, deps: {
  bots: () => BotMetadata[];
  /** The bot a thread belongs to, never persisting a binding; subagents have none. */
  resolveOwner: (threadId: string) => Promise<string | null>;
  /** A bot's conversation: its newest segment. */
  botConversation: (botId: string) => Promise<string | null>;
  /** Whether a thread is one of the bot's conversation segments (an agent bound to the bot is not). */
  isConversation: (botId: string, threadId: string) => Promise<boolean>;
  taskPullRequests: (taskKey: string) => Promise<TaskPullRequest[]>;
  agentsRunning: () => Promise<boolean>;
  workStartedAt: (taskKey: string) => Promise<number | null>;
  publish: () => void;
  standInSender: StandInSender;
}) {
  // bot_raises and bot_decisions are created by the bot store's append-only migrations.
  const db = sql(bb.storage.database());
  const exists = (query: string) => db.one(z.unknown(), query) !== null;
  const all = () => db.all(raiseRow, `SELECT ${RAISE_COLUMNS} FROM bot_raises`);
  const forTask = (taskKey: string) => db.all(raiseRow, `SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE task_key = ?`, taskKey);
  const pendingReview = () => db.all(raiseRow, `SELECT ${RAISE_COLUMNS} FROM bot_raises WHERE kind = 'done' AND reviewed_at IS NULL ORDER BY raised_at, rowid`);
  const add = (raise: Pick<Raise, "botId" | "taskKey" | "kind" | "threadId" | "summary" | "proof" | "needed" | "outOfScope">, now: number) => {
    const id = newId("raise");
    db.run("INSERT INTO bot_raises(id, bot_id, task_key, kind, thread_id, summary, proof, needed, out_of_scope, raised_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, raise.botId, raise.taskKey, raise.kind, raise.threadId, raise.summary, raise.proof, raise.needed, raise.outOfScope, now);
    return id;
  };
  const botName = (botId: string) => deps.bots().find((bot) => bot.id === botId)?.name ?? "a deleted bot";
  const reviewer = () => reviewerBot(deps.bots());
  /** The bot conversation a thread is, or null for any other thread. */
  async function conversationBot(threadId: string) {
    const botId = await deps.resolveOwner(threadId);
    return botId !== null && await deps.isConversation(botId, threadId) ? botId : null;
  }

  // Answers BB accepted whose clear did not reach the database yet: never open again, so never sent twice.
  const delivered = new Map<string, number>();
  const clearAnswered = (ids: readonly string[], now: number) => {
    db.transaction(() => { for (const id of ids) db.run("UPDATE bot_decisions SET cleared_at = ?, answered_at = COALESCE(answered_at, ?) WHERE id = ? AND cleared_at IS NULL", now, now, id); });
    for (const id of ids) delivered.delete(id);
  };
  const decisions = () => {
    try { for (const [id, at] of delivered) clearAnswered([id], at); } catch { /* Still pending; hidden below. */ }
    return db.all(decisionRow, `SELECT ${DECISION_COLUMNS} FROM bot_decisions`).filter((row) => !delivered.has(row.id));
  };
  const openDecisions = (botId: string) => decisions().filter((row) => row.botId === botId && row.clearedAt === null && row.seenAt === null);
  const oldestFirst = (rows: Decision[]) => rows.sort((a, b) => a.raisedAt - b.raisedAt);

  /** A product call for Dhiyaan: one open card per bot and task (or lane), like stuck. */
  function decide(botId: string, threadId: string, input: RaiseInput, now: number) {
    const question = clean(input.question);
    const options = (input.options ?? []).map((option) => option.trim()).filter((option) => option !== "");
    if (question === null || options.length < 2 || options.length > 4) throw new Error("decide needs a one-line question and 2 to 4 plain-English options.");
    if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) throw new Error("decide options must differ from each other.");
    const taskKey = normalizeTaskKey(input.taskKey ?? "");
    if (filled(input.taskKey ?? null) && taskKey === null) throw new Error("taskKey must be a BB Task key such as GRAIL-712.");
    const lane = clean(input.lane);
    if (taskKey === null && lane === null) throw new Error("decide needs the taskKey it is about, or a lane when no task fits.");
    const fresh = { id: newId("decide"), botId, taskKey, lane, threadId, question, options, recommendation: clean(input.recommendation), context: clean(input.context) };
    const existing = db.transaction(() => {
      const open = openDecisions(botId).find((row) => subjectOf(row) === subjectOf(fresh));
      if (!open) db.run("INSERT INTO bot_decisions(id, bot_id, task_key, lane, thread_id, question, options, recommendation, context, raised_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        fresh.id, botId, taskKey, lane, threadId, question, JSON.stringify(options), fresh.recommendation, fresh.context, now);
      return open;
    });
    const subject = taskKey === null ? { lane } : { taskKey };
    if (existing) {
      return { marked: "decide", ...subject, id: existing.id, card: formatDecisionCard(existing), note: "Already waiting on Dhiyaan's decision and still red on your row. Do not raise it again; his reply in your conversation clears it." };
    }
    deps.publish();
    return { marked: "decide", ...subject, id: fresh.id, card: formatDecisionCard(fresh), note: "Counted as a red decision on your row. End your turn with this card, verbatim, then wait: his reply in your conversation clears it when it is your only open decision. With several open, call bot_raise resolve with this id once he has answered it. Do not also message the Chief about it." };
  }

  /** The bot records that Dhiyaan answered one open card: it clears. Only a card he has replied to since it was raised. */
  function resolve(botId: string, input: RaiseInput, now: number) {
    const cards = openDecisions(botId);
    const card = filled(input.decisionId ?? null) ? cards.find((row) => row.id === input.decisionId)
      : cards.find((row) => subjectOf(row) === subjectOf({ taskKey: normalizeTaskKey(input.taskKey ?? ""), lane: clean(input.lane) }));
    if (!card) throw new Error("No open decision of yours matches. Pass the decisionId from decide, or its taskKey or lane.");
    if (card.answeredAt === null) throw new Error("Dhiyaan has not replied since this decision was raised. Wait for his answer; resolve only the card he answered.");
    db.run("UPDATE bot_decisions SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL", now, card.id);
    deps.publish();
    return { marked: "resolved", id: card.id, remaining: openDecisions(botId).length };
  }

  async function done(botId: string, threadId: string, taskKey: string, input: RaiseInput, now: number) {
    const summary = clean(input.summary);
    const proof = clean(input.proof);
    if (summary === null || proof === null) throw new Error("done needs a one-line summary and proof (a PR link, recording or screenshot path).");
    const leftOut = input.leftOut ?? null;
    if (leftOut === null) throw new Error("done needs leftOut: the in-scope work that was not done. Pass an empty string only when nothing in scope is left.");
    // Why done is refused, or null. Green means finished end to end.
    const refusal = (pullRequests: readonly TaskPullRequest[]) => {
      if (leftOut.trim() !== "") {
        return "Not marked done: leftOut lists in-scope work that is not finished. Green means finished end to end with no caveat. Finish that work, or ask Dhiyaan a question about it, then mark the task done with leftOut empty. Things that were never in scope go in outOfScope instead.";
      }
      const open = pullRequests.find((pr) => pr.state === "open" || pr.state === "draft");
      if (open) return `Not marked done: the worker board shows pull request #${open.number} for this task is still open. Done means merged; mark it done after it merges.`;
      const unknown = pullRequests.find((pr) => pr.state === "unknown");
      if (unknown) return `Not marked done: the worker board cannot read the state of ${unknown.number === null || unknown.number === 0 ? "this task's pull request" : `pull request #${unknown.number}`} right now. Try again once it can (\`bb bots board\` shows it).`;
      const existing = forTask(taskKey);
      const pending = existing.find((raise) => raise.kind === "done" && raise.reviewedAt === null);
      if (pending) return `Already marked done by ${botName(pending.botId)} and waiting for review. One green per task.`;
      return existing.some((raise) => raise.kind === "done" && raise.reviewOutcome === "accepted") ? "Already marked done and accepted in review. One green per task." : null;
    };
    const first = refusal(leftOut.trim() === "" ? await deps.taskPullRequests(taskKey).catch((): TaskPullRequest[] => [{ number: null, state: "unknown" }]) : []);
    if (first !== null) throw new Error(first);
    // One green per task: the check and the write share a transaction.
    const id = db.transaction(() => {
      const again = refusal([]);
      if (again !== null) throw new Error(again);
      // Finishing the task settles any red on it.
      db.run("UPDATE bot_raises SET cleared_at = ? WHERE task_key = ? AND kind = 'stuck' AND cleared_at IS NULL", now, taskKey);
      return add({ botId, taskKey, kind: "done", threadId, summary, proof, needed: null, outOfScope: clean(input.outOfScope) }, now);
    });
    deps.publish();
    return { marked: "done", taskKey, id, note: "Counted green on your row and queued for review with the Chief of Staff." };
  }

  async function stuck(botId: string, threadId: string, taskKey: string, input: RaiseInput, now: number) {
    const tried = clean(input.tried);
    const needed = clean(input.needed);
    if (tried === null || needed === null) throw new Error("stuck needs what was tried and what is needed from Dhiyaan.");
    const chief = reviewer();
    // A bot asks the Chief first; the Chief has nobody to ask.
    const escalations = forTask(taskKey).filter((row) => row.kind === "escalation" && row.botId === botId).map((row) => row.raisedAt);
    const workStartedAt = await deps.workStartedAt(taskKey) ?? 0;
    if (chief?.id !== botId) {
      if (!chief) throw new Error(`Not marked stuck: no bot is set up to review (a bot named "${REVIEW_BOT_NAME}", or one whose settings set ${REVIEW_SETTING}: true). Ask Dhiyaan a question instead.`);
      if (!escalations.some((at) => at >= workStartedAt)) throw new Error(`Not marked stuck: ask ${chief.name} about ${taskKey} first, naming the task key in the message: bb bots message ${chief.id} "${taskKey}: <what you tried and what you need>". Mark it stuck only if that does not solve it.`);
    }
    const existing = forTask(taskKey).find((row) => row.kind === "stuck" && row.botId === botId && row.clearedAt === null && row.seenAt === null);
    if (existing) return { marked: "stuck", taskKey, id: existing.id, note: "Already marked stuck and still red on your row." };
    const id = add({ botId, taskKey, kind: "stuck", threadId, summary: tried, proof: null, needed, outOfScope: null }, now);
    deps.publish();
    return { marked: "stuck", taskKey, id, note: "Counted red on your row. Wait for Dhiyaan; his reply in your conversation clears it." };
  }

  async function raise(threadId: string, input: RaiseInput, now = Date.now()) {
    const botId = await conversationBot(threadId);
    if (botId === null) throw new Error("Only a bot's own conversation can mark tasks done or stuck; an agent reports to its bot instead.");
    if (input.action === "decide") return decide(botId, threadId, input, now);
    if (input.action === "resolve") return resolve(botId, input, now);
    const taskKey = normalizeTaskKey(input.taskKey ?? "");
    if (taskKey === null) throw new Error("taskKey must be a BB Task key such as GRAIL-712.");
    return input.action === "done" ? done(botId, threadId, taskKey, input, now) : stuck(botId, threadId, taskKey, input, now);
  }

  /**
   * His message went to a bot's conversation: its stuck reds clear. One open decision clears too; with several
   * open, each is marked answered and stays red until the bot resolves the ones he answered (bot_raise resolve),
   * so a reply about one card never clears another. Never throws into his send.
   */
  async function userMessage(threadId: string, now = Date.now()) {
    try {
      if (!exists("SELECT 1 FROM bot_raises WHERE kind = 'stuck' AND cleared_at IS NULL LIMIT 1") && !exists("SELECT 1 FROM bot_decisions WHERE cleared_at IS NULL AND seen_at IS NULL LIMIT 1")) return;
      const botId = await conversationBot(threadId);
      if (botId === null) return;
      const cards = openDecisions(botId).filter((row) => row.raisedAt <= now);
      const changed = db.transaction(() => {
        const cleared = db.run("UPDATE bot_raises SET cleared_at = ? WHERE bot_id = ? AND kind = 'stuck' AND cleared_at IS NULL AND raised_at <= ?", now, botId, now);
        const only = cards.length === 1 ? cards.at(0) : undefined;
        if (only) return cleared + db.run("UPDATE bot_decisions SET cleared_at = ?, answered_at = ? WHERE id = ? AND cleared_at IS NULL", now, now, only.id);
        for (const card of cards) db.run("UPDATE bot_decisions SET answered_at = ? WHERE id = ? AND cleared_at IS NULL", now, card.id);
        return cleared;
      });
      if (changed > 0) deps.publish();
    } catch (error) {
      bb.log.warn(`Raises: could not clear red on reply: ${errorText(error)}`);
    }
  }
  // His message sent straight into the thread is handled in the dispatch hook; a message that queues first is
  // handled when it actually goes (message.dispatched, which also covers BB's Send now), never when only admitted.
  bb.events.on("message.dispatched", async ({ entry }) => {
    if (isHumanReply(entry, bb.pluginId)) await userMessage(entry.threadId);
  });

  function markSeen(botId: string, now = Date.now()) {
    const changed = db.run("UPDATE bot_raises SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND ((kind = 'done' AND reviewed_at IS NULL) OR (kind = 'stuck' AND cleared_at IS NULL))", now, botId)
      + db.run("UPDATE bot_decisions SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND cleared_at IS NULL", now, botId);
    if (changed > 0) deps.publish();
    return { cleared: changed };
  }

  // Decisions whose answers are on their way to BB, so a second pane cannot send the same answer twice.
  const answering = new Set<string>();

  /**
   * His answers from the Questions panel, sent into the bot's conversation as one message in his own words.
   * Only the decisions he answered clear, and only once BB has accepted the send; the rest stay open.
   */
  async function answer(threadId: string, answers: readonly { decisionId: string; selectedOption?: string | null | undefined; customText?: string | null | undefined }[], now = Date.now()) {
    const botId = await conversationBot(threadId);
    if (botId === null) throw new Error("Questions can only be answered from that bot's own conversation.");
    if (answers.length === 0) throw new Error("Answer at least one question.");
    if (new Set(answers.map((entry) => entry.decisionId)).size !== answers.length) throw new Error("Answer each question once.");
    const open = oldestFirst(openDecisions(botId));
    const answered = answers.map((entry) => {
      const decision = open.find((row) => row.id === entry.decisionId);
      if (!decision) throw new Error("A question was answered or cleared meanwhile. Check the panel and send again.");
      const option = clean(entry.selectedOption);
      if (option !== null && !decision.options.includes(option)) throw new Error(`"${option}" is not one of the options for "${decision.question}".`);
      const note = clean(entry.customText);
      if (option === null && note === null) throw new Error(`Pick an option or write an answer for "${decision.question}".`);
      return { decision, option, note };
    });
    if (answered.some(({ decision }) => answering.has(decision.id))) throw new Error("These answers are already being sent.");
    const ids = answered.map(({ decision }) => decision.id);
    for (const id of ids) answering.add(id);
    try {
      // Each question he answered with his answer, in his voice, and an agent-only note saying which cards the plugin resolved.
      const several = answered.length > 1;
      const blocks = answered.map(({ decision, option, note }, index) => {
        const picked = option === null ? null : printable(option);
        const words = note === null ? null : note.split(/\r?\n/).map(printable).filter((text) => text !== "").join("\n   ");
        const reply = filled(picked) && filled(words) ? `${picked ?? ""}. ${words ?? ""}` : picked ?? words ?? "";
        const head = decisionHeading(decision);
        return `${several ? `${index + 1}. ` : ""}**${head === null ? "" : `${head} · `}${printable(decision.question)}**\n${several ? "   " : ""}${reply}`;
      });
      const label = (decision: Decision) => { const head = decisionHeading(decision); return `${decision.id}${head === null ? "" : ` (${head})`}`; };
      const stillOpen = open.filter((row) => !ids.includes(row.id));
      const agentOnly = [
        `${DECISION_ANSWERS_MARKER} The Bots plugin already resolved ${answered.map(({ decision }) => label(decision)).join(", ")}. Act on these answers; do not call bot_raise resolve for them.`,
        ...(stillOpen.length > 0 ? [`Still open and unanswered: ${stillOpen.map(label).join(", ")}. Keep waiting on those.`] : []),
      ].join(" ");
      const target = await deps.botConversation(botId).catch(() => null) ?? threadId;
      await sendUserWords(bb, { threadId: target, mode: "queue-if-active", input: [
        { type: "text", text: [several ? "Answers to your open questions:" : "Answer to your open question:", "", blocks.join("\n\n")].join("\n"), mentions: [] },
        userWordsPart(),
        { type: "text", text: agentOnly, mentions: [], visibility: "agent-only" },
      ] });
      // BB has the message: from here on this is a success, whatever the database says.
      try { clearAnswered(ids, now); } catch (error) {
        for (const id of ids) delivered.set(id, now);
        bb.log.warn(`Raises: answers were sent but their decisions could not be cleared yet: ${errorText(error)}`);
      }
    } finally {
      for (const id of ids) answering.delete(id);
    }
    deps.publish();
    return { sent: ids.length, remaining: openDecisions(botId).length };
  }

  async function review(threadId: string, input: z.infer<typeof reviewToolSchema>, now = Date.now()) {
    const botId = await conversationBot(threadId);
    const chief = reviewer();
    if (botId === null || chief?.id !== botId) throw new Error(`Only the ${REVIEW_BOT_NAME}'s own conversation reviews finished tasks.`);
    if (input.action === "list") {
      const items = pendingReview();
      return { total: items.length, items: items.slice(0, 50).map((item) => ({
        id: item.id, taskKey: item.taskKey, bot: botName(item.botId), botId: item.botId, summary: item.summary, proof: item.proof,
        outOfScope: item.outOfScope, raisedAt: new Date(item.raisedAt).toISOString(), conversation: item.threadId,
      })) };
    }
    const outcome = input.outcome ?? null;
    if (!filled(input.itemId ?? null) || outcome === null) throw new Error("review needs itemId and outcome (accepted or sent_back).");
    const note = clean(input.note);
    if (outcome === "sent_back" && note === null) throw new Error("sent_back needs Dhiyaan's note on what to change.");
    const item = pendingReview().find((row) => row.id === input.itemId);
    if (!item) throw new Error("No unreviewed item has that id. List the queue again.");
    if (db.run("UPDATE bot_raises SET reviewed_at = ?, review_outcome = ?, review_note = ? WHERE id = ? AND reviewed_at IS NULL", now, outcome, note, item.id) === 0) {
      throw new Error("That item was reviewed meanwhile. List the queue again.");
    }
    let sentTo: string | null = null;
    if (outcome === "sent_back" && item.botId !== chief.id) {
      // The claim above keeps a second review from sending the note twice; a failed send releases it,
      // so the item stays in the queue and the note can be sent again.
      try {
        const target = await deps.botConversation(item.botId).catch(() => null) ?? item.threadId;
        // From the Chief's conversation to the other bot's, drawn by BB as sent by that conversation.
        await sendFromThread(bb, { threadId: target, mode: "queue-if-active", senderThreadId: threadId, input: pluginInput(
          `**From ${chief.name}**\n\nDhiyaan sent ${item.taskKey} back in review: ${note ?? ""}\n\nFinish it and mark it done again with bot_raise when it is finished end to end.`,
          `This is ${chief.name} relaying Dhiyaan's review decision, not Dhiyaan typing. Reply only if you need something: bb bots message ${chief.id} '<reply>' --thread ${threadId}`,
        ) });
        sentTo = target;
      } catch (error) {
        db.run("UPDATE bot_raises SET reviewed_at = NULL, review_outcome = NULL, review_note = NULL WHERE id = ? AND reviewed_at = ?", item.id, now);
        throw new Error(`The note did not reach ${botName(item.botId)}, so ${item.taskKey} is still in the queue. Try the review again. (${errorText(error)})`, { cause: error });
      }
    }
    deps.publish();
    return { reviewed: item.id, taskKey: item.taskKey, outcome, ...(sentTo === null ? {} : { sentTo }), remaining: pendingReview().length };
  }

  let batching: Promise<unknown> | null = null;
  /**
   * The review batch, every 10 minutes: one message to the Chief for every item not yet listed, sent when no agent
   * on the worker board is working or the oldest item has waited two hours, and never within two hours of the last
   * batch. It comes from the oldest listed item's thread that still exists, so BB never draws Dhiyaan's bubble, and
   * queues while the Chief is mid-turn. Items are stamped only after the send succeeds.
   */
  bb.background.schedule("review-batch", REVIEW_BATCH_CRON, async () => {
    // Clear the guard in a later microtask: a sweep with nothing to send finishes synchronously, and
    // clearing it inside the run would happen before the assignment and leave it set for good.
    batching ??= (async () => {
      const pending = pendingReview().filter((item) => item.notifiedAt === null);
      if (pending.length === 0) return;
      const now = Date.now();
      const last = db.one(z.object({ at: z.number().nullable() }), "SELECT MAX(notified_at) AS at FROM bot_raises WHERE kind = 'done'")?.at ?? null;
      const working = await deps.agentsRunning();
      const due = (last === null || now - last >= REVIEW_BATCH_INTERVAL_MS) && (!working || now - Math.min(...pending.map((item) => item.raisedAt)) >= REVIEW_BATCH_INTERVAL_MS);
      if (!due) return;
      const chief = reviewer();
      const threadId = chief ? await deps.botConversation(chief.id).catch(() => null) : null;
      if (threadId === null) { bb.log.warn(`Raises: ${pending.length} finished tasks wait for review, but there is no ${REVIEW_BOT_NAME} conversation to tell.`); return; }
      const lines = pending.map((item) => `- ${item.taskKey} · ${printable(botName(item.botId))}: ${printable(item.summary)}. Proof: ${printable(item.proof ?? "none")}`);
      const text = ["**Review queue**", "", `${pending.length} finished ${pending.length === 1 ? "task is" : "tasks are"} waiting for Dhiyaan's review:`, "", ...lines].join("\n");
      const senderThreadId = await senderFor(bb, threadId, pending.map((item) => item.threadId), () => bb.sdk.threads.get({ threadId }), deps.standInSender);
      await sendFromThread(bb, { threadId, mode: "queue-if-active", senderThreadId, input: pluginInput(text, REVIEW_BATCH_CONTEXT) });
      db.transaction(() => { for (const item of pending) db.run("UPDATE bot_raises SET notified_at = ? WHERE id = ?", now, item.id); });
    })().finally(() => { batching = null; });
    await batching;
  });

  return {
    raise, review, markSeen, answer, all,
    /** `bb bots message` from one bot to the Chief: each task key it names counts as escalated. */
    recordMessage(fromBotId: string | null, toBotId: string, threadId: string | null, text: string, now = Date.now()) {
      const chief = reviewer();
      if (fromBotId === null || threadId === null || chief?.id !== toBotId || fromBotId === toBotId) return;
      const keys = taskKeysIn(text);
      if (keys.length > 0) db.transaction(() => { for (const taskKey of keys) add({ botId: fromBotId, taskKey, kind: "escalation", threadId, summary: text.slice(0, 300), proof: null, needed: null, outOfScope: null }, now); });
    },
    /** Opening or focusing a bot's conversation marks only its greens seen. Never throws into navigation. */
    async conversationOpened(threadId: string, openedAt?: number, now = Date.now()) {
      try {
        if (!exists("SELECT 1 FROM bot_raises WHERE kind = 'done' AND seen_at IS NULL AND reviewed_at IS NULL LIMIT 1")) return { cleared: 0 };
        const botId = await conversationBot(threadId);
        if (botId === null) return { cleared: 0 };
        const changed = db.run("UPDATE bot_raises SET seen_at = ? WHERE bot_id = ? AND seen_at IS NULL AND kind = 'done' AND reviewed_at IS NULL AND raised_at <= ?", now, botId, Math.min(openedAt ?? now, now));
        if (changed > 0) deps.publish();
        return { cleared: changed };
      } catch (error) {
        bb.log.warn(`Raises: could not clear green on open: ${errorText(error)}`);
        return { cleared: 0 };
      }
    },
    /** His message sent straight into the thread (a queued one waits for message.dispatched). */
    async onDispatch(ctx: MessageDispatchHookContext) {
      if (isHumanDispatch(ctx, bb.pluginId)) await userMessage(ctx.thread.id);
    },
    /** The Questions panel: the open decisions of the bot whose conversation this is, oldest first. */
    async openForThread(threadId: string): Promise<{ botId: string | null; decisions: OpenDecision[] }> {
      // Most threads open with no decision waiting anywhere: answer without resolving the owner.
      const botId = exists("SELECT 1 FROM bot_decisions WHERE cleared_at IS NULL AND seen_at IS NULL LIMIT 1") ? await conversationBot(threadId) : null;
      return { botId, decisions: botId === null ? [] : oldestFirst(openDecisions(botId)).map(({ id, taskKey, lane, question, context, options, recommendation, raisedAt, answeredAt }) =>
        ({ id, taskKey, lane, question, context, options, recommendation, createdAt: raisedAt, answeredAt })) };
    },
    /** Per-bot sidebar counts: unreviewed greens and open reds he has not marked seen, and decisions still waiting on him. */
    counts(): RaiseCount[] {
      const counts = new Map<string, RaiseCount>();
      const entry = (botId: string) => counts.get(botId) ?? { botId, done: 0, stuck: 0, doneAt: 0, stuckAt: 0 };
      for (const raise of all()) {
        if (raise.seenAt !== null) continue;
        const row = entry(raise.botId);
        if (raise.kind === "done" && raise.reviewedAt === null) counts.set(raise.botId, { ...row, done: row.done + 1, doneAt: Math.max(row.doneAt, raise.raisedAt) });
        else if (raise.kind === "stuck" && raise.clearedAt === null) counts.set(raise.botId, { ...row, stuck: row.stuck + 1, stuckAt: Math.max(row.stuckAt, raise.raisedAt) });
      }
      for (const decision of decisions()) {
        if (decision.seenAt !== null || decision.clearedAt !== null) continue;
        const row = entry(decision.botId);
        counts.set(decision.botId, { ...row, decide: (row.decide ?? 0) + 1, decideAt: Math.max(row.decideAt ?? 0, decision.raisedAt) });
      }
      return [...counts.values()];
    },
  };
}
