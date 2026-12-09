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
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import type { BotMetadata, CheckBackView, RoutineExecution, RoutineRunView, RoutineTarget, RoutineTrigger, RoutineView } from "../contract";
import type { BotStore } from "./bot-store";
import { errorText, isNotFound } from "./boundary";
import type { CheckBackRow, RoutineRow, RoutineRunRow } from "./routine-store";
import {
  AUTOMATION_DUE_MARKER, automationEnvironmentSchema, automationPermissionModeSchema, AUTOMATIONS_PLUGIN_ID, AutomationsUnavailableError, isProblem,
  type AgentExecution, type Automation, type AutomationEnvironment, type AutomationsBridge,
} from "./automations-bridge";
import { CHECK_BACK_MAX_PER_BOT, CHECK_BACK_MAX_PER_THREAD, checkBackPrompt, resolveCheckBackTime, stripQuietFooter, withQuietFooter } from "./routines";
import { createRoutinePauseController, HOLDS_LOCK, pausedMessage } from "./routines-pause";
import { createRoutineSettler, excerpt, firstAutomationId, queuedAutomationId } from "./routines-settle";
import { mapConcurrent } from "./concurrency";

export { pausedMessage };

type ThreadQueuedMessage = PluginThreadEventPayloads["message.queued"]["entry"];

export type BotRoleKind = "conversation" | "agent" | "routine";
export type RoutineRunContext = { kind: "routine"; botId: string; automationId: string; runKey: string } | { kind: "check_back"; botId: string; automationId: string; checkBackId: string };

export interface RoutineDeps {
  store: BotStore;
  bridge: AutomationsBridge;
  publish: () => void;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  /** The bot's conversation (its newest segment), or null before its first one. */
  mainConversation: (botId: string) => Promise<string | null>;
  /** Optional single-pass lookup for every bot's conversation (used by routines-sweep). */
  allMainConversations?: () => Promise<ReadonlyMap<string, string>>;
  personalProjectId: () => Promise<string>;
  roleOf: (threadId: string) => Promise<{ botId: string; kind: BotRoleKind } | null>;
  /** Called when a routine's own fresh thread joins its bot, before its configuration is read. */
  onRoutineThread: (threadId: string, botId: string) => void;
}

const HOLDS = HOLDS_LOCK;
const notFound = (error: unknown) => isNotFound(error) || /not found/i.test(errorText(error));
const REMOVING_CHECK_BACK_REASON = "Removing cancelled check-back";
const permissionMode = (value: string | null | undefined): AgentExecution["permissionMode"] => {
  const parsed = automationPermissionModeSchema.safeParse(value);
  return parsed.success ? parsed.data : "accept-edits";
};
const environmentOf = (thread: { environmentId: string | null }): AutomationEnvironment => thread.environmentId ? { type: "reuse", environmentId: thread.environmentId } : { type: "project-default" };

export function createRoutines(bb: Pick<BbPluginApi, "sdk" | "log" | "pluginId">, deps: RoutineDeps) {
  const { store, bridge, publish, serial } = deps;
  const records = store.routines;
  const {
    isPaused, routinesHeld, pauseState, assertNotPaused, warnings,
    stopActiveThreads, enforceHold, reconcile, setPause, afterSectionChange,
  } = createRoutinePauseController(bb, deps);
  const { onSettled } = createRoutineSettler(bb, { store, bridge, publish });

  // ── Dispatch: recognise routine and check-back runs, bind fresh routine threads, enforce holds. ──
  function automationOrigin(ctx: MessageDispatchHookContext) {
    return ctx.originPluginId === AUTOMATIONS_PLUGIN_ID || ctx.thread.originPluginId === AUTOMATIONS_PLUGIN_ID;
  }
  const archiveLater = (threadId: string) => {
    // Archiving the refused run's thread lets BB settle its run (single-flight would otherwise block the next one).
    // The plugin may have reloaded by then; a stale handle throws synchronously.
    setTimeout(() => { try { void bb.sdk.threads.archive({ threadId }).catch((error) => bb.log.warn(`Could not archive refused routine run ${threadId}: ${errorText(error)}`)); } catch { /* reloaded */ } }, 0);
  };
  /**
   * Delete a refused check-back's automation after the dispatch hook returns: the automations plugin is
   * mid-send for it, so its RPC is never awaited from inside that send. A failed delete is harmless — the
   * row is already cancelled, so the automation is refused if it fires again.
   */
  const deleteAutomationLater = (row: CheckBackRow, why: string) => {
    setTimeout(() => {
      try {
        void bridge.delete({ projectId: row.projectId, automationId: row.automationId }).catch((error) => {
          if (!notFound(error)) bb.log.warn(`Could not delete check-back ${row.id} refused on a ${why} conversation: ${errorText(error)}`);
        });
      } catch { /* reloaded */ }
    }, 0);
  };
  type DispatchOutcome = {
    run: RoutineRunContext | null;
    decision: MessageDispatchHookDecision | null;
    laneDecision?: MessageDispatchHookDecision;
    /** Surviving row IDs after removing stale row(s) from a claimed group; triggers post-wait ungroup/reorder. */
    reconcileQueue?: string[];
    /** Reverts check-backs moved `pending -> firing` during this call if a later check in `message.dispatch` rejects. */
    revertCheckBacks?: () => void;
  };
  const reject = (message: string): DispatchOutcome => ({ run: null, decision: { action: "reject", message } });

  function withCheckBackLocks<T>(botIds: Iterable<string>, operation: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(botIds)].sort();
    const run = (index: number): Promise<T> =>
      index >= ordered.length ? operation() : serial(`check-back:${ordered[index]!}`, () => run(index + 1));
    return run(0);
  }
  async function listQueuedCheckBacks(threadId: string, automationId: string) {
    try {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId });
      return rows.filter((entry) => queuedAutomationId(entry) === automationId);
    } catch (error) {
      if (!notFound(error)) bb.log.warn(`Could not read queued messages for ${threadId}: ${errorText(error)}`);
      return null;
    }
  }
  /** Delete one queued row; true when gone (deleted or already absent), false on other errors. */
  async function deleteQueuedRow(threadId: string, queuedMessageId: string, reason: string): Promise<boolean> {
    try {
      await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId });
      return true;
    } catch (error) {
      if (notFound(error)) return true;
      bb.log.warn(`Could not delete queued check-back ${queuedMessageId} on ${threadId} (${reason}): ${errorText(error)}`);
      return false;
    }
  }
  async function removeQueuedCheckBack(threadId: string, automationId: string, reason: string) {
    const matches = await listQueuedCheckBacks(threadId, automationId);
    if (!matches?.length) return;
    for (const entry of matches) await deleteQueuedRow(threadId, entry.id, reason);
  }

  function holdRejection(thread: MessageDispatchHookContext["thread"], botId: string, routine: boolean, checkBack?: CheckBackRow): DispatchOutcome | null {
    const fresh = thread.originPluginId === AUTOMATIONS_PLUGIN_ID && !thread.parentThreadId;
    const bot = store.get(botId);
    if (!bot) {
      // A deleted bot's schedule that BB could not delete yet: never let it run as a plain automation.
      if (fresh && thread.status === "pending") archiveLater(thread.id);
      void cleanupOrphans().catch(() => {});
      return reject("This bot was deleted; its schedule is being removed.");
    }
    if (routine ? routinesHeld(botId, bot) : isPaused(botId, bot)) {
      if (fresh && thread.status === "pending") archiveLater(thread.id);
      if (checkBack && checkBack.status === "pending") records.checkBacks.setPausedByHold(checkBack.id, true);
      return reject(pausedMessage(bot.name));
    }
    return null;
  }
  function admitRoutine(ctx: MessageDispatchHookContext, routine: RoutineRow): DispatchOutcome {
    const refused = holdRejection(ctx.thread, routine.botId, true);
    if (refused) return refused;
    const { botId, automationId } = routine;
    const thread = ctx.thread;
    const fresh = thread.originPluginId === AUTOMATIONS_PLUGIN_ID && !thread.parentThreadId;
    if (fresh && store.owner(thread.id) === null) {
      try { store.bind(thread.id, botId); } catch (error) { bb.log.warn(`Could not bind routine run ${thread.id}: ${errorText(error)}`); }
      // This plugin owns the run's report push; BB's own push keeps errors and questions only.
      void bridge.setThreadLevel(thread.id, "input-only");
    }
    if (fresh) deps.onRoutineThread(thread.id, botId);
    const existing = records.runs.runningForThread(thread.id);
    if (existing?.automationId === automationId) return { run: { kind: "routine", botId, automationId, runKey: existing.runKey }, decision: null };
    // A targeted run joining a turn the person is in, or arriving on an unread thread, is never marked read.
    const wasUnread = !fresh && (ctx.attempt === "join-turn" || (thread.lastReadAt ?? 0) < thread.latestAttentionAt);
    const manual = records.runs.unattachedManual(automationId);
    let runKey: string;
    if (manual) { records.runs.attach(manual.runKey, thread.id, wasUnread); runKey = manual.runKey; }
    else { runKey = `rrun_${randomUUID().replaceAll("-", "")}`; records.runs.start({ runKey, automationId, botId, threadId: thread.id, manual: false, wasUnread }); }
    publish();
    return { run: { kind: "routine", botId, automationId, runKey }, decision: null };
  }

  /**
   * Admit one or more check-backs under the same per-bot lock as Cancel. Stale/cancelled queued rows
   * are deleted before returning so BB never records a `failed_exhausted` zombie row; in a grouped
   * dispatch with surviving live rows we return `wait` so BB requeues those rows cleanly instead of
   * marking `queuedMessages[0]` failed. Held dispatches (`lane.action !== "proceed"`) keep `pending`
   * so an earlier turn settling does not falsely finish a queued check-back.
   */
  async function admitCheckBacks(
    ctx: MessageDispatchHookContext,
    targets: readonly { queuedMessageId: string | null; row: CheckBackRow }[],
    decideLane?: () => Promise<MessageDispatchHookDecision>,
    pairedRoutine: RoutineRow | null = null,
  ): Promise<DispatchOutcome> {
    return withCheckBackLocks(targets.map((target) => target.row.botId), async () => {
      const partition = () => {
        const staleQueuedIds: string[] = [];
        let hasStaleInline = false;
        const liveById = new Map<string, CheckBackRow>();
        for (const target of targets) {
          const latest = records.checkBacks.get(target.row.id);
          if (!latest || (latest.status !== "pending" && latest.status !== "firing")) {
            if (target.queuedMessageId !== null) staleQueuedIds.push(target.queuedMessageId);
            else hasStaleInline = true;
          } else {
            liveById.set(latest.id, latest);
          }
        }
        return { staleQueuedIds, hasStaleInline, live: [...liveById.values()] };
      };
      const revertFiring = (ids: Iterable<string>) => {
        let reverted = false;
        for (const id of ids) reverted = records.checkBacks.setStatus(id, "pending", ["firing"]) || reverted;
        if (reverted) publish();
      };
      const handleStale = async (staleQueuedIds: readonly string[], live: readonly CheckBackRow[], message = "This check-back was cancelled."): Promise<DispatchOutcome> => {
        let allDeleted = true;
        for (const queuedMessageId of staleQueuedIds) {
          if (!(await deleteQueuedRow(ctx.thread.id, queuedMessageId, "stale admission"))) allDeleted = false;
        }
        const staleSet = new Set(staleQueuedIds);
        const survivingIds = ctx.queuedMessages.map((row) => row.id).filter((id) => !staleSet.has(id));
        if (survivingIds.length > 0) {
          revertFiring(live.map((entry) => entry.id));
          return {
            run: null,
            decision: { action: "wait", reason: REMOVING_CHECK_BACK_REASON, recheckAt: Date.now() + (allDeleted ? 1_100 : 15_000) },
            reconcileQueue: survivingIds,
          };
        }
        return reject(message);
      };
      const checkHolds = (live: readonly CheckBackRow[]): DispatchOutcome | null => {
        for (const entry of live) {
          const refused = holdRejection(ctx.thread, entry.botId, false, entry);
          if (refused) return refused;
        }
        const threadOwner = store.owner(ctx.thread.id);
        if (threadOwner && !live.some((entry) => entry.botId === threadOwner)) {
          const ownerBot = store.get(threadOwner);
          if (ownerBot && isPaused(threadOwner, ownerBot)) return reject(pausedMessage(ownerBot.name));
        }
        if (pairedRoutine) {
          const refused = holdRejection(ctx.thread, pairedRoutine.botId, true);
          if (refused) return refused;
        }
        return null;
      };

      // A follow-up never runs on a conversation that was archived or deleted (the archive raced the
      // trigger, or the automation outlived the archive): cancel it here, then drop it as stale.
      if (ctx.thread.archivedAt !== null || ctx.thread.deletedAt !== null) {
        const closed = ctx.thread.deletedAt !== null ? "deleted" : "archived";
        for (const target of targets) {
          const latest = records.checkBacks.get(target.row.id);
          if (!latest || !records.checkBacks.setStatus(latest.id, "cancelled", ["pending", "firing"])) continue;
          deleteAutomationLater(latest, closed);
        }
        publish();
        const closedNow = partition();
        return handleStale(closedNow.staleQueuedIds, closedNow.live, `This conversation is ${closed}; its check-back was cancelled.`);
      }
      const initial = partition();
      if (initial.staleQueuedIds.length > 0 || initial.hasStaleInline) {
        return handleStale(initial.staleQueuedIds, initial.live);
      }
      const initialHold = checkHolds(initial.live);
      if (initialHold) {
        if (ctx.queuedMessages.length > 0) revertFiring(initial.live.map((entry) => entry.id));
        return initialHold;
      }

      const laneDecision = decideLane ? await decideLane() : { action: "proceed" as const };

      // Re-read after awaiting decideLane(): onSettled, reconcile and setPause run outside check-back:<botId>.
      const fresh = partition();
      if (fresh.staleQueuedIds.length > 0 || fresh.hasStaleInline) {
        return handleStale(fresh.staleQueuedIds, fresh.live);
      }
      const freshHold = checkHolds(fresh.live);
      if (freshHold) {
        if (ctx.queuedMessages.length > 0 || laneDecision.action !== "proceed") revertFiring(fresh.live.map((entry) => entry.id));
        return freshHold;
      }
      if (laneDecision.action !== "proceed") {
        revertFiring(fresh.live.map((entry) => entry.id));
        return { run: null, decision: laneDecision };
      }

      const transitioned: string[] = [];
      for (const entry of fresh.live) {
        if (entry.status !== "pending") continue;
        if (!records.checkBacks.setStatus(entry.id, "firing", ["pending"])) {
          for (const id of transitioned) records.checkBacks.setStatus(id, "pending", ["firing"]);
          const retry = partition();
          if (retry.staleQueuedIds.length > 0 || retry.hasStaleInline) {
            return handleStale(retry.staleQueuedIds, retry.live);
          }
          const retryHold = checkHolds(retry.live);
          if (retryHold) return retryHold;
          return reject("This check-back was cancelled.");
        }
        transitioned.push(entry.id);
      }
      const revertCheckBacks = transitioned.length > 0 ? () => revertFiring(transitioned) : undefined;
      if (transitioned.length > 0) publish();
      if (pairedRoutine) {
        const routineOutcome = admitRoutine(ctx, pairedRoutine);
        if (routineOutcome.decision) { revertCheckBacks?.(); return routineOutcome; }
        return { ...routineOutcome, laneDecision, revertCheckBacks };
      }
      const first = fresh.live[0]!;
      return { run: { kind: "check_back", botId: first.botId, automationId: first.automationId, checkBackId: first.id }, decision: null, laneDecision, revertCheckBacks };
    });
  }

  /** Null for anything that is not a bot's routine or check-back. A decision means stop here. */
  async function onDispatch(ctx: MessageDispatchHookContext, decideLane?: () => Promise<MessageDispatchHookDecision>): Promise<DispatchOutcome> {
    if (ctx.queuedMessages.length > 0) {
      const queuedCheckBacks: { queuedMessageId: string; row: CheckBackRow }[] = [];
      let queuedRoutine: RoutineRow | null = null;
      for (const entry of ctx.queuedMessages) {
        const id = queuedAutomationId(entry);
        if (!id) continue;
        const foundRoutine = records.routines.get(id);
        if (foundRoutine) { queuedRoutine ??= foundRoutine; continue; }
        const foundCheckBack = records.checkBacks.byAutomation(id);
        if (foundCheckBack) queuedCheckBacks.push({ queuedMessageId: entry.id, row: foundCheckBack });
      }
      if (queuedCheckBacks.length > 0) return admitCheckBacks(ctx, queuedCheckBacks, decideLane, queuedRoutine);
      if (queuedRoutine) return admitRoutine(ctx, queuedRoutine);
      // Fresh routine thread retries may clear entry.originPluginId; never match check-backs from combined text.
      if (ctx.thread.originPluginId !== AUTOMATIONS_PLUGIN_ID) return { run: null, decision: null };
      const retryId = ctx.input.text.match(AUTOMATION_DUE_MARKER)?.[1] ?? firstAutomationId(ctx.input.blocks);
      const retryRoutine = retryId ? records.routines.get(retryId) : null;
      return retryRoutine ? admitRoutine(ctx, retryRoutine) : { run: null, decision: null };
    }
    const automationId = ctx.input.text.match(AUTOMATION_DUE_MARKER)?.[1] ?? firstAutomationId(ctx.input.blocks);
    if (!automationId || !automationOrigin(ctx)) return { run: null, decision: null };
    const routine = records.routines.get(automationId);
    if (routine) return admitRoutine(ctx, routine);
    const checkBackRow = records.checkBacks.byAutomation(automationId);
    if (!checkBackRow) return { run: null, decision: null };
    return admitCheckBacks(ctx, [{ queuedMessageId: null, row: checkBackRow }], decideLane);
  }

  /**
   * Reconcile a check-back row the moment BB commits it to a thread's queue: delete it if Cancel
   * won while enqueue was in flight, or revert `firing` -> `pending` if a core/plugin wait queued
   * it after our dispatch hook proceeded (verified against the live queue against out-of-order events).
   */
  async function onMessageQueued(entry: ThreadQueuedMessage) {
    const automationId = queuedAutomationId(entry);
    if (!automationId) return;
    const row = records.checkBacks.byAutomation(automationId);
    if (!row) return;
    await serial(`check-back:${row.botId}`, async () => {
      const latest = records.checkBacks.get(row.id);
      if (!latest || (latest.status !== "pending" && latest.status !== "firing")) {
        await deleteQueuedRow(entry.threadId, entry.id, "queued after cancel");
        return;
      }
      if (latest.status === "firing") {
        const queued = await listQueuedCheckBacks(entry.threadId, automationId);
        const current = queued?.find((item) => item.id === entry.id);
        if (current && current.state !== "claimed" && records.checkBacks.setStatus(latest.id, "pending", ["firing"])) {
          publish();
        }
      }
    });
  }

  // ── Agent tools ──
  async function routineNoUpdate(threadId: string, reason: string) {
    const row = records.runs.runningForThread(threadId);
    if (!row) throw new Error("routine_no_update is only for scheduled routine runs. In a normal conversation, just reply.");
    records.runs.noteNoUpdate(row.runKey, reason);
    return { ok: true, quiet: true, note: "Recorded. End your turn now with no other text: anything you write makes this run a report." };
  }

  async function checkBack(threadId: string, input: { when: string; note: string; condition?: string }) {
    const role = await deps.roleOf(threadId);
    if (!role) throw new Error("check_back is only available in a bot's own conversation.");
    if (role.kind !== "conversation") throw new Error(role.kind === "routine" ? "check_back is not available inside a routine run." : "check_back is only available in the bot's own conversation, not in a subagent.");
    if (records.runs.runningForThread(threadId)) throw new Error("check_back is not available inside a routine run.");
    if (records.checkBacks.firingForThread(threadId)) throw new Error("check_back is not available while a check-back is running. Reply to it instead; schedule a new one in a later turn if needed.");
    const bot = store.require(role.botId);
    assertNotPaused(bot.id);
    return serial(`check-back:${bot.id}`, async () => {
      const now = Date.now();
      const dueAt = resolveCheckBackTime(input.when, now);
      if (records.checkBacks.pendingCount("thread_id", threadId) >= CHECK_BACK_MAX_PER_THREAD) throw new Error(`This conversation already has ${CHECK_BACK_MAX_PER_THREAD} pending check-backs. Let one fire or ask Dhiyaan to cancel one.`);
      if (records.checkBacks.pendingCount("bot_id", bot.id) >= CHECK_BACK_MAX_PER_BOT) throw new Error(`${bot.name} already has ${CHECK_BACK_MAX_PER_BOT} pending check-backs.`);
      const thread = await bb.sdk.threads.get({ threadId });
      const options = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
      const model = options?.model || bot.launchPreset?.execution?.model;
      if (!model) throw new Error("This conversation has no model yet; send a message first.");
      const id = `cb_${randomUUID().replaceAll("-", "")}`;
      const automation = await bridge.create({
        projectId: thread.projectId, name: `${bot.name} · check back: ${input.note}`.slice(0, 200), enabled: true,
        trigger: { triggerType: "once", runAt: dueAt },
        execution: {
          mode: "agent", prompt: checkBackPrompt(input.note, input.condition, now, dueAt), providerId: thread.providerId, model,
          reasoningLevel: options?.reasoningLevel ?? "medium", ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}),
          permissionMode: permissionMode(options?.permissionMode), environment: environmentOf(thread), targetThreadId: threadId,
        },
        origin: "agent", createdByThreadId: threadId,
      });
      try {
        records.checkBacks.insert({ id, automationId: automation.id, botId: bot.id, threadId, projectId: thread.projectId, dueAt, note: input.note, condition: input.condition ?? null, createdAt: now });
      } catch (error) {
        await bridge.delete({ projectId: thread.projectId, automationId: automation.id }).catch(() => {});
        throw error;
      }
      publish();
      return { scheduled: true, id, dueAt: new Date(dueAt).toISOString(), note: input.note, tell: "Tell Dhiyaan in one line when you will check back. A small line under your reply shows it, with Cancel." };
    });
  }

  // ── Routines tab ──
  /** What BB 0.51.0 runs a targeted send with: the target thread's own provider and execution defaults. */
  async function conversationExecution(threadId: string): Promise<RoutineExecution & { thread: { projectId: string; environmentId: string | null } }> {
    const [thread, options] = await Promise.all([bb.sdk.threads.get({ threadId }), bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null)]);
    const model = options?.model;
    if (!model) throw new Error("The bot's conversation has no model yet. Send it a message first, or run this routine in a fresh thread.");
    return { providerId: thread.providerId, model, reasoningLevel: options?.reasoningLevel ?? "medium", ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}), permissionMode: permissionMode(options?.permissionMode), thread };
  }
  async function routineDefaults(bot: BotMetadata, mainThreadId: string | null): Promise<RoutineExecution | null> {
    const preset = bot.launchPreset?.execution;
    if (preset?.providerId && preset.model) return { providerId: preset.providerId, model: preset.model, reasoningLevel: preset.reasoningLevel, ...(preset.serviceTier ? { serviceTier: preset.serviceTier } : {}), permissionMode: preset.permissionMode ?? "accept-edits" };
    if (!mainThreadId) return null;
    try { const { thread: _thread, ...execution } = await conversationExecution(mainThreadId); return execution; } catch { return null; }
  }

  function view(row: RoutineRow, automation: Automation | { problem: string; name: string } | null, problem: string | null = null): RoutineView {
    const last = records.runs.forAutomation(row.automationId, 1)[0] ?? null;
    const lastRun = last ? { status: last.status, at: last.finishedAt ?? last.startedAt, manual: last.manual, threadId: last.threadId, summary: last.summary } : null;
    if (!automation || "problem" in automation) {
      return { automationId: row.automationId, name: automation?.name ?? "Unavailable routine", prompt: "", enabled: false, pausedByHold: row.pausedByHold, quietEnabled: row.quietEnabled, trigger: null, target: "fresh", projectId: row.projectId, targetThreadId: null, execution: null, nextRunAt: null, lastRun, lastError: null, problem: problem ?? (automation && "problem" in automation ? automation.problem : "unavailable"), revision: 0 };
    }
    const execution = automation.execution.mode === "agent" ? automation.execution : null;
    const target: RoutineTarget = execution?.targetThreadId ? "main" : "fresh";
    const parsedMode = execution ? automationPermissionModeSchema.safeParse(execution.permissionMode) : null;
    return {
      automationId: row.automationId, name: automation.name, prompt: stripQuietFooter(execution?.prompt ?? ""),
      enabled: automation.enabled, pausedByHold: row.pausedByHold, quietEnabled: row.quietEnabled,
      trigger: automation.trigger, target, projectId: automation.projectId, targetThreadId: execution?.targetThreadId ?? null,
      // A conversation routine runs with the conversation's own harness and model (BB ignores the stored one).
      execution: execution && target === "fresh" && parsedMode?.success ? { providerId: execution.providerId, model: execution.model, reasoningLevel: execution.reasoningLevel ?? "medium", ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}), permissionMode: parsedMode.data } : null,
      nextRunAt: automation.nextRunAt, lastRun, lastError: automation.lastError, problem: execution ? null : "script", revision: automation.updatedAt,
    };
  }

  async function listRoutines(botId: string) {
    const bot = store.require(botId);
    const mainThreadId = await deps.mainConversation(botId).catch(() => null);
    const status = await bridge.availability(true);
    const defaults = await routineDefaults(bot, mainThreadId);
    if (status.available) await retargetMain(botId).catch((error) => bb.log.warn(`Could not retarget ${botId}'s routines: ${errorText(error)}`));
    const rows = records.routines.forBot(botId);
    if (!status.available) return { available: false, reason: status.reason, routines: rows.map((row) => view(row, null, "automations-unavailable")), mainThreadId, defaults };
    const entries = await mapConcurrent(rows, 8, async (row): Promise<RoutineView | null> => {
      try {
        const automation = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
        return view(row, isProblem(automation) ? { name: automation.name, problem: automation.problem } : automation);
      } catch (error) {
        // Deleted in BB's Automations panel: forget it here too.
        if (notFound(error)) { records.routines.delete(row.automationId); return null; }
        return view(row, null, errorText(error));
      }
    });
    const routines = entries.filter((entry): entry is RoutineView => entry !== null);
    return { available: true, reason: null, routines, mainThreadId, defaults };
  }

  type RoutineInput = { botId: string; name: string; prompt: string; trigger: RoutineTrigger; target: RoutineTarget; projectId?: string; execution?: RoutineExecution; quietEnabled: boolean };
  async function executionFor(bot: BotMetadata, input: RoutineInput): Promise<{ projectId: string; execution: AgentExecution }> {
    const prompt = withQuietFooter(input.prompt.trim(), input.quietEnabled);
    if (input.target === "main") {
      const threadId = await deps.mainConversation(bot.id);
      if (!threadId) throw new Error(`${bot.name} has no conversation yet. Start one, or run this routine in a fresh thread.`);
      const { thread, ...execution } = await conversationExecution(threadId);
      return { projectId: thread.projectId, execution: { mode: "agent", prompt, ...execution, environment: environmentOf(thread), targetThreadId: threadId } };
    }
    if (!input.execution) throw new Error("Choose a model for the routine.");
    const base = { mode: "agent" as const, prompt, providerId: input.execution.providerId, model: input.execution.model, reasoningLevel: input.execution.reasoningLevel, ...(input.execution.serviceTier ? { serviceTier: input.execution.serviceTier } : {}), permissionMode: input.execution.permissionMode };
    const personal = await deps.personalProjectId();
    const projectId = input.projectId ?? personal;
    if (projectId !== personal && !bot.linkedProjectIds.includes(projectId)) throw new Error("Choose a project this bot is linked to, or Personal.");
    const environment: AutomationEnvironment = projectId === personal ? { type: "host", hostId: bot.hostId, workspace: { type: "personal" } } : { type: "project-default" };
    return { projectId, execution: { ...base, environment } };
  }

  function requireRoutine(botId: string, automationId: string) {
    const row = records.routines.get(automationId);
    if (!row || row.botId !== botId) throw new Error("This routine no longer belongs to the bot. Refresh the Routines tab.");
    return row;
  }

  /** Replace an automation in another project (BB cannot move one), keeping its on/off state and hold mark. */
  async function moveRoutine(row: RoutineRow, projectId: string, next: { name: string; trigger: RoutineTrigger; execution: AgentExecution }, quietEnabled: boolean, enabled: boolean) {
    const created = await bridge.create({ projectId, name: next.name, enabled, trigger: next.trigger, execution: next.execution, origin: "human" });
    records.routines.insert({ automationId: created.id, botId: row.botId, projectId, quietEnabled, pausedByHold: row.pausedByHold });
    await bridge.delete({ projectId: row.projectId, automationId: row.automationId }).catch((error) => bb.log.warn(`Could not delete replaced routine ${row.automationId}: ${errorText(error)}`));
    records.routines.delete(row.automationId);
    return created;
  }

  async function createRoutine(input: RoutineInput) {
    return serial(HOLDS, async () => {
      const bot = store.require(input.botId);
      const { projectId, execution } = await executionFor(bot, input);
      const held = routinesHeld(bot.id, bot);
      const automation = await bridge.create({ projectId, name: input.name, enabled: !held, trigger: input.trigger, execution, origin: "human" });
      records.routines.insert({ automationId: automation.id, botId: bot.id, projectId, quietEnabled: input.quietEnabled, pausedByHold: held });
      publish();
      return view(records.routines.get(automation.id)!, automation);
    });
  }

  async function updateRoutine(input: RoutineInput & { automationId: string; expectedRevision: number }) {
    return serial(HOLDS, async () => {
      const bot = store.require(input.botId);
      const row = requireRoutine(bot.id, input.automationId);
      // Optimistic concurrency: an edit made from a stale copy is refused, never applied over a newer one.
      const existing = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
      if (isProblem(existing)) throw new Error("BB cannot read this routine any more. Delete it and create it again.");
      if (existing.updatedAt !== input.expectedRevision) throw new Error("This routine changed since you opened it. Close the editor and open it again.");
      const { projectId, execution } = await executionFor(bot, input);
      if (projectId !== row.projectId) {
        const created = await moveRoutine(row, projectId, { name: input.name, trigger: input.trigger, execution }, input.quietEnabled, existing.enabled);
        publish();
        return view(records.routines.get(created.id)!, created);
      }
      const automation = await bridge.update({ projectId, automationId: row.automationId, name: input.name, trigger: input.trigger, execution });
      records.routines.setQuiet(row.automationId, input.quietEnabled);
      publish();
      return view(records.routines.get(row.automationId)!, automation);
    });
  }

  /** An automation's stored agent execution, re-checked into BB's strict input shape. */
  function agentExecution(value: Extract<Automation["execution"], { mode: "agent" }>, prompt: string): AgentExecution {
    return {
      mode: "agent", prompt, providerId: value.providerId, model: value.model, reasoningLevel: value.reasoningLevel ?? "medium",
      ...(value.serviceTier ? { serviceTier: value.serviceTier } : {}), permissionMode: permissionMode(value.permissionMode),
      environment: automationEnvironmentSchema.parse(value.environment), ...(value.targetThreadId ? { targetThreadId: value.targetThreadId } : {}),
    };
  }

  /** The Quiet toggle alone: rewrites only the prompt's quiet footer, never the rest of the routine. */
  async function setRoutineQuiet(botId: string, automationId: string, quietEnabled: boolean) {
    return serial(HOLDS, async () => {
      const row = requireRoutine(botId, automationId);
      const automation = await bridge.get({ projectId: row.projectId, automationId });
      if (isProblem(automation) || automation.execution.mode !== "agent") throw new Error("BB cannot read this routine any more.");
      const updated = await bridge.update({ projectId: row.projectId, automationId, execution: agentExecution(automation.execution, withQuietFooter(automation.execution.prompt, quietEnabled)) });
      records.routines.setQuiet(automationId, quietEnabled);
      publish();
      return view(records.routines.get(automationId)!, updated);
    });
  }

  async function deleteRoutine(botId: string, automationId: string) {
    return serial(HOLDS, async () => {
      const row = requireRoutine(botId, automationId);
      try { await bridge.delete({ projectId: row.projectId, automationId }); } catch (error) { if (!notFound(error)) throw error; }
      records.routines.delete(automationId);
      publish();
      return { ok: true as const };
    });
  }

  async function setRoutineEnabled(botId: string, automationId: string, enabled: boolean) {
    return serial(HOLDS, async () => {
      const row = requireRoutine(botId, automationId);
      const bot = store.require(botId);
      if (enabled && routinesHeld(botId, bot)) throw new Error(isPaused(botId, bot) ? `${bot.name} is paused. Resume the bot to turn its routines back on.` : `${bot.name}'s routines are paused. Resume routines first.`);
      const automation = enabled ? await bridge.resume({ projectId: row.projectId, automationId }) : await bridge.pause({ projectId: row.projectId, automationId });
      // Turning a held routine off by hand makes it the person's pause: Resume will leave it off.
      if (row.pausedByHold) records.routines.setPausedByHold(automationId, false);
      publish();
      return view(records.routines.get(automationId)!, automation);
    });
  }

  async function runNow(botId: string, automationId: string) {
    return serial(HOLDS, async () => {
      const row = requireRoutine(botId, automationId);
      const bot = store.require(botId);
      if (isPaused(botId, bot)) throw new Error(pausedMessage(bot.name));
      const runKey = `rrun_${randomUUID().replaceAll("-", "")}`;
      const startedAt = Date.now();
      // Recorded before BB starts it, so the dispatch finds a manual run waiting for its thread.
      records.runs.start({ runKey, automationId, botId, threadId: null, manual: true, startedAt });
      let run;
      try {
        ({ run } = await bridge.run({ projectId: row.projectId, automationId, idempotencyKey: runKey }));
      } catch (error) {
        records.runs.finish(runKey, { status: "failed", quiet: false, summary: excerpt(errorText(error)) });
        throw error;
      }
      // BB runs one at a time per automation: it answered with the run already going, so this one never starts.
      if (run.trigger !== "manual" || run.startedAt < startedAt - 1_000) {
        records.runs.delete(runKey);
        publish();
        return { runKey: (run.threadId ? records.runs.runningForThread(run.threadId)?.runKey : undefined) ?? runKey, joined: true };
      }
      publish();
      return { runKey, joined: false };
    });
  }

  function runs(botId: string, automationId: string, limit = 20): { runs: RoutineRunView[] } {
    requireRoutine(botId, automationId);
    return { runs: records.runs.forAutomation(automationId, limit).map(({ runKey, status, quiet, manual, threadId, summary, startedAt, finishedAt }) => ({ runKey, status, quiet, manual, threadId, summary, startedAt, finishedAt })) };
  }

  async function retargetMainUnlocked(botId: string, knownMain?: string | null, shouldPublish = true) {
    const rows = records.routines.forBot(botId);
    if (!rows.length) return 0;
    const main = knownMain !== undefined ? knownMain : await deps.mainConversation(botId);
    if (!main) return 0;
    const automations = await mapConcurrent(rows, 8, (row) =>
      bridge.get({ projectId: row.projectId, automationId: row.automationId }).catch(() => null),
    );
    const drifted: { row: RoutineRow; name: string; trigger: NonNullable<Parameters<typeof moveRoutine>[2]["trigger"]>; enabled: boolean; prompt: string }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const automation = automations[i];
      if (!automation || isProblem(automation) || automation.execution.mode !== "agent" || !automation.execution.targetThreadId || automation.execution.targetThreadId === main) continue;
      drifted.push({ row, name: automation.name, trigger: automation.trigger, enabled: automation.enabled, prompt: automation.execution.prompt });
    }
    if (!drifted.length) return 0;
    const { thread, ...defaults } = await conversationExecution(main);
    await mapConcurrent(drifted, 6, async ({ row, name, trigger, enabled, prompt }) => {
      const execution: AgentExecution = { mode: "agent", prompt, ...defaults, environment: environmentOf(thread), targetThreadId: main };
      if (thread.projectId !== row.projectId) await moveRoutine(row, thread.projectId, { name, trigger, execution }, row.quietEnabled, enabled);
      else await bridge.update({ projectId: row.projectId, automationId: row.automationId, execution });
    });
    if (shouldPublish) publish();
    return drifted.length;
  }

  /**
   * After a harness switch the bot's conversation is a new thread: point every conversation routine at
   * it, with that thread's environment, provider and model (what BB will run the targeted send with).
   */
  async function retargetMain(botId: string, knownMain?: string | null) {
    return serial(HOLDS, () => retargetMainUnlocked(botId, knownMain, true));
  }

  const checkBackView = (row: CheckBackRow): CheckBackView => ({ id: row.id, botId: row.botId, threadId: row.threadId, messageId: row.messageId, dueAt: row.dueAt, note: row.note, status: row.status, finishedAt: row.finishedAt });
  const listCheckBacks = (threadId: string) => ({ checkBacks: records.checkBacks.forThread(threadId).map(checkBackView) });
  type CancelOutcome = "cancelled" | "kept" | "running" | "unchanged" | "missing";
  /**
   * Cancel one check-back. The caller holds `check-back:<botId>`, the lock admission takes too.
   * `untilDeleted` (a closed conversation): the row stays pending until BB deletes its automation, so the
   * sweep retries a failed delete instead of leaving it armed; admission refuses it meanwhile.
   */
  async function cancelHeld(id: string, why: string, { untilDeleted = false } = {}): Promise<{ outcome: CancelOutcome; view: CheckBackView | null }> {
    const latest = records.checkBacks.get(id);
    if (!latest) return { outcome: "missing", view: null };
    if (latest.status === "firing") {
      // Core/plugin waits can queue a check-back after our dispatch hook proceeded; if its row is
      // still sitting un-claimed in the queue before message.queued reverts it, it is not running yet.
      const queued = await listQueuedCheckBacks(latest.threadId, latest.automationId);
      const waitingInQueue = queued !== null && queued.length > 0 && queued.every((entry) => entry.state !== "claimed");
      if (!waitingInQueue) return { outcome: "running", view: checkBackView(latest) };
    } else if (latest.status === "cancelled") {
      // Idempotent retry: clean up any queued/failed_exhausted row left behind by a prior transient error.
      await removeQueuedCheckBack(latest.threadId, latest.automationId, `${why} retry`);
      return { outcome: "unchanged", view: checkBackView(latest) };
    } else if (latest.status !== "pending") {
      return { outcome: "unchanged", view: checkBackView(latest) };
    }
    if (untilDeleted) {
      try { await bridge.delete({ projectId: latest.projectId, automationId: latest.automationId }); } catch (error) {
        if (!notFound(error)) {
          bb.log.warn(`Could not delete check-back ${id} on a ${why}: ${error instanceof AutomationsUnavailableError ? error.reason : errorText(error)}. The sweep retries; it is refused if it fires.`);
          return { outcome: "kept", view: checkBackView(latest) };
        }
      }
      records.checkBacks.setStatus(id, "cancelled", [latest.status]);
      publish();
    } else {
      // Cancelled first, so a dispatch BB already claimed is refused even if the deletes below fail.
      records.checkBacks.setStatus(id, "cancelled", [latest.status]);
      publish();
      try { await bridge.delete({ projectId: latest.projectId, automationId: latest.automationId }); } catch (error) {
        if (!notFound(error)) bb.log.warn(`Could not delete cancelled check-back ${id}: ${errorText(error)}. It is refused if it fires.`);
      }
    }
    await removeQueuedCheckBack(latest.threadId, latest.automationId, why);
    return { outcome: "cancelled", view: checkBackView(records.checkBacks.get(id) ?? { ...latest, status: "cancelled", finishedAt: Date.now() }) };
  }
  async function cancelCheckBack(id: string) {
    const row = records.checkBacks.get(id);
    if (!row) throw new Error("This check-back no longer exists.");
    return serial(`check-back:${row.botId}`, async () => {
      const { outcome, view: result } = await cancelHeld(id, "cancel");
      if (outcome === "missing" || !result) throw new Error("This check-back no longer exists.");
      if (outcome === "running") throw new Error("This check-back is running now.");
      return result;
    });
  }

  /**
   * An archived or deleted conversation keeps no follow-ups: cancel every open check-back on it, whichever
   * bot scheduled it, each under its bot's lock. A firing one that is really running is left to
   * `experimental_thread.settled` (BB settles the turn as archived/deleted); a deleted bot's are left to
   * cleanupOrphans. One failure never stops the rest.
   */
  async function cancelForClosedThread(threadId: string, why: "archived" | "deleted") {
    let cancelled = 0;
    for (const row of records.checkBacks.forThread(threadId)) {
      if ((row.status !== "pending" && row.status !== "firing") || !store.get(row.botId)) continue;
      try {
        const { outcome } = await serial(`check-back:${row.botId}`, () => cancelHeld(row.id, `${why} conversation`, { untilDeleted: true }));
        if (outcome === "cancelled") cancelled++;
      } catch (error) {
        bb.log.warn(`Could not cancel check-back ${row.id} on ${why} thread ${threadId}: ${errorText(error)}`);
      }
    }
    return cancelled;
  }

  /**
   * Self-heal check-backs left pending on a conversation that was archived or deleted while this plugin
   * missed the event (it was off, or the cancel failed). Only a confirmed answer counts: BB returns the
   * thread with archivedAt/deletedAt set, or a 404. Any other lookup error leaves the check-back alone.
   */
  async function cancelOnClosedThreads() {
    const threadIds = [...new Set(records.checkBacks.pendingAll().map((row) => row.threadId))];
    if (!threadIds.length) return 0;
    const closed = await mapConcurrent(threadIds, 6, async (threadId): Promise<"archived" | "deleted" | null> => {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        return thread.deletedAt !== null ? "deleted" : thread.archivedAt !== null ? "archived" : null;
      } catch (error) {
        if (isNotFound(error)) return "deleted";
        bb.log.warn(`Could not check whether ${threadId} is archived; its check-backs stay pending: ${errorText(error)}`);
        return null;
      }
    });
    let cancelled = 0;
    for (let i = 0; i < threadIds.length; i++) {
      const why = closed[i];
      if (why) cancelled += await cancelForClosedThread(threadIds[i]!, why);
    }
    return cancelled;
  }

  /**
   * Before a bot is deleted: remove its schedules from BB so nothing fires for a bot that is gone. The
   * ones BB could not delete (Automations off) are returned and stay recorded until cleanupOrphans does.
   */
  async function forgetBot(botId: string) {
    const targets = [
      ...records.routines.forBot(botId).map((row) => ({ projectId: row.projectId, automationId: row.automationId })),
      ...records.checkBacks.openForBot(botId).map((row) => ({ projectId: row.projectId, automationId: row.automationId })),
    ];
    const failed: string[] = [];
    for (const target of targets) {
      try { await bridge.delete(target); } catch (error) {
        if (notFound(error)) continue;
        failed.push(target.automationId);
        bb.log.warn(`Deleting bot ${botId}: could not delete automation ${target.automationId} yet (${error instanceof AutomationsUnavailableError ? error.reason : errorText(error)}); it is refused if it fires and deleted once BB Automations is back.`);
      }
    }
    return { deleted: targets.length - failed.length, failed };
  }

  /**
   * Delete the schedules of deleted bots that BB could not delete at the time, then cancel check-backs
   * left pending on archived or deleted conversations. Runs at start and every 10 minutes.
   */
  async function cleanupOrphans() {
    const routines = records.routines.orphans();
    const checkBacks = records.checkBacks.orphans();
    const pending = records.checkBacks.pendingAll().length > 0;
    if (!routines.length && !checkBacks.length && !pending) return 0;
    // Deletes would fail with Automations off; everything here waits for the next sweep instead.
    if (!(await bridge.availability(true)).available) return 0;
    let removed = 0;
    for (const row of routines) {
      try { await bridge.delete({ projectId: row.projectId, automationId: row.automationId }); } catch (error) { if (!notFound(error)) continue; }
      records.routines.delete(row.automationId); removed++;
    }
    for (const row of checkBacks) {
      try { await bridge.delete({ projectId: row.projectId, automationId: row.automationId }); } catch (error) { if (!notFound(error)) continue; }
      records.checkBacks.delete(row.id); removed++;
    }
    return removed + await cancelOnClosedThreads();
  }

  /** The periodic sweep: orphans first, then holds and conversation routines that drifted. */
  async function sweep() {
    await cleanupOrphans();
    const allRoutines = records.routines.all();
    const hasPendingCheckBacks = records.checkBacks.pendingAll().length > 0;
    if (!allRoutines.length && !hasPendingCheckBacks) return;
    if (!(await bridge.availability()).available) return;
    await serial(HOLDS, () => reconcile());
    await serial(HOLDS, async () => {
      const currentBotsWithRoutines = [...new Set(records.routines.all().map((row) => row.botId))];
      if (!currentBotsWithRoutines.length) return;
      const knownBots = new Set(store.list().map((bot) => bot.id));
      const activeBotIds = currentBotsWithRoutines.filter((id) => knownBots.has(id));
      if (!activeBotIds.length) return;
      const mains = deps.allMainConversations ? await deps.allMainConversations().catch(() => null) : null;
      const counts = await mapConcurrent(activeBotIds, 6, (botId) => {
        const knownMain = mains ? (mains.get(botId) ?? null) : undefined;
        return retargetMainUnlocked(botId, knownMain, false).catch((error) => {
          bb.log.warn(`Could not retarget ${botId}'s routines: ${errorText(error)}`);
          return 0;
        });
      });
      if (counts.some((count) => count > 0)) publish();
    });
  }

  /** Whether a thread is a fresh routine run's own thread (not a conversation a routine targets). */
  function routineThreadBot(thread: { id: string; originPluginId: string | null }) {
    if (thread.originPluginId !== AUTOMATIONS_PLUGIN_ID) return null;
    const row = records.runs.runningForThread(thread.id) ?? records.runs.forThreadAny(thread.id);
    return row?.botId ?? null;
  }

  return {
    isPaused, routinesHeld, pauseState, assertNotPaused, setPause, afterSectionChange, reconcile, stopActiveThreads, enforceHold, warnings,
    onDispatch, onMessageQueued, onSettled, routineNoUpdate, checkBack,
    listRoutines, createRoutine, updateRoutine, setRoutineQuiet, deleteRoutine, setRoutineEnabled, runNow, runs, retargetMain,
    listCheckBacks, cancelCheckBack, cancelForClosedThread, forgetBot, cleanupOrphans, sweep, routineThreadBot,
  };
}
export type Routines = ReturnType<typeof createRoutines>;
