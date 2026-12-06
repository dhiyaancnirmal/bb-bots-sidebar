// GrokBots v2 Wave 3: bot routines, check_back follow-ups and pause holds, all scheduled by BB's own
// automations plugin (lib/automations-bridge.ts). This plugin registers no timer of its own: it records
// which automations belong to which bot, recognises their runs when they dispatch, decides at settle
// whether a run was quiet, and turns schedules off and on for pause holds.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision, PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import type { BotMetadata, CheckBackView, PauseScope, PauseState, RoutineExecution, RoutineRunView, RoutineTarget, RoutineTrigger, RoutineView } from "../contract";
import type { BotStore } from "./bot-store";
import { ALL_TARGET, type CheckBackRow, type RoutineRow, type RoutineRunRow } from "./routine-store";
import { AUTOMATION_DUE_MARKER, AUTOMATIONS_PLUGIN_ID, AutomationsUnavailableError, isProblem, type AgentExecution, type Automation, type AutomationEnvironment, type AutomationsBridge } from "./automations-bridge";
import { CHECK_BACK_MAX_PER_BOT, CHECK_BACK_MAX_PER_THREAD, checkBackPrompt, isQuietRun, LAST_DAY_LINE, resolveCheckBackTime, stripQuietFooter, withQuietFooter } from "./routines";

export type BotRoleKind = "conversation" | "agent" | "routine";
export type RoutineRunContext = { kind: "routine"; botId: string; automationId: string; runKey: string } | { kind: "check_back"; botId: string; automationId: string; checkBackId: string };

export interface RoutineDeps {
  store: BotStore;
  bridge: AutomationsBridge;
  publish: () => void;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  /** The bot's conversation (its newest segment), or null before its first one. */
  mainConversation: (botId: string) => Promise<string | null>;
  personalProjectId: () => Promise<string>;
  roleOf: (threadId: string) => Promise<{ botId: string; kind: BotRoleKind } | null>;
  /** Called when a routine's own fresh thread joins its bot, before its configuration is read. */
  onRoutineThread: (threadId: string, botId: string) => void;
}

export const pausedMessage = (name: string) => `${name} is paused. Resume it from the sidebar to send messages.`;
const PERMISSION_MODES = new Set(["accept-edits", "auto", "full"]);
const excerpt = (text: string | null | undefined, length = 180) => {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean ? (clean.length > length ? `${clean.slice(0, length - 1)}…` : clean) : null;
};
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const notFound = (error: unknown) => /not found/i.test(errorText(error));

export function createRoutines(bb: Pick<BbPluginApi, "sdk" | "log" | "pluginId">, deps: RoutineDeps) {
  const { store, bridge, publish, serial } = deps;
  const records = store.routines;

  // ── Pause holds ──
  function isPaused(botId: string, bot: BotMetadata | null = store.get(botId)) {
    if (records.holds.has("all", ALL_TARGET) || records.holds.has("bot", botId)) return true;
    return Boolean(bot?.sectionId && records.holds.has("section", bot.sectionId));
  }
  const routinesHeld = (botId: string, bot: BotMetadata | null = store.get(botId)) => isPaused(botId, bot) || records.holds.has("routines", botId);
  function pauseState(): PauseState {
    const bots = store.list();
    return {
      holds: records.holds.list().map(({ kind, targetId, pausedAt }) => ({ kind, targetId, pausedAt })),
      pausedBotIds: bots.filter((bot) => isPaused(bot.id, bot)).map((bot) => bot.id),
      routinesPausedBotIds: bots.filter((bot) => routinesHeld(bot.id, bot)).map((bot) => bot.id),
    };
  }
  function assertNotPaused(botId: string) {
    const bot = store.get(botId);
    if (bot && isPaused(botId, bot)) throw new Error(pausedMessage(bot.name));
  }

  /** Stop every running thread bound to the bot: its conversation, routine runs and other threads. */
  async function stopActiveThreads(botId: string) {
    const ids = store.bindings().filter((binding) => binding.botId === botId).map((binding) => binding.threadId);
    let stopped = 0;
    for (let offset = 0; offset < ids.length; offset += 200) {
      const page = ids.slice(offset, offset + 200);
      let threads: { id: string; status: string }[] = [];
      try { threads = await bb.sdk.threads.list({ threadIds: page, includeHidden: true, limit: page.length }); } catch (error) {
        bb.log.warn(`Pause: could not list ${botId}'s threads: ${errorText(error)}`);
        continue;
      }
      for (const thread of threads) {
        if (thread.status !== "active" && thread.status !== "starting") continue;
        try { await bb.sdk.threads.stop({ threadId: thread.id }); stopped++; } catch (error) { bb.log.warn(`Pause: could not stop ${thread.id}: ${errorText(error)}`); }
      }
    }
    return stopped;
  }

  /**
   * Bring every schedule in line with the holds. A held routine that is on is paused and marked
   * paused_by_hold; a routine marked paused_by_hold whose bot is no longer held is resumed and unmarked.
   * A routine the person turned off is never marked, so no resume turns it on. Check-backs follow the
   * bot's pause (not Pause routines), and one that came due while held is moved a little past now.
   */
  async function reconcile(botIds?: readonly string[]) {
    const status = await bridge.availability();
    if (!status.available) return { changed: 0, skipped: status.reason };
    const scope = botIds ? new Set(botIds) : null;
    let changed = 0;
    for (const row of records.routines.all()) {
      if (scope && !scope.has(row.botId)) continue;
      const held = routinesHeld(row.botId);
      // Neither held nor marked: the person's own on/off state, never touched. Held and marked is still
      // read, so a routine turned back on in BB's panel during the hold is paused again.
      if (!held && !row.pausedByHold) continue;
      try {
        const automation = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
        if (isProblem(automation)) continue;
        if (held && automation.enabled) {
          await bridge.pause({ projectId: row.projectId, automationId: row.automationId });
          records.routines.setPausedByHold(row.automationId, true); changed++;
        } else if (!held && row.pausedByHold) {
          if (!automation.enabled) await bridge.resume({ projectId: row.projectId, automationId: row.automationId });
          records.routines.setPausedByHold(row.automationId, false); changed++;
        }
      } catch (error) {
        if (notFound(error)) { records.routines.delete(row.automationId); changed++; continue; }
        bb.log.warn(`Pause: could not update routine ${row.automationId}: ${errorText(error)}`);
      }
    }
    for (const bot of store.list()) {
      if (scope && !scope.has(bot.id)) continue;
      const held = isPaused(bot.id, bot);
      for (const row of records.checkBacks.pendingForBot(bot.id)) {
        if (held === row.pausedByHold) continue;
        try {
          if (held) {
            await bridge.pause({ projectId: row.projectId, automationId: row.automationId });
            records.checkBacks.setPausedByHold(row.id, true);
          } else {
            if (row.dueAt <= Date.now() + 30_000) {
              const runAt = Date.now() + 2 * 60_000;
              await bridge.update({ projectId: row.projectId, automationId: row.automationId, trigger: { triggerType: "once", runAt } });
              records.checkBacks.setDueAt(row.id, runAt);
            }
            await bridge.resume({ projectId: row.projectId, automationId: row.automationId });
            records.checkBacks.setPausedByHold(row.id, false);
          }
          changed++;
        } catch (error) {
          if (notFound(error)) { records.checkBacks.setStatus(row.id, "cancelled"); changed++; continue; }
          bb.log.warn(`Pause: could not update check-back ${row.id}: ${errorText(error)}`);
        }
      }
    }
    return { changed, skipped: null };
  }

  async function setPause(scope: PauseScope, targetId: string | null, paused: boolean): Promise<PauseState> {
    return serial("pause", async () => {
      const target = scope === "all" ? ALL_TARGET : targetId;
      if (!target) throw new Error("Choose what to pause.");
      if (scope === "bot" || scope === "routines") store.require(target);
      if (scope === "section" && !store.sections().some((section) => section.id === target)) throw new Error("Section no longer exists");
      const before = new Set(store.list().filter((bot) => isPaused(bot.id, bot)).map((bot) => bot.id));
      // The hold is written first, so a send that races the stops below is already refused at dispatch.
      if (paused) records.holds.add(scope, target); else records.holds.remove(scope, target);
      publish();
      const newlyPaused = store.list().filter((bot) => isPaused(bot.id, bot) && !before.has(bot.id));
      for (const bot of newlyPaused) await stopActiveThreads(bot.id);
      await reconcile();
      publish();
      return pauseState();
    });
  }

  /** A bot moved into (or out of) a section: its holds may have changed. */
  async function afterSectionChange(botIds: readonly string[], before: ReadonlySet<string>) {
    const newlyPaused = botIds.filter((botId) => isPaused(botId) && !before.has(botId));
    for (const botId of newlyPaused) await stopActiveThreads(botId);
    if (botIds.length) await reconcile(botIds);
  }

  // ── Dispatch: recognise routine and check-back runs, bind fresh routine threads, enforce holds. ──
  function automationOrigin(ctx: MessageDispatchHookContext) {
    return ctx.originPluginId === AUTOMATIONS_PLUGIN_ID || ctx.thread.originPluginId === AUTOMATIONS_PLUGIN_ID
      || ctx.queuedMessages.some((message) => (message as { originPluginId?: string | null }).originPluginId === AUTOMATIONS_PLUGIN_ID);
  }
  const archiveLater = (threadId: string) => {
    // Archiving the refused run's thread lets BB settle its run (single-flight would otherwise block the next one).
    setTimeout(() => { void bb.sdk.threads.archive({ threadId }).catch((error) => bb.log.warn(`Could not archive refused routine run ${threadId}: ${errorText(error)}`)); }, 0);
  };

  /** Null for anything that is not a bot's routine or check-back. A decision means stop here. */
  async function onDispatch(ctx: MessageDispatchHookContext): Promise<{ run: RoutineRunContext | null; decision: MessageDispatchHookDecision | null }> {
    const automationId = ctx.input.text.match(AUTOMATION_DUE_MARKER)?.[1]
      ?? ctx.input.blocks.flatMap((block) => block.type === "text" ? [block.text.match(AUTOMATION_DUE_MARKER)?.[1]] : []).find(Boolean);
    if (!automationId || !automationOrigin(ctx)) return { run: null, decision: null };
    const routine = records.routines.get(automationId);
    const checkBack = routine ? null : records.checkBacks.byAutomation(automationId);
    const botId = routine?.botId ?? checkBack?.botId;
    const bot = botId ? store.get(botId) : null;
    if (!botId || !bot) return { run: null, decision: null };
    const thread = ctx.thread;
    const fresh = thread.originPluginId === AUTOMATIONS_PLUGIN_ID && !thread.parentThreadId;
    if (routine ? routinesHeld(botId, bot) : isPaused(botId, bot)) {
      if (fresh && thread.status === "pending") archiveLater(thread.id);
      if (checkBack && checkBack.status === "pending") records.checkBacks.setPausedByHold(checkBack.id, true);
      return { run: null, decision: { action: "reject", message: pausedMessage(bot.name) } };
    }
    if (routine) {
      if (fresh && store.owner(thread.id) === null) {
        try { store.bind(thread.id, botId); } catch (error) { bb.log.warn(`Could not bind routine run ${thread.id}: ${errorText(error)}`); }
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
    if (checkBack!.status === "pending") { records.checkBacks.setStatus(checkBack!.id, "firing", ["pending"]); publish(); }
    return { run: { kind: "check_back", botId, automationId, checkBackId: checkBack!.id }, decision: null };
  }

  // ── Settle: quiet or reported, mark read, push. ──
  async function wasManual(row: RoutineRunRow, threadId: string) {
    if (row.manual) return true;
    try {
      const routine = records.routines.get(row.automationId);
      if (!routine) return false;
      const { runs } = await bridge.runs({ projectId: routine.projectId, automationId: row.automationId, limit: 5 });
      return runs.some((entry) => entry.threadId === threadId && entry.trigger === "manual" && entry.startedAt >= row.startedAt - 60_000);
    } catch {
      return false;
    }
  }
  async function pendingInteraction(threadId: string) {
    try {
      const interactions = await (bb.sdk.threads as unknown as { interactions?: { list(args: { threadId: string }): Promise<{ status: string }[]> } }).interactions?.list({ threadId });
      return Boolean(interactions?.some((entry) => entry.status === "pending"));
    } catch {
      return false;
    }
  }
  async function automationName(routine: RoutineRow | null, automationId: string) {
    if (!routine) return "Routine";
    try {
      const automation = await bridge.get({ projectId: routine.projectId, automationId });
      return automation.name;
    } catch {
      return "Routine";
    }
  }

  async function settleRoutineRun(row: RoutineRunRow, event: PluginThreadSettledEvent) {
    const routine = records.routines.get(row.automationId);
    const outcome = event.outcome;
    const lastText = outcome === "completed" ? event.lastAssistantText : null;
    const manual = await wasManual(row, event.thread.id);
    const quiet = isQuietRun({
      quietEnabled: routine?.quietEnabled ?? false, manual, outcome, noUpdateCalled: row.quietReason !== null,
      lastAssistantText: lastText, pendingInteraction: outcome === "completed" && !row.quietReason ? await pendingInteraction(event.thread.id) : false,
    });
    const status = outcome === "completed" ? (quiet ? "quiet" : "reported") : outcome === "failed" ? "failed" : "skipped";
    const summary = quiet ? (row.quietReason ?? "Nothing new") : outcome === "failed" ? excerpt(event.error) ?? "The run failed." : excerpt(lastText);
    if (!records.runs.finish(row.runKey, { status, quiet, summary, manual })) return;
    // Read at once: BB's own push plugin holds a finished turn for 2s and drops it when the thread was read.
    if (quiet && !row.wasUnread) {
      try { await bb.sdk.threads.markRead({ threadId: event.thread.id }); } catch (error) { bb.log.warn(`Could not mark quiet routine run ${event.thread.id} read: ${errorText(error)}`); }
    }
    publish();
    if (manual || quiet || status === "skipped") return;
    const previous = records.runs.previousSettled(row.automationId, row.runKey);
    if (status === "failed" && previous?.status === "failed") return; // one push per failure streak
    const bot = store.get(row.botId);
    const name = await automationName(routine, row.automationId);
    const sent = await bridge.notify({
      title: `${bot?.name ?? "Bot"} · ${name}`,
      body: status === "failed" ? `Routine failed: ${summary ?? "see the run"}` : summary ?? "New report",
      threadId: event.thread.id,
    });
    if (sent) records.runs.markNotified(row.runKey);
  }

  async function anchorCheckBacks(threadId: string) {
    const open = records.checkBacks.unanchored(threadId, Date.now());
    if (!open.length) return false;
    try {
      const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "assistant" } as never) as { items: { id: string }[] };
      const last = outline.items.at(-1);
      if (!last) return false;
      for (const row of open) records.checkBacks.anchor(row.id, last.id);
      return true;
    } catch (error) {
      bb.log.warn(`Could not place check-back lines in ${threadId}: ${errorText(error)}`);
      return false;
    }
  }

  async function onSettled(event: PluginThreadSettledEvent) {
    const threadId = event.thread.id;
    const row = records.runs.runningForThread(threadId);
    if (row) await settleRoutineRun(row, event);
    let changed = false;
    const firing = records.checkBacks.firingForThread(threadId);
    if (firing) {
      const next = event.outcome === "completed" ? "done" : event.outcome === "failed" ? "failed" : "cancelled";
      changed = records.checkBacks.setStatus(firing.id, next, ["firing"]) || changed;
    }
    if (event.outcome === "completed") changed = await anchorCheckBacks(threadId) || changed;
    if (changed) publish();
  }

  // ── Agent tools ──
  async function routineNoUpdate(threadId: string, reason: string) {
    const row = records.runs.runningForThread(threadId);
    if (!row) throw new Error("routine_no_update is only for scheduled routine runs. In a normal conversation, just reply.");
    records.runs.noteNoUpdate(row.runKey, reason);
    return { ok: true, quiet: true, note: "Recorded. End your turn now without a report." };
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
      const permissionMode = options?.permissionMode && PERMISSION_MODES.has(options.permissionMode) ? options.permissionMode as AgentExecution["permissionMode"] : "accept-edits";
      const environment: AutomationEnvironment = thread.environmentId ? { type: "reuse", environmentId: thread.environmentId } : { type: "project-default" };
      const id = `cb_${randomUUID().replaceAll("-", "")}`;
      const automation = await bridge.create({
        projectId: thread.projectId, name: `${bot.name} · check back: ${input.note}`.slice(0, 200), enabled: true,
        trigger: { triggerType: "once", runAt: dueAt },
        execution: {
          mode: "agent", prompt: checkBackPrompt(input.note, input.condition, now), providerId: thread.providerId, model,
          reasoningLevel: options?.reasoningLevel ?? "medium", ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}),
          permissionMode, environment, targetThreadId: threadId,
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
  async function routineDefaults(bot: BotMetadata, mainThreadId: string | null): Promise<RoutineExecution | null> {
    const preset = bot.launchPreset?.execution;
    if (preset?.providerId && preset.model) return { providerId: preset.providerId, model: preset.model, reasoningLevel: preset.reasoningLevel, ...(preset.serviceTier ? { serviceTier: preset.serviceTier } : {}), permissionMode: preset.permissionMode ?? "accept-edits" };
    if (!mainThreadId) return null;
    const [thread, options] = await Promise.all([bb.sdk.threads.get({ threadId: mainThreadId }).catch(() => null), bb.sdk.threads.defaultExecutionOptions({ threadId: mainThreadId }).catch(() => null)]);
    if (!thread || !options?.model) return null;
    return { providerId: thread.providerId, model: options.model, reasoningLevel: options.reasoningLevel ?? "medium", ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}), permissionMode: options.permissionMode && PERMISSION_MODES.has(options.permissionMode) ? options.permissionMode as RoutineExecution["permissionMode"] : "accept-edits" };
  }

  function view(row: RoutineRow, automation: Automation | { problem: string; name: string } | null, problem: string | null = null): RoutineView {
    const last = records.runs.forAutomation(row.automationId, 1)[0] ?? null;
    const lastRun = last ? { status: last.status, at: last.finishedAt ?? last.startedAt, manual: last.manual, threadId: last.threadId, summary: last.summary } : null;
    if (!automation || "problem" in automation) {
      return { automationId: row.automationId, name: automation?.name ?? "Unavailable routine", prompt: "", enabled: false, pausedByHold: row.pausedByHold, quietEnabled: row.quietEnabled, trigger: null, lastDay: false, target: "fresh", projectId: row.projectId, targetThreadId: null, execution: null, nextRunAt: null, lastRun, lastError: null, problem: problem ?? (automation && "problem" in automation ? automation.problem : "unavailable") };
    }
    const execution = automation.execution.mode === "agent" ? automation.execution : null;
    const rawPrompt = execution?.prompt ?? "";
    const lastDay = rawPrompt.includes(LAST_DAY_LINE);
    return {
      automationId: row.automationId, name: automation.name, prompt: stripQuietFooter(rawPrompt.replace(`\n\n${LAST_DAY_LINE}`, "").replace(LAST_DAY_LINE, "")),
      enabled: automation.enabled, pausedByHold: row.pausedByHold, quietEnabled: row.quietEnabled,
      trigger: automation.trigger, lastDay, target: execution?.targetThreadId ? "main" : "fresh", projectId: automation.projectId, targetThreadId: execution?.targetThreadId ?? null,
      execution: execution && PERMISSION_MODES.has(execution.permissionMode) ? { providerId: execution.providerId, model: execution.model, reasoningLevel: execution.reasoningLevel ?? "medium", ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}), permissionMode: execution.permissionMode as RoutineExecution["permissionMode"] } : null,
      nextRunAt: automation.nextRunAt, lastRun, lastError: automation.lastError, problem: execution ? null : "script",
    };
  }

  async function listRoutines(botId: string) {
    const bot = store.require(botId);
    const mainThreadId = await deps.mainConversation(botId).catch(() => null);
    const status = await bridge.availability(true);
    const defaults = await routineDefaults(bot, mainThreadId);
    const rows = records.routines.forBot(botId);
    if (!status.available) return { available: false, reason: status.reason, routines: rows.map((row) => view(row, null, "automations-unavailable")), mainThreadId, defaults };
    const routines: RoutineView[] = [];
    for (const row of rows) {
      try {
        const automation = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
        routines.push(view(row, isProblem(automation) ? { name: automation.name, problem: automation.problem } : automation));
      } catch (error) {
        // Deleted in BB's Automations panel: forget it here too.
        if (notFound(error)) { records.routines.delete(row.automationId); continue; }
        routines.push(view(row, null, errorText(error)));
      }
    }
    return { available: true, reason: null, routines, mainThreadId, defaults };
  }

  type RoutineInput = { botId: string; name: string; prompt: string; trigger: RoutineTrigger; lastDay?: boolean; target: RoutineTarget; projectId?: string; execution: RoutineExecution; quietEnabled: boolean };
  async function executionFor(bot: BotMetadata, input: RoutineInput): Promise<{ projectId: string; execution: AgentExecution }> {
    const promptBody = input.lastDay && input.trigger.triggerType === "schedule" ? `${input.prompt.trim()}\n\n${LAST_DAY_LINE}` : input.prompt.trim();
    const prompt = withQuietFooter(promptBody, input.quietEnabled);
    const base = { mode: "agent" as const, prompt, providerId: input.execution.providerId, model: input.execution.model, reasoningLevel: input.execution.reasoningLevel, ...(input.execution.serviceTier ? { serviceTier: input.execution.serviceTier } : {}), permissionMode: input.execution.permissionMode };
    if (input.target === "main") {
      const threadId = await deps.mainConversation(bot.id);
      if (!threadId) throw new Error(`${bot.name} has no conversation yet. Start one, or run this routine in a fresh thread.`);
      const thread = await bb.sdk.threads.get({ threadId });
      return { projectId: thread.projectId, execution: { ...base, environment: thread.environmentId ? { type: "reuse", environmentId: thread.environmentId } : { type: "project-default" }, targetThreadId: threadId } };
    }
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

  async function createRoutine(input: RoutineInput) {
    return serial(`routines:${input.botId}`, async () => {
      const bot = store.require(input.botId);
      const { projectId, execution } = await executionFor(bot, input);
      const held = routinesHeld(bot.id, bot);
      const automation = await bridge.create({ projectId, name: input.name, enabled: !held, trigger: input.trigger, execution, origin: "human" });
      records.routines.insert({ automationId: automation.id, botId: bot.id, projectId, quietEnabled: input.quietEnabled, pausedByHold: held });
      publish();
      return view(records.routines.get(automation.id)!, automation);
    });
  }

  async function updateRoutine(input: RoutineInput & { automationId: string }) {
    return serial(`routines:${input.botId}`, async () => {
      const bot = store.require(input.botId);
      const row = requireRoutine(bot.id, input.automationId);
      const { projectId, execution } = await executionFor(bot, input);
      if (projectId !== row.projectId) {
        // BB cannot move an automation between projects: replace it, keeping its on/off state.
        const old = await bridge.get({ projectId: row.projectId, automationId: row.automationId }).catch(() => null);
        const enabled = old && !isProblem(old) ? old.enabled : !routinesHeld(bot.id, bot);
        const created = await bridge.create({ projectId, name: input.name, enabled, trigger: input.trigger, execution, origin: "human" });
        records.routines.insert({ automationId: created.id, botId: bot.id, projectId, quietEnabled: input.quietEnabled, pausedByHold: row.pausedByHold });
        await bridge.delete({ projectId: row.projectId, automationId: row.automationId }).catch((error) => bb.log.warn(`Could not delete replaced routine ${row.automationId}: ${errorText(error)}`));
        records.routines.delete(row.automationId);
        publish();
        return view(records.routines.get(created.id)!, created);
      }
      const automation = await bridge.update({ projectId, automationId: row.automationId, name: input.name, trigger: input.trigger, execution });
      records.routines.setQuiet(row.automationId, input.quietEnabled);
      publish();
      return view(records.routines.get(row.automationId)!, automation);
    });
  }

  async function deleteRoutine(botId: string, automationId: string) {
    return serial(`routines:${botId}`, async () => {
      const row = requireRoutine(botId, automationId);
      try { await bridge.delete({ projectId: row.projectId, automationId }); } catch (error) { if (!notFound(error)) throw error; }
      records.routines.delete(automationId);
      publish();
      return { ok: true as const };
    });
  }

  async function setRoutineEnabled(botId: string, automationId: string, enabled: boolean) {
    return serial(`routines:${botId}`, async () => {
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
    return serial(`routines:${botId}`, async () => {
      const row = requireRoutine(botId, automationId);
      const bot = store.require(botId);
      if (isPaused(botId, bot)) throw new Error(pausedMessage(bot.name));
      const runKey = `rrun_${randomUUID().replaceAll("-", "")}`;
      // Recorded before BB starts it, so the dispatch finds a manual run waiting for its thread.
      records.runs.start({ runKey, automationId, botId, threadId: null, manual: true });
      try {
        await bridge.run({ projectId: row.projectId, automationId, idempotencyKey: runKey });
      } catch (error) {
        records.runs.finish(runKey, { status: "failed", quiet: false, summary: excerpt(errorText(error)) });
        throw error;
      }
      publish();
      return { runKey };
    });
  }

  function runs(botId: string, automationId: string, limit = 20): { runs: RoutineRunView[] } {
    requireRoutine(botId, automationId);
    return { runs: records.runs.forAutomation(automationId, limit).map(({ runKey, status, quiet, manual, threadId, summary, startedAt, finishedAt }) => ({ runKey, status, quiet, manual, threadId, summary, startedAt, finishedAt })) };
  }

  const checkBackView = (row: CheckBackRow): CheckBackView => ({ id: row.id, botId: row.botId, threadId: row.threadId, messageId: row.messageId, dueAt: row.dueAt, note: row.note, status: row.status, finishedAt: row.finishedAt });
  const listCheckBacks = (threadId: string) => ({ checkBacks: records.checkBacks.forThread(threadId).map(checkBackView) });
  async function cancelCheckBack(id: string) {
    const row = records.checkBacks.get(id);
    if (!row) throw new Error("This check-back no longer exists.");
    return serial(`check-back:${row.botId}`, async () => {
      const current = records.checkBacks.get(id)!;
      if (current.status === "firing") throw new Error("This check-back is running now.");
      if (current.status !== "pending") return checkBackView(current);
      try { await bridge.delete({ projectId: current.projectId, automationId: current.automationId }); } catch (error) { if (!notFound(error)) throw error; }
      records.checkBacks.setStatus(id, "cancelled", ["pending"]);
      publish();
      return checkBackView(records.checkBacks.get(id)!);
    });
  }

  /** Before a bot is deleted: remove its schedules from BB so nothing fires for a bot that is gone. */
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
        bb.log.warn(`Deleting bot ${botId}: could not delete automation ${target.automationId}: ${error instanceof AutomationsUnavailableError ? error.reason : errorText(error)}`);
      }
    }
    return { deleted: targets.length - failed.length, failed };
  }

  /** Whether a thread is a fresh routine run's own thread (not a conversation a routine targets). */
  function routineThreadBot(thread: { id: string; originPluginId: string | null }) {
    if (thread.originPluginId !== AUTOMATIONS_PLUGIN_ID) return null;
    const row = records.runs.runningForThread(thread.id) ?? records.runs.forThreadAny(thread.id);
    return row?.botId ?? null;
  }

  return {
    isPaused, routinesHeld, pauseState, assertNotPaused, setPause, afterSectionChange, reconcile, stopActiveThreads,
    onDispatch, onSettled, routineNoUpdate, checkBack,
    listRoutines, createRoutine, updateRoutine, deleteRoutine, setRoutineEnabled, runNow, runs,
    listCheckBacks, cancelCheckBack, forgetBot, routineThreadBot,
  };
}
export type Routines = ReturnType<typeof createRoutines>;
