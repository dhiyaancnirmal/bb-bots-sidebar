// GrokBots v2 Wave 3: bot routines, check_back follow-ups and pause holds, all scheduled by BB's own
// automations plugin (lib/automations-bridge.ts). This plugin registers no timer of its own: it records
// which automations belong to which bot, recognises their runs when they dispatch, decides at settle
// whether a run was quiet, and turns schedules off and on for pause holds.
//
// Locks: every change that reads or writes hold state or a routine's on/off state (pause, section moves,
// routine create/edit/toggle/run, retargeting, the cleanup sweep) runs under one "holds" lock, so a
// slow BB call in one cannot act on state another has already changed. check_back creation,
// cancellation and admission share a per-bot lock, so a cancelled check-back is never admitted.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext, PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { BotMetadata, CheckBackView, PauseScope, PauseState, RoutineExecution, RoutineView, rpcContract } from "../contract";
import type { BotStore } from "./bot-store";
import { errorText, keyedSerial } from "./kernel";
import { permissionModeSchema } from "./new-thread-request";
import type { CheckBackRow, RoutineRow, RoutineRunRow } from "./routine-store";
import { AUTOMATION_DUE_MARKER, AUTOMATIONS_PLUGIN_ID, AutomationsUnavailableError, createAutomationsBridge, environmentSchema, type AgentExecution, type Automation, type AutomationEnvironment } from "./automations-bridge";
import { CHECK_BACK_MAX_PER_BOT, CHECK_BACK_MAX_PER_THREAD, checkBackInputSchema, checkBackPrompt, isQuietRun, resolveCheckBackTime, stripQuietFooter, withQuietFooter } from "./routines";

/** What the server knows a thread is to a bot (null: nothing). */
export type BotRole = { botId: string; kind: "conversation" | "agent" | "routine" } | null;
type RoutineInput = z.infer<typeof rpcContract.routine_create.input>;
type Thread = PluginThreadSettledEvent["thread"];

export const pausedMessage = (name: string) => `${name} is paused. Resume it from the sidebar to send messages.`;
const HOLDS = "holds";
const ALL_TARGET = "*";
const excerpt = (text: string | null) => {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean === "" ? null : clean.length > 180 ? `${clean.slice(0, 179)}…` : clean;
};
const notFound = (error: unknown) => /not found/i.test(errorText(error));
const permissionMode = permissionModeSchema.catch("accept-edits");
const newRunKey = () => `rrun_${randomUUID().replaceAll("-", "")}`;
const environmentOf = (thread: Thread): AutomationEnvironment => {
  const environmentId = thread.environmentId ?? "";
  return environmentId === "" ? { type: "project-default" } : { type: "reuse", environmentId };
};
/** A routine's own run thread: started by BB's automations plugin at the top level, not a conversation it targets. */
const isRunThread = (thread: Thread) => thread.originPluginId === AUTOMATIONS_PLUGIN_ID && (thread.parentThreadId ?? "") === "";
type ExecutionSource = { reasoningLevel?: string | null | undefined; serviceTier?: string | null | undefined; permissionMode?: string | null | undefined } | null;
/** A harness for BB from a thread's execution options, a launch preset or a stored automation. */
function executionOf(providerId: string, model: string, from: ExecutionSource): RoutineExecution {
  const serviceTier = from?.serviceTier ?? "";
  return { providerId, model, reasoningLevel: from?.reasoningLevel ?? "medium", ...(serviceTier === "" ? {} : { serviceTier }), permissionMode: permissionMode.parse(from?.permissionMode) };
}

export function createRoutines(bb: Pick<BbPluginApi, "sdk" | "log" | "pluginId">, deps: {
  store: BotStore;
  publish: () => void;
  /** The bot's conversation (its newest segment), or null before its first one. */
  mainConversation: (botId: string) => Promise<string | null>;
  personalProjectId: () => Promise<string>;
}) {
  const { store, publish } = deps;
  const records = store.routines;
  const bridge = createAutomationsBridge(bb);
  const serial = keyedSerial();
  /** Turns a hold stopped after BB started them anyway (Send now skips message.dispatch), per bot. */
  const blockedTurns = new Map<string, number>();

  // ── Pause holds ──
  function isPaused(botId: string, bot: BotMetadata | null = store.get(botId)) {
    if (records.holds.has("all", ALL_TARGET) || records.holds.has("bot", botId)) return true;
    const section = bot?.sectionId;
    return typeof section === "string" && section !== "" && records.holds.has("section", section);
  }
  const routinesHeld = (botId: string, bot: BotMetadata | null = store.get(botId)) => isPaused(botId, bot) || records.holds.has("routines", botId);
  function pauseState(): PauseState {
    const bots = store.list();
    return {
      holds: records.holds.list(),
      pausedBotIds: bots.filter((bot) => isPaused(bot.id, bot)).map((bot) => bot.id),
      routinesPausedBotIds: bots.filter((bot) => routinesHeld(bot.id, bot)).map((bot) => bot.id),
    };
  }
  function assertNotPaused(botId: string) {
    const bot = store.get(botId);
    if (bot && isPaused(botId, bot)) throw new Error(pausedMessage(bot.name));
  }
  /** Sidebar warnings for turns a hold had to stop after they started. */
  function warnings() {
    return [...blockedTurns].flatMap(([botId, at]) => {
      const bot = store.get(botId);
      if (!bot || !isPaused(botId, bot)) { blockedTurns.delete(botId); return []; }
      return [`${bot.name} is paused, so a turn that started anyway (Send now) was stopped at ${new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}. Resume ${bot.name} to let it run.`];
    });
  }

  /**
   * Stop every running thread of the bot: its bound threads and everything below them (BB's stop does
   * not cascade to child threads, so subagents are found by walking parents down). Returns the threads
   * it could not stop, or `<botId>:threads` when they could not be listed.
   */
  async function stopActiveThreads(botId: string): Promise<string[]> {
    const statuses = new Map<string, string>();
    try {
      const bound = store.bindings().filter((binding) => binding.botId === botId).map((binding) => binding.threadId);
      for (let offset = 0; offset < bound.length; offset += 200) {
        const page = bound.slice(offset, offset + 200);
        for (const thread of await bb.sdk.threads.list({ threadIds: page, includeHidden: true, limit: page.length })) statuses.set(thread.id, thread.status);
      }
      const queue = [...statuses.keys()];
      for (let parentThreadId = queue.shift(); parentThreadId !== undefined && statuses.size < 2000; parentThreadId = queue.shift()) {
        for (const child of await bb.sdk.threads.list({ parentThreadId, includeHidden: true, limit: 200 })) {
          if (statuses.has(child.id)) continue;
          statuses.set(child.id, child.status);
          queue.push(child.id);
        }
      }
    } catch (error) {
      bb.log.warn(`Pause: could not list ${botId}'s threads: ${errorText(error)}`);
      return [`${botId}:threads`];
    }
    const failed: string[] = [];
    for (const [threadId, status] of statuses) {
      if (status !== "active" && status !== "starting") continue;
      try { await bb.sdk.threads.stop({ threadId }); } catch (error) {
        failed.push(threadId);
        bb.log.warn(`Pause: could not stop ${threadId}: ${errorText(error)}`);
      }
    }
    return failed;
  }

  /**
   * A turn on a paused bot that started without passing message.dispatch (BB's Send now on a queued
   * message): stop it at once. Called on message.dispatched and thread.active with the thread's role.
   */
  async function enforceHold(threadId: string, role: BotRole) {
    if (!role || !isPaused(role.botId)) return;
    try { await bb.sdk.threads.stop({ threadId }); } catch (error) { bb.log.warn(`Pause: could not stop a turn that started on paused ${role.botId} in ${threadId}: ${errorText(error)}`); }
    blockedTurns.set(role.botId, Date.now());
    bb.log.warn(`Pause: stopped a turn that started on paused bot ${role.botId} in ${threadId}.`);
    publish();
  }

  /**
   * Bring every schedule in line with the holds. A held routine that is on is paused and marked
   * paused_by_hold; a routine marked paused_by_hold whose bot is no longer held is resumed and unmarked.
   * A routine the person turned off is never marked, so no resume turns it on. Check-backs follow the
   * bot's pause (not Pause routines), and one that came due while held is moved a little past now.
   * Callers hold the holds lock.
   */
  async function reconcile(botIds?: readonly string[]) {
    if (!(await bridge.availability()).available) return;
    const inScope = (botId: string) => botIds?.includes(botId) ?? true;
    for (const row of records.routines.all()) {
      // A deleted bot's routine is an orphan: the cleanup sweep deletes it.
      if (!inScope(row.botId) || !store.get(row.botId) || (!routinesHeld(row.botId) && !row.pausedByHold)) continue;
      const ref = { projectId: row.projectId, automationId: row.automationId };
      try {
        const automation = await bridge.get(ref);
        if ("problem" in automation) continue;
        // The hold is read right before acting on it, not once per sweep.
        const held = routinesHeld(row.botId);
        if (held && automation.enabled) {
          await bridge.pause(ref);
          records.routines.set(row.automationId, "paused_by_hold", true);
        } else if (!held && row.pausedByHold) {
          if (!automation.enabled) await bridge.resume(ref);
          records.routines.set(row.automationId, "paused_by_hold", false);
        }
      } catch (error) {
        if (notFound(error)) records.routines.delete(row.automationId);
        else bb.log.warn(`Pause: could not update routine ${row.automationId}: ${errorText(error)}`);
      }
    }
    for (const bot of store.list().filter((entry) => inScope(entry.id))) {
      for (const row of records.checkBacks.pendingForBot(bot.id)) {
        const held = isPaused(bot.id, bot);
        if (held === row.pausedByHold) continue;
        const ref = { projectId: row.projectId, automationId: row.automationId };
        try {
          if (held) await bridge.pause(ref);
          else {
            if (row.dueAt <= Date.now() + 30_000) {
              const runAt = Date.now() + 2 * 60_000;
              await bridge.update({ ...ref, trigger: { triggerType: "once", runAt } });
              records.checkBacks.setDueAt(row.id, runAt);
            }
            await bridge.resume(ref);
          }
          records.checkBacks.setPausedByHold(row.id, held);
        } catch (error) {
          if (notFound(error)) records.checkBacks.setStatus(row.id, "cancelled");
          else bb.log.warn(`Pause: could not update check-back ${row.id}: ${errorText(error)}`);
        }
      }
    }
  }

  const pausedNow = () => new Set(store.list().filter((bot) => isPaused(bot.id, bot)).map((bot) => bot.id));
  async function setPause(scope: PauseScope, targetId: string | null, paused: boolean): Promise<PauseState> {
    return serial(HOLDS, async () => {
      const target = scope === "all" ? ALL_TARGET : targetId ?? "";
      if (target === "") throw new Error("Choose what to pause.");
      if (scope === "bot" || scope === "routines") store.require(target);
      if (scope === "section" && !store.sections().some((section) => section.id === target)) throw new Error("Section no longer exists");
      const before = pausedNow();
      // The hold is written first, so a send that races the stops below is already refused at dispatch.
      if (paused) records.holds.add(scope, target); else records.holds.remove(scope, target);
      publish();
      const failed: string[] = [];
      for (const botId of pausedNow()) if (!before.has(botId)) failed.push(...await stopActiveThreads(botId));
      await reconcile();
      publish();
      return failed.length > 0 ? { ...pauseState(), stopFailed: failed } : pauseState();
    });
  }

  /**
   * A bot moved into (or out of) a section: its holds may have changed. Under the holds lock, so a pause
   * still waiting on BB finishes first and this reconcile then corrects whatever it did to a moved bot.
   */
  async function afterSectionChange(botIds: readonly string[], before: ReadonlySet<string>) {
    return serial(HOLDS, async () => {
      for (const botId of botIds.filter((id) => isPaused(id) && !before.has(id))) await stopActiveThreads(botId);
      if (botIds.length > 0) await reconcile(botIds);
    });
  }

  // ── Dispatch: recognise routine and check-back runs, bind fresh routine threads, enforce holds. ──
  const archiveLater = (threadId: string) => {
    // Archiving the refused run's thread lets BB settle its run (single-flight would otherwise block the next one).
    // The plugin may have reloaded by then; a stale handle throws synchronously.
    setTimeout(() => { try { void bb.sdk.threads.archive({ threadId }).catch((error: unknown) => { bb.log.warn(`Could not archive refused routine run ${threadId}: ${errorText(error)}`); }); } catch { /* reloaded */ } }, 0);
  };

  /**
   * Null for anything that is not a bot's routine or check-back, and for runs that go on as usual.
   * `reject` refuses the run; `routine-thread` names the bot a fresh routine run's own thread belongs to.
   */
  async function onDispatch(ctx: MessageDispatchHookContext): Promise<{ action: "reject"; message: string } | { action: "routine-thread"; botId: string } | null> {
    const { thread } = ctx;
    const automationId = AUTOMATION_DUE_MARKER.exec(ctx.input.text)?.[1]
      ?? ctx.input.blocks.flatMap((block) => block.type === "text" ? [AUTOMATION_DUE_MARKER.exec(block.text)?.[1]] : []).find(Boolean);
    const fromAutomations = ctx.originPluginId === AUTOMATIONS_PLUGIN_ID || thread.originPluginId === AUTOMATIONS_PLUGIN_ID
      || ctx.queuedMessages.some((message) => message.originPluginId === AUTOMATIONS_PLUGIN_ID);
    if (automationId === undefined || !fromAutomations) return null;
    const routine = records.routines.get(automationId);
    const checkBack = routine ? null : records.checkBacks.byAutomation(automationId);
    const botId = routine?.botId ?? checkBack?.botId;
    if (botId === undefined) return null;
    const runThread = isRunThread(thread);
    const refuse = (message: string) => {
      if (runThread && thread.status === "pending") archiveLater(thread.id);
      return { action: "reject" as const, message };
    };
    const bot = store.get(botId);
    if (!bot) {
      // A deleted bot's schedule that BB could not delete yet: never let it run as a plain automation.
      const refused = refuse("This bot was deleted; its schedule is being removed.");
      void cleanupOrphans().catch(() => undefined);
      return refused;
    }
    if (routine ? routinesHeld(botId, bot) : isPaused(botId, bot)) {
      if (checkBack?.status === "pending") records.checkBacks.setPausedByHold(checkBack.id, true);
      return refuse(pausedMessage(bot.name));
    }
    if (routine) {
      if (runThread && store.owner(thread.id) === null) {
        try { store.bind(thread.id, botId); } catch (error) { bb.log.warn(`Could not bind routine run ${thread.id}: ${errorText(error)}`); }
        // This plugin owns the run's report push; BB's own push keeps errors and questions only.
        void bridge.setThreadLevel(thread.id, "input-only");
      }
      if (records.runs.runningForThread(thread.id)?.automationId !== automationId) {
        // A targeted run joining a turn the person is in, or arriving on an unread thread, is never marked read.
        const wasUnread = !runThread && (ctx.attempt === "join-turn" || (thread.lastReadAt ?? 0) < thread.latestAttentionAt);
        const manual = records.runs.unattachedManual(automationId);
        if (manual) records.runs.attach(manual.runKey, thread.id, wasUnread);
        else records.runs.start({ runKey: newRunKey(), automationId, botId, threadId: thread.id, manual: false, wasUnread, startedAt: Date.now() });
        publish();
      }
      return runThread ? { action: "routine-thread", botId } : null;
    }
    // A check-back is admitted under the same lock as its Cancel: whichever comes first wins.
    if (!checkBack) return null;
    const admit = () => {
      const latest = records.checkBacks.get(checkBack.id);
      if (latest?.status === "pending") {
        records.checkBacks.setStatus(latest.id, "firing", "pending");
        publish();
      } else if (latest?.status !== "firing") return { action: "reject" as const, message: "This check-back was cancelled." };
      return null;
    };
    return serial(`check-back:${botId}`, () => Promise.resolve(admit()));
  }

  // ── Settle: quiet or reported, mark read, push. ──
  async function pendingInteraction(threadId: string) {
    try {
      return (await bb.sdk.threads.interactions.list({ threadId })).some((entry) => entry.status === "pending");
    } catch {
      return false;
    }
  }
  /**
   * The assistant messages of the run's turn: everything after the run's own due message (a routine's
   * fresh thread is all run). Null when the turn cannot be read, which never counts as quiet.
   */
  async function turnTexts(thread: Thread, automationId: string): Promise<string[] | null> {
    try {
      const { items } = await bb.sdk.threads.conversationOutline({ threadId: thread.id });
      const marker = `[bb automation due:${automationId}]`;
      const start = items.map((item) => item.role === "user" && item.preview.includes(marker)).lastIndexOf(true);
      if (start < 0 && !isRunThread(thread)) return null;
      return items.slice(start + 1).filter((item) => item.role === "assistant").map((item) => item.preview);
    } catch (error) {
      bb.log.warn(`Could not read routine run ${thread.id}: ${errorText(error)}`);
      return null;
    }
  }

  async function settleRoutineRun(row: RoutineRunRow, event: PluginThreadSettledEvent) {
    const { thread, outcome } = event;
    const routine = records.routines.get(row.automationId);
    const lastText = event.outcome === "completed" ? event.lastAssistantText : null;
    // Run now from BB's own panel is manual too.
    const manual = row.manual || (routine !== null && await bridge.runs({ projectId: routine.projectId, automationId: row.automationId, limit: 5 }).then(
      ({ runs }) => runs.some((entry) => entry.threadId === thread.id && entry.trigger === "manual" && entry.startedAt >= row.startedAt - 60_000),
      () => false,
    ));
    const quiet = outcome === "completed" && !manual && (routine?.quietEnabled ?? false) && isQuietRun({
      quietEnabled: true, manual: false, outcome, noUpdateCalled: row.quietReason !== null, lastAssistantText: lastText,
      turnTexts: await turnTexts(thread, row.automationId), pendingInteraction: await pendingInteraction(thread.id),
    });
    const status = outcome === "completed" ? (quiet ? "quiet" : "reported") : outcome === "failed" ? "failed" : "skipped";
    const summary = quiet ? (row.quietReason ?? "Nothing new") : event.outcome === "failed" ? excerpt(event.error) ?? "The run failed." : excerpt(lastText);
    if (!records.runs.finish(row.runKey, status, summary, manual)) return;
    // Read at once: BB's own push plugin holds a finished turn for 2s and drops it when the thread was read.
    if (quiet && !row.wasUnread) {
      try { await bb.sdk.threads.markRead({ threadId: thread.id }); } catch (error) { bb.log.warn(`Could not mark quiet routine run ${thread.id} read: ${errorText(error)}`); }
    }
    publish();
    if (manual || status === "quiet" || status === "skipped") return;
    // One push owner per event: BB's push plugin already sends "Finished" at level All and "Error" at All
    // and Needs input, so this plugin sends only a report at Needs input (or anything when it cannot tell).
    const level = await bridge.pushLevel(thread);
    if (level !== null && (status === "failed" || level !== "input-only")) return;
    if (status === "failed" && records.runs.streakNotified(row.automationId, row.runKey)) return; // one delivered push per failure streak
    const botName = store.get(row.botId)?.name ?? "Bot";
    const name = routine ? await bridge.get({ projectId: routine.projectId, automationId: row.automationId }).then((automation) => automation.name, () => "Routine") : "Routine";
    const channels = await bridge.notify(`${botName} · ${name}`, status === "failed" ? `Routine failed: ${summary ?? "see the run"}` : summary ?? "New report", thread.id);
    // Only a push that reached a device counts: a failure streak with no channel set up keeps trying.
    if (channels > 0) records.runs.markNotified(row.runKey);
  }

  async function onSettled(event: PluginThreadSettledEvent) {
    const threadId = event.thread.id;
    const row = records.runs.runningForThread(threadId);
    if (row) await settleRoutineRun(row, event);
    let changed = false;
    // Every follow-up admitted to this turn settles with it, however many landed in it.
    const next = event.outcome === "completed" ? "done" : event.outcome === "failed" ? "failed" : "cancelled";
    for (const firing of records.checkBacks.firingForThread(threadId)) changed = records.checkBacks.setStatus(firing.id, next, "firing") || changed;
    // Place each new check-back's line under the reply that scheduled it.
    const unanchored = event.outcome === "completed" ? records.checkBacks.unanchored(threadId, Date.now()) : [];
    if (unanchored.length > 0) {
      try {
        const last = (await bb.sdk.threads.conversationOutline({ threadId, role: "assistant" })).items.at(-1);
        if (last) {
          for (const entry of unanchored) records.checkBacks.anchor(entry.id, last.id);
          changed = true;
        }
      } catch (error) {
        bb.log.warn(`Could not place check-back lines in ${threadId}: ${errorText(error)}`);
      }
    }
    if (changed) publish();
  }

  // ── Agent tools ──
  function routineNoUpdate(threadId: string, reason: string) {
    const row = records.runs.runningForThread(threadId);
    if (!row) throw new Error("routine_no_update is only for scheduled routine runs. In a normal conversation, just reply.");
    records.runs.noteNoUpdate(row.runKey, reason);
    return { ok: true, quiet: true, note: "Recorded. End your turn now with no other text: anything you write makes this run a report." };
  }

  async function checkBack(threadId: string, role: BotRole, input: z.infer<typeof checkBackInputSchema>) {
    if (!role) throw new Error("check_back is only available in a bot's own conversation.");
    if (role.kind !== "conversation") throw new Error(role.kind === "routine" ? "check_back is not available inside a routine run." : "check_back is only available in the bot's own conversation, not in a subagent.");
    if (records.runs.runningForThread(threadId)) throw new Error("check_back is not available inside a routine run.");
    if (records.checkBacks.firingForThread(threadId).length > 0) throw new Error("check_back is not available while a check-back is running. Reply to it instead; schedule a new one in a later turn if needed.");
    const bot = store.require(role.botId);
    assertNotPaused(bot.id);
    return serial(`check-back:${bot.id}`, async () => {
      const now = Date.now();
      const dueAt = resolveCheckBackTime(input.when, now);
      if (records.checkBacks.pendingCount("thread_id", threadId) >= CHECK_BACK_MAX_PER_THREAD) throw new Error(`This conversation already has ${CHECK_BACK_MAX_PER_THREAD} pending check-backs. Let one fire or ask Dhiyaan to cancel one.`);
      if (records.checkBacks.pendingCount("bot_id", bot.id) >= CHECK_BACK_MAX_PER_BOT) throw new Error(`${bot.name} already has ${CHECK_BACK_MAX_PER_BOT} pending check-backs.`);
      const thread = await bb.sdk.threads.get({ threadId });
      const options = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
      const model = (options?.model ?? "") === "" ? bot.launchPreset?.execution?.model ?? "" : options?.model ?? "";
      if (model === "") throw new Error("This conversation has no model yet; send a message first.");
      const id = `cb_${randomUUID().replaceAll("-", "")}`;
      const automation = await bridge.create({
        projectId: thread.projectId, name: `${bot.name} · check back: ${input.note}`.slice(0, 200), enabled: true,
        trigger: { triggerType: "once", runAt: dueAt },
        execution: { mode: "agent", prompt: checkBackPrompt(input.note, input.condition, now, dueAt), ...executionOf(thread.providerId, model, options), environment: environmentOf(thread), targetThreadId: threadId },
        origin: "agent", createdByThreadId: threadId,
      });
      try {
        records.checkBacks.insert({ id, automationId: automation.id, botId: bot.id, threadId, projectId: thread.projectId, dueAt, note: input.note, condition: input.condition ?? null, createdAt: now });
      } catch (error) {
        await bridge.delete({ projectId: thread.projectId, automationId: automation.id }).catch(() => undefined);
        throw error;
      }
      publish();
      return { scheduled: true, id, dueAt: new Date(dueAt).toISOString(), note: input.note, tell: "Tell Dhiyaan in one line when you will check back. A small line under your reply shows it, with Cancel." };
    });
  }

  // ── Routines tab ──
  /** What BB 0.51.0 runs a targeted send with: the target thread's own provider and execution defaults. */
  async function conversationExecution(threadId: string) {
    const [thread, options] = await Promise.all([bb.sdk.threads.get({ threadId }), bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null)]);
    if (options === null || options.model === "") throw new Error("The bot's conversation has no model yet. Send it a message first, or run this routine in a fresh thread.");
    return { thread, execution: executionOf(thread.providerId, options.model, options) };
  }

  function view(row: RoutineRow, automation: Automation | { name: string; problem: string }): RoutineView {
    const last = records.runs.forAutomation(row.automationId, 1).at(0);
    const base = {
      automationId: row.automationId, name: automation.name, pausedByHold: row.pausedByHold, quietEnabled: row.quietEnabled,
      lastRun: last ? { status: last.status, at: last.finishedAt ?? last.startedAt, manual: last.manual, threadId: last.threadId, summary: last.summary } : null,
    };
    if ("problem" in automation) {
      return { ...base, prompt: "", enabled: false, trigger: null, target: "fresh", projectId: row.projectId, targetThreadId: null, execution: null, nextRunAt: null, lastError: null, problem: automation.problem, revision: 0 };
    }
    const agent = automation.execution.mode === "agent" ? automation.execution : null;
    const targetThreadId = agent?.targetThreadId ?? "";
    const fresh = targetThreadId === "";
    return {
      ...base, prompt: stripQuietFooter(agent?.prompt ?? ""), enabled: automation.enabled, trigger: automation.trigger,
      target: fresh ? "fresh" : "main", projectId: automation.projectId, targetThreadId: agent?.targetThreadId ?? null,
      // A conversation routine runs with the conversation's own harness and model (BB ignores the stored one).
      execution: agent && fresh && permissionModeSchema.safeParse(agent.permissionMode).success ? executionOf(agent.providerId, agent.model, agent) : null,
      nextRunAt: automation.nextRunAt, lastError: automation.lastError, problem: agent ? null : "script", revision: automation.updatedAt,
    };
  }

  async function listRoutines(botId: string) {
    const bot = store.require(botId);
    const mainThreadId = await deps.mainConversation(botId).catch(() => null);
    const status = await bridge.availability(true);
    const preset = bot.launchPreset?.execution;
    const defaults = preset ? executionOf(preset.providerId, preset.model, preset)
      : mainThreadId === null ? null : await conversationExecution(mainThreadId).then(({ execution }) => execution, () => null);
    if (status.available) await retargetMain(botId).catch((error: unknown) => { bb.log.warn(`Could not retarget ${botId}'s routines: ${errorText(error)}`); });
    const rows = records.routines.forBot(botId);
    if (!status.available) return { available: false, reason: status.reason, routines: rows.map((row) => view(row, { name: "Unavailable routine", problem: "automations-unavailable" })), mainThreadId, defaults };
    const routines: RoutineView[] = [];
    for (const row of rows) {
      try {
        routines.push(view(row, await bridge.get({ projectId: row.projectId, automationId: row.automationId })));
      } catch (error) {
        // Deleted in BB's Automations panel: forget it here too.
        if (notFound(error)) records.routines.delete(row.automationId);
        else routines.push(view(row, { name: "Unavailable routine", problem: errorText(error) }));
      }
    }
    return { available: true, reason: null, routines, mainThreadId, defaults };
  }

  async function executionFor(bot: BotMetadata, input: RoutineInput): Promise<{ projectId: string; execution: AgentExecution }> {
    const prompt = withQuietFooter(input.prompt.trim(), input.quietEnabled);
    if (input.target === "main") {
      const threadId = await deps.mainConversation(bot.id);
      if (threadId === null) throw new Error(`${bot.name} has no conversation yet. Start one, or run this routine in a fresh thread.`);
      const { thread, execution } = await conversationExecution(threadId);
      return { projectId: thread.projectId, execution: { mode: "agent", prompt, ...execution, environment: environmentOf(thread), targetThreadId: threadId } };
    }
    if (!input.execution) throw new Error("Choose a model for the routine.");
    const personal = await deps.personalProjectId();
    const projectId = input.projectId ?? personal;
    if (projectId !== personal && !bot.linkedProjectIds.includes(projectId)) throw new Error("Choose a project this bot is linked to, or Personal.");
    const environment: AutomationEnvironment = projectId === personal ? { type: "host", hostId: bot.hostId, workspace: { type: "personal" } } : { type: "project-default" };
    return { projectId, execution: { mode: "agent", prompt, ...executionOf(input.execution.providerId, input.execution.model, input.execution), environment } };
  }

  function requireRoutine(botId: string, automationId: string) {
    const row = records.routines.get(automationId);
    if (row?.botId !== botId) throw new Error("This routine no longer belongs to the bot. Refresh the Routines tab.");
    return row;
  }

  /** Replace an automation in another project (BB cannot move one), keeping its on/off state and hold mark. */
  async function moveRoutine(row: RoutineRow, projectId: string, next: { name: string; trigger: Automation["trigger"]; execution: AgentExecution }, quietEnabled: boolean, enabled: boolean) {
    const created = await bridge.create({ projectId, name: next.name, enabled, trigger: next.trigger, execution: next.execution, origin: "human" });
    const moved = { ...row, automationId: created.id, projectId, quietEnabled };
    records.routines.insert(moved);
    await bridge.delete({ projectId: row.projectId, automationId: row.automationId }).catch((error: unknown) => { bb.log.warn(`Could not delete replaced routine ${row.automationId}: ${errorText(error)}`); });
    records.routines.delete(row.automationId);
    return view(moved, created);
  }

  /** Runs a routine change under the holds lock and publishes it. */
  const change = <T>(work: () => Promise<T>) => serial(HOLDS, async () => {
    const result = await work();
    publish();
    return result;
  });

  const createRoutine = (input: RoutineInput) => change(async () => {
    const bot = store.require(input.botId);
    const { projectId, execution } = await executionFor(bot, input);
    const held = routinesHeld(bot.id, bot);
    const automation = await bridge.create({ projectId, name: input.name, enabled: !held, trigger: input.trigger, execution, origin: "human" });
    const row = { automationId: automation.id, botId: bot.id, projectId, quietEnabled: input.quietEnabled, pausedByHold: held };
    records.routines.insert(row);
    return view(row, automation);
  });

  const updateRoutine = (input: RoutineInput & { automationId: string; expectedRevision: number }) => change(async () => {
    const bot = store.require(input.botId);
    const row = requireRoutine(bot.id, input.automationId);
    // Optimistic concurrency: an edit made from a stale copy is refused, never applied over a newer one.
    const existing = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
    if ("problem" in existing) throw new Error("BB cannot read this routine any more. Delete it and create it again.");
    if (existing.updatedAt !== input.expectedRevision) throw new Error("This routine changed since you opened it. Close the editor and open it again.");
    const { projectId, execution } = await executionFor(bot, input);
    if (projectId !== row.projectId) return moveRoutine(row, projectId, { name: input.name, trigger: input.trigger, execution }, input.quietEnabled, existing.enabled);
    const automation = await bridge.update({ projectId, automationId: row.automationId, name: input.name, trigger: input.trigger, execution });
    records.routines.set(row.automationId, "quiet_enabled", input.quietEnabled);
    return view({ ...row, quietEnabled: input.quietEnabled }, automation);
  });

  /** The Quiet toggle alone: rewrites only the prompt's quiet footer, never the rest of the routine. */
  const setRoutineQuiet = (botId: string, automationId: string, quietEnabled: boolean) => change(async () => {
    const row = requireRoutine(botId, automationId);
    const automation = await bridge.get({ projectId: row.projectId, automationId });
    if ("problem" in automation || automation.execution.mode !== "agent") throw new Error("BB cannot read this routine any more.");
    const stored = automation.execution;
    const updated = await bridge.update({
      projectId: row.projectId, automationId,
      execution: {
        mode: "agent", prompt: withQuietFooter(stored.prompt, quietEnabled), ...executionOf(stored.providerId, stored.model, stored),
        // Re-checked into BB's strict input shape.
        environment: environmentSchema.parse(stored.environment), ...((stored.targetThreadId ?? "") === "" ? {} : { targetThreadId: stored.targetThreadId }),
      },
    });
    records.routines.set(automationId, "quiet_enabled", quietEnabled);
    return view({ ...row, quietEnabled }, updated);
  });

  const deleteRoutine = (botId: string, automationId: string) => change(async () => {
    const row = requireRoutine(botId, automationId);
    try { await bridge.delete({ projectId: row.projectId, automationId }); } catch (error) { if (!notFound(error)) throw error; }
    records.routines.delete(automationId);
    return { ok: true as const };
  });

  const setRoutineEnabled = (botId: string, automationId: string, enabled: boolean) => change(async () => {
    const row = requireRoutine(botId, automationId);
    const bot = store.require(botId);
    if (enabled && routinesHeld(botId, bot)) throw new Error(isPaused(botId, bot) ? `${bot.name} is paused. Resume the bot to turn its routines back on.` : `${bot.name}'s routines are paused. Resume routines first.`);
    const ref = { projectId: row.projectId, automationId };
    const automation = enabled ? await bridge.resume(ref) : await bridge.pause(ref);
    // Turning a held routine off by hand makes it the person's pause: Resume will leave it off.
    if (row.pausedByHold) records.routines.set(automationId, "paused_by_hold", false);
    return view({ ...row, pausedByHold: false }, automation);
  });

  const runNow = (botId: string, automationId: string) => change(async () => {
    const row = requireRoutine(botId, automationId);
    const bot = store.require(botId);
    if (isPaused(botId, bot)) throw new Error(pausedMessage(bot.name));
    const runKey = newRunKey();
    const startedAt = Date.now();
    // Recorded before BB starts it, so the dispatch finds a manual run waiting for its thread.
    records.runs.start({ runKey, automationId, botId, threadId: null, manual: true, wasUnread: false, startedAt });
    const { run } = await bridge.run({ projectId: row.projectId, automationId, idempotencyKey: runKey }).catch((error: unknown) => {
      records.runs.finish(runKey, "failed", excerpt(errorText(error)));
      throw error;
    });
    // BB runs one at a time per automation: it answered with the run already going, so this one never starts.
    if (run.trigger === "manual" && run.startedAt >= startedAt - 1_000) return { runKey, joined: false };
    records.runs.delete(runKey);
    return { runKey: (run.threadId === null ? null : records.runs.runningForThread(run.threadId)?.runKey) ?? runKey, joined: true };
  });

  function runs(botId: string, automationId: string, limit = 20) {
    requireRoutine(botId, automationId);
    return { runs: records.runs.forAutomation(automationId, limit) };
  }

  /**
   * After a harness switch the bot's conversation is a new thread: point every conversation routine at
   * it, with that thread's environment, provider and model (what BB will run the targeted send with).
   */
  const retargetMain = (botId: string) => serial(HOLDS, async () => {
    if (records.routines.forBot(botId).length === 0) return;
    const main = await deps.mainConversation(botId);
    if (main === null) return;
    let changed = false;
    for (const row of records.routines.forBot(botId)) {
      const automation = await bridge.get({ projectId: row.projectId, automationId: row.automationId }).catch(() => null);
      if (!automation || "problem" in automation || automation.execution.mode !== "agent") continue;
      const target = automation.execution.targetThreadId ?? "";
      if (target === "" || target === main) continue;
      const { thread, execution: defaults } = await conversationExecution(main);
      const execution: AgentExecution = { mode: "agent", prompt: automation.execution.prompt, ...defaults, environment: environmentOf(thread), targetThreadId: main };
      if (thread.projectId !== row.projectId) await moveRoutine(row, thread.projectId, { name: automation.name, trigger: automation.trigger, execution }, row.quietEnabled, automation.enabled);
      else await bridge.update({ projectId: row.projectId, automationId: row.automationId, execution });
      changed = true;
    }
    if (changed) publish();
  });

  const checkBackView = ({ id, botId, threadId, messageId, dueAt, note, status, finishedAt }: CheckBackRow): CheckBackView => ({ id, botId, threadId, messageId, dueAt, note, status, finishedAt });
  async function cancelCheckBack(id: string) {
    const row = records.checkBacks.get(id);
    if (!row) throw new Error("This check-back no longer exists.");
    return serial(`check-back:${row.botId}`, async () => {
      const latest = records.checkBacks.get(id) ?? row;
      if (latest.status === "firing") throw new Error("This check-back is running now.");
      if (latest.status !== "pending") return checkBackView(latest);
      // Cancelled first, so a dispatch BB already claimed is refused even if the delete below fails.
      records.checkBacks.setStatus(id, "cancelled", "pending");
      publish();
      try { await bridge.delete({ projectId: latest.projectId, automationId: latest.automationId }); } catch (error) {
        if (!notFound(error)) bb.log.warn(`Could not delete cancelled check-back ${id}: ${errorText(error)}. It is refused if it fires.`);
      }
      return checkBackView(records.checkBacks.get(id) ?? latest);
    });
  }

  /**
   * Before a bot is deleted: remove its schedules from BB so nothing fires for a bot that is gone. The
   * ones BB could not delete (Automations off) are returned and stay recorded until cleanupOrphans does.
   */
  async function forgetBot(botId: string) {
    const failed: string[] = [];
    for (const { projectId, automationId } of [...records.routines.forBot(botId), ...records.checkBacks.openForBot(botId)]) {
      try { await bridge.delete({ projectId, automationId }); } catch (error) {
        if (notFound(error)) continue;
        failed.push(automationId);
        bb.log.warn(`Deleting bot ${botId}: could not delete automation ${automationId} yet (${error instanceof AutomationsUnavailableError ? error.reason : errorText(error)}); it is refused if it fires and deleted once BB Automations is back.`);
      }
    }
    return { failed };
  }

  /** Delete the schedules of deleted bots that BB could not delete at the time. Runs at start and every 10 minutes. */
  async function cleanupOrphans() {
    const orphans = [
      ...records.routines.orphans().map((row) => ({ ...row, forget: () => { records.routines.delete(row.automationId); } })),
      ...records.checkBacks.orphans().map((row) => ({ ...row, forget: () => { records.checkBacks.delete(row.id); } })),
    ];
    if (orphans.length === 0 || !(await bridge.availability(true)).available) return;
    for (const { projectId, automationId, forget } of orphans) {
      try { await bridge.delete({ projectId, automationId }); } catch (error) { if (!notFound(error)) continue; }
      forget();
    }
  }

  /** The periodic sweep: orphans first, then holds and conversation routines that drifted. */
  async function sweep() {
    await cleanupOrphans();
    if (!(await bridge.availability()).available) return;
    await serial(HOLDS, () => reconcile());
    for (const bot of store.list()) await retargetMain(bot.id).catch((error: unknown) => { bb.log.warn(`Could not retarget ${bot.id}'s routines: ${errorText(error)}`); });
  }

  /** The bot whose fresh routine run this thread is (not a conversation a routine targets), else null. */
  function routineThreadBot(thread: { id: string; originPluginId: string | null }) {
    if (thread.originPluginId !== AUTOMATIONS_PLUGIN_ID) return null;
    return records.runs.latestForThread(thread.id)?.botId ?? null;
  }

  return {
    isPaused, pauseState, assertNotPaused, setPause, afterSectionChange, enforceHold, warnings,
    onDispatch, onSettled, routineNoUpdate, checkBack,
    listRoutines, createRoutine, updateRoutine, setRoutineQuiet, deleteRoutine, setRoutineEnabled, runNow, runs, retargetMain,
    listCheckBacks: (threadId: string) => ({ checkBacks: records.checkBacks.forThread(threadId).map(checkBackView) }),
    cancelCheckBack, forgetBot, cleanupOrphans, sweep, routineThreadBot,
  };
}
