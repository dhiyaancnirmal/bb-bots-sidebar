// Pause holds controller extracted from routines-server.ts.
// Reconciles bot, routines-only, section, and global pause holds with BB Automations and stops active threads.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotMetadata, PauseScope, PauseState } from "../contract";
import { isProblem, type AutomationsBridge } from "./automations-bridge";
import type { BotStore } from "./bot-store";
import { errorText, isNotFound } from "./boundary";
import { ALL_TARGET } from "./routine-store";

export const pausedMessage = (name: string) => `${name} is paused. Resume it from the sidebar to send messages.`;
export const HOLDS_LOCK = "holds";

const notFound = (error: unknown) => isNotFound(error) || /not found/i.test(errorText(error));

export interface RoutinePauseDeps {
  store: BotStore;
  bridge: AutomationsBridge;
  publish: () => void;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  roleOf: (threadId: string) => Promise<{ botId: string; kind: "conversation" | "agent" | "routine" } | null>;
}

export function createRoutinePauseController(
  bb: Pick<BbPluginApi, "sdk" | "log" | "pluginId">,
  deps: RoutinePauseDeps,
) {
  const { store, bridge, publish, serial } = deps;
  const records = store.routines;
  /** Turns a hold stopped after BB started them anyway (Send now skips message.dispatch), per bot. */
  const blockedTurns = new Map<string, { threadId: string; at: number }>();

  function isPaused(botId: string, bot: BotMetadata | null = store.get(botId)) {
    if (records.holds.has("all", ALL_TARGET) || records.holds.has("bot", botId)) return true;
    return Boolean(bot?.sectionId && records.holds.has("section", bot.sectionId));
  }

  const routinesHeld = (botId: string, bot: BotMetadata | null = store.get(botId)) =>
    isPaused(botId, bot) || records.holds.has("routines", botId);

  function pauseState(bots: readonly BotMetadata[] = store.list()): PauseState {
    const holds = records.holds.list();
    if (!holds.length) return { holds: [], pausedBotIds: [], routinesPausedBotIds: [] };
    return {
      holds: holds.map(({ kind, targetId, pausedAt }) => ({ kind, targetId, pausedAt })),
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
    return [...blockedTurns].flatMap(([botId, { at }]) => {
      const bot = store.get(botId);
      if (!bot || !isPaused(botId, bot)) { blockedTurns.delete(botId); return []; }
      return [`${bot.name} is paused, so a turn that started anyway (Send now) was stopped at ${new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}. Resume ${bot.name} to let it run.`];
    });
  }

  /**
   * Every thread of the bot: its bound threads and everything below them. BB's stop does not cascade to
   * child threads, so subagents under the bot's conversation are found by walking parents down.
   */
  async function botThreadTree(botId: string) {
    const bound = store.bindings().filter((binding) => binding.botId === botId).map((binding) => binding.threadId);
    const statuses = new Map<string, string>();
    for (let offset = 0; offset < bound.length; offset += 200) {
      const page = bound.slice(offset, offset + 200);
      const threads = await bb.sdk.threads.list({ threadIds: page, includeHidden: true, limit: page.length });
      for (const thread of threads) statuses.set(thread.id, thread.status);
    }
    const queue = [...statuses.keys()];
    while (queue.length && statuses.size < 2000) {
      const parentThreadId = queue.shift()!;
      const children = await bb.sdk.threads.list({ parentThreadId, includeHidden: true, limit: 200 });
      for (const child of children) {
        if (statuses.has(child.id)) continue;
        statuses.set(child.id, child.status);
        queue.push(child.id);
      }
    }
    return statuses;
  }

  /** Stop every running thread of the bot, subagents included. Failures are returned, never swallowed. */
  async function stopActiveThreads(botId: string): Promise<{ stopped: string[]; failed: string[] }> {
    const stopped: string[] = []; const failed: string[] = [];
    let tree: Map<string, string>;
    try { tree = await botThreadTree(botId); } catch (error) {
      bb.log.warn(`Pause: could not list ${botId}'s threads: ${errorText(error)}`);
      return { stopped, failed: [`${botId}:threads`] };
    }
    for (const [threadId, status] of tree) {
      if (status !== "active" && status !== "starting") continue;
      try { await bb.sdk.threads.stop({ threadId }); stopped.push(threadId); } catch (error) {
        failed.push(threadId);
        bb.log.warn(`Pause: could not stop ${threadId}: ${errorText(error)}`);
      }
    }
    return { stopped, failed };
  }

  /**
   * A turn on a paused bot that started without passing message.dispatch (BB's Send now on a queued
   * message): stop it at once. Called on message.dispatched and thread.active.
   */
  async function enforceHold(threadId: string) {
    // No pause hold exists on the server: avoid walking thread ancestors via SDK RPC on every turn.
    if (!records.holds.any()) return false;
    const role = await deps.roleOf(threadId).catch(() => null);
    if (!role || !isPaused(role.botId)) return false;
    try { await bb.sdk.threads.stop({ threadId }); } catch (error) { bb.log.warn(`Pause: could not stop a turn that started on paused ${role.botId} in ${threadId}: ${errorText(error)}`); }
    blockedTurns.set(role.botId, { threadId, at: Date.now() });
    bb.log.warn(`Pause: stopped a turn that started on paused bot ${role.botId} in ${threadId}.`);
    publish();
    return true;
  }

  /**
   * Bring every schedule in line with the holds. A held routine that is on is paused and marked
   * paused_by_hold; a routine marked paused_by_hold whose bot is no longer held is resumed and unmarked.
   * A routine the person turned off is never marked, so no resume turns it on. Check-backs follow the
   * bot's pause (not Pause routines), and one that came due while held is moved a little past now.
   * Callers hold the holds lock.
   */
  async function reconcile(botIds?: readonly string[]) {
    const scope = botIds ? new Set(botIds) : null;
    const allBots = store.list();
    const botsById = new Map(allBots.map((bot) => [bot.id, bot]));
    const hasAnyHold = records.holds.any();
    const routineTargets = records.routines.all().filter((row) => {
      if (scope && !scope.has(row.botId)) return false;
      const bot = botsById.get(row.botId);
      if (!bot) return false; // an orphan: the cleanup sweep deletes it
      return row.pausedByHold || (hasAnyHold && routinesHeld(row.botId, bot));
    });
    const checkBackTargets = records.checkBacks.pendingAll().filter((row) => {
      if (scope && !scope.has(row.botId)) return false;
      const bot = botsById.get(row.botId);
      if (!bot) return false;
      const held = hasAnyHold && isPaused(row.botId, bot);
      return held !== row.pausedByHold;
    });
    if (!routineTargets.length && !checkBackTargets.length) return { changed: 0, skipped: null };
    const status = await bridge.availability();
    if (!status.available) return { changed: 0, skipped: status.reason };
    let changed = 0;
    for (const row of routineTargets) {
      try {
        const automation = await bridge.get({ projectId: row.projectId, automationId: row.automationId });
        if (isProblem(automation)) continue;
        // Re-read the bot row, routine row, and holds right before acting across awaits.
        const bot = store.get(row.botId);
        const latest = records.routines.get(row.automationId);
        if (!bot || !latest) continue;
        const held = routinesHeld(row.botId, bot);
        if (held && automation.enabled) {
          await bridge.pause({ projectId: latest.projectId, automationId: latest.automationId });
          if (records.routines.get(latest.automationId)) {
            records.routines.setPausedByHold(latest.automationId, true);
            changed++;
          }
        } else if (!held && latest.pausedByHold) {
          if (!automation.enabled) await bridge.resume({ projectId: latest.projectId, automationId: latest.automationId });
          if (records.routines.get(latest.automationId)) {
            records.routines.setPausedByHold(latest.automationId, false);
            changed++;
          }
        }
      } catch (error) {
        if (notFound(error)) { records.routines.delete(row.automationId); changed++; continue; }
        bb.log.warn(`Pause: could not update routine ${row.automationId}: ${errorText(error)}`);
      }
    }
    for (const row of checkBackTargets) {
      const latest = records.checkBacks.get(row.id);
      if (!latest || latest.status !== "pending") continue;
      const bot = store.get(row.botId);
      if (!bot) continue;
      const held = isPaused(row.botId, bot);
      if (held === latest.pausedByHold) continue;
      try {
        if (held) {
          await bridge.pause({ projectId: latest.projectId, automationId: latest.automationId });
          if (records.checkBacks.get(row.id)?.status !== "pending") continue;
          records.checkBacks.setPausedByHold(row.id, true);
        } else {
          if (latest.dueAt <= Date.now() + 30_000) {
            const runAt = Date.now() + 2 * 60_000;
            await bridge.update({ projectId: latest.projectId, automationId: latest.automationId, trigger: { triggerType: "once", runAt } });
            if (records.checkBacks.get(row.id)?.status !== "pending") continue;
            records.checkBacks.setDueAt(row.id, runAt);
          }
          await bridge.resume({ projectId: latest.projectId, automationId: latest.automationId });
          if (records.checkBacks.get(row.id)?.status !== "pending") continue;
          records.checkBacks.setPausedByHold(row.id, false);
        }
        changed++;
      } catch (error) {
        if (notFound(error)) {
          if (records.checkBacks.setStatus(row.id, "cancelled", ["pending"])) changed++;
          continue;
        }
        bb.log.warn(`Pause: could not update check-back ${row.id}: ${errorText(error)}`);
      }
    }
    return { changed, skipped: null };
  }

  async function setPause(scope: PauseScope, targetId: string | null, paused: boolean): Promise<PauseState> {
    return serial(HOLDS_LOCK, async () => {
      const target = scope === "all" ? ALL_TARGET : targetId;
      if (!target) throw new Error("Choose what to pause.");
      if (scope === "bot" || scope === "routines") store.require(target);
      if (scope === "section" && !store.sections().some((section) => section.id === target)) throw new Error("Section no longer exists");
      const before = new Set(store.list().filter((bot) => isPaused(bot.id, bot)).map((bot) => bot.id));
      // The hold is written first, so a send that races the stops below is already refused at dispatch.
      if (paused) records.holds.add(scope, target); else records.holds.remove(scope, target);
      publish();
      const failed: string[] = [];
      for (const bot of store.list().filter((entry) => isPaused(entry.id, entry) && !before.has(entry.id))) failed.push(...(await stopActiveThreads(bot.id)).failed);
      await reconcile();
      publish();
      return failed.length ? { ...pauseState(), stopFailed: failed } : pauseState();
    });
  }

  /**
   * A bot moved into (or out of) a section: its holds may have changed. Under the holds lock, so a pause
   * still waiting on BB finishes first and this reconcile then corrects whatever it did to a moved bot.
   */
  async function afterSectionChange(botIds: readonly string[], before: ReadonlySet<string>) {
    return serial(HOLDS_LOCK, async () => {
      for (const botId of botIds.filter((id) => isPaused(id) && !before.has(id))) await stopActiveThreads(botId);
      if (botIds.length) await reconcile(botIds);
    });
  }

  return { isPaused, routinesHeld, pauseState, assertNotPaused, warnings, stopActiveThreads, enforceHold, reconcile, setPause, afterSectionChange };
}
