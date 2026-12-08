// Routine-run and check-back settlement extracted from routines-server.ts.
// Decides quiet vs. reported runs, marks quiet runs read, sends owned push alerts, and anchors check-back lines.
import type { BbPluginApi, PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import { AUTOMATION_DUE_MARKER, AUTOMATIONS_PLUGIN_ID, effectiveNotificationLevel, type AutomationsBridge } from "./automations-bridge";
import type { BotStore } from "./bot-store";
import { errorText, isRecord } from "./boundary";
import type { RoutineRow, RoutineRunRow } from "./routine-store";
import { isQuietRun } from "./routines";

export const excerpt = (text: string | null | undefined, length = 180) => {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean ? (clean.length > length ? `${clean.slice(0, length - 1)}…` : clean) : null;
};

/** First `[bb automation due:<id>]` header in a prompt's text blocks (ignoring later quoted markers). */
export function firstAutomationId(blocks: readonly unknown[]): string | null {
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    const id = block.text.match(AUTOMATION_DUE_MARKER)?.[1];
    if (id) return id;
  }
  return null;
}

export function queuedAutomationId(entry: { originPluginId?: string | null; content?: readonly unknown[] }): string | null {
  return entry.originPluginId === AUTOMATIONS_PLUGIN_ID ? firstAutomationId(entry.content ?? []) : null;
}

export function createRoutineSettler(
  bb: Pick<BbPluginApi, "sdk" | "log">,
  deps: { store: BotStore; bridge: AutomationsBridge; publish: () => void },
) {
  const { store, bridge, publish } = deps;
  const records = store.routines;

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
      const interactions = await bb.sdk.threads.interactions.list({ threadId });
      return interactions.some((entry) => entry.status === "pending");
    } catch {
      return false;
    }
  }

  /**
   * The assistant messages of the run's turn: everything after the run's own due message (a routine's
   * fresh thread is all run). Null when the turn cannot be read, which never counts as quiet.
   */
  async function turnTexts(threadId: string, automationId: string, fresh: boolean): Promise<string[] | null> {
    try {
      const { items } = await bb.sdk.threads.conversationOutline({ threadId });
      const marker = `[bb automation due:${automationId}]`;
      let start = -1;
      items.forEach((item, index) => { if (item.role === "user" && item.preview.includes(marker)) start = index; });
      if (start < 0 && !fresh) return null;
      return items.slice(start + 1).filter((item) => item.role === "assistant").map((item) => item.preview);
    } catch (error) {
      bb.log.warn(`Could not read routine run ${threadId}: ${errorText(error)}`);
      return null;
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

  /**
   * Who sends the push for a settled run. BB's push plugin already sends "Finished" at level All and
   * "Error" at All and Needs input, so this plugin sends only what it would not: one owner per event.
   */
  async function pushOwnedHere(thread: PluginThreadSettledEvent["thread"], status: "reported" | "failed") {
    const level = await bridge.threadLevel(thread.id);
    if (!level) return true; // the push plugin cannot say; notify fails too if it is off
    const effective = effectiveNotificationLevel(level, Boolean(thread.parentThreadId));
    if (effective === "muted") return false;
    return status === "reported" && effective === "input-only";
  }

  async function settleRoutineRun(row: RoutineRunRow, event: PluginThreadSettledEvent) {
    const routine = records.routines.get(row.automationId);
    const outcome = event.outcome;
    const lastText = outcome === "completed" ? event.lastAssistantText : null;
    const manual = await wasManual(row, event.thread.id);
    const fresh = event.thread.originPluginId === AUTOMATIONS_PLUGIN_ID && !event.thread.parentThreadId;
    const quiet = outcome === "completed" && !manual && (routine?.quietEnabled ?? false) && isQuietRun({
      quietEnabled: true, manual: false, outcome, noUpdateCalled: row.quietReason !== null, lastAssistantText: lastText,
      turnTexts: await turnTexts(event.thread.id, row.automationId, fresh), pendingInteraction: await pendingInteraction(event.thread.id),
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
    if (!await pushOwnedHere(event.thread, status === "failed" ? "failed" : "reported")) return;
    if (status === "failed" && records.runs.streakNotified(row.automationId, row.runKey)) return; // one delivered push per failure streak
    const bot = store.get(row.botId);
    const name = await automationName(routine, row.automationId);
    const channels = await bridge.notify({
      title: `${bot?.name ?? "Bot"} · ${name}`,
      body: status === "failed" ? `Routine failed: ${summary ?? "see the run"}` : summary ?? "New report",
      threadId: event.thread.id,
    });
    // Only a push that reached a device counts: a failure streak with no channel set up keeps trying.
    if (channels > 0) records.runs.markNotified(row.runKey);
  }

  async function anchorCheckBacks(threadId: string) {
    const open = records.checkBacks.unanchored(threadId, Date.now());
    if (!open.length) return false;
    try {
      const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "assistant" });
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
    if (event.outcome === "cancelled") {
      // Removing a single queued message never stops an unrelated turn already executing on the thread.
      const automationId = queuedAutomationId(event.entry);
      if (!automationId) {
        // BB 0.51.0 creates queued retries with originPluginId: null while keeping the due marker in content.
        if (event.thread.originPluginId === AUTOMATIONS_PLUGIN_ID && event.entry.payload.kind === "retry") {
          const retryId = firstAutomationId(event.entry.content ?? []);
          const row = retryId ? records.runs.runningForThread(threadId) : null;
          if (row?.automationId === retryId) await settleRoutineRun(row, event);
        }
        return;
      }
      const row = records.runs.runningForThread(threadId);
      if (row?.automationId === automationId) await settleRoutineRun(row, event);
      const cb = records.checkBacks.byAutomation(automationId);
      if (cb && records.checkBacks.setStatus(cb.id, "cancelled", ["pending", "firing"])) publish();
      return;
    }
    const row = records.runs.runningForThread(threadId);
    if (row) await settleRoutineRun(row, event);
    let changed = false;
    // Every follow-up admitted to this turn settles with it, however many landed in it.
    const next = event.outcome === "completed" ? "done" : event.outcome === "failed" ? "failed" : "cancelled";
    for (const firing of records.checkBacks.firingAllForThread(threadId)) changed = records.checkBacks.setStatus(firing.id, next, ["firing"]) || changed;
    if (event.outcome === "completed") changed = await anchorCheckBacks(threadId) || changed;
    if (changed) publish();
  }

  return { settleRoutineRun, onSettled };
}
