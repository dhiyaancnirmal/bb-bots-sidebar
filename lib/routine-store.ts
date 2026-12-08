// The plugin's own records for Wave 3 (migrations #31–34): which BB automations are bot routines or
// check-backs, how each routine run settled, and the pause holds. The schedules themselves live in BB's
// automations plugin; nothing here fires anything.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;

export type RoutineRow = { automationId: string; botId: string; projectId: string; quietEnabled: boolean; pausedByHold: boolean; createdAt: number; updatedAt: number };
export type RunStatus = "running" | "quiet" | "reported" | "failed" | "skipped";
export type RoutineRunRow = { runKey: string; automationId: string; botId: string; threadId: string | null; manual: boolean; quiet: boolean; quietReason: string | null; wasUnread: boolean; status: RunStatus; summary: string | null; notified: boolean; startedAt: number; finishedAt: number | null };
export type CheckBackStatus = "pending" | "firing" | "done" | "cancelled" | "failed";
export type CheckBackRow = { id: string; automationId: string; botId: string; threadId: string; projectId: string; messageId: string | null; dueAt: number; note: string; condition: string | null; status: CheckBackStatus; pausedByHold: boolean; createdAt: number; finishedAt: number | null };
export type HoldKind = "bot" | "routines" | "section" | "all";
export type PauseHold = { kind: HoldKind; targetId: string; pausedAt: number; reason: string | null };
export const ALL_TARGET = "*";

const routineSelect = "SELECT automation_id AS automationId, bot_id AS botId, project_id AS projectId, quiet_enabled AS quietEnabled, paused_by_hold AS pausedByHold, created_at AS createdAt, updated_at AS updatedAt FROM bot_routines";
const runSelect = "SELECT run_key AS runKey, automation_id AS automationId, bot_id AS botId, thread_id AS threadId, manual, quiet, quiet_reason AS quietReason, was_unread AS wasUnread, status, summary, notified, started_at AS startedAt, finished_at AS finishedAt FROM bot_routine_runs";
const checkBackSelect = "SELECT id, automation_id AS automationId, bot_id AS botId, thread_id AS threadId, project_id AS projectId, message_id AS messageId, due_at AS dueAt, note, condition, status, paused_by_hold AS pausedByHold, created_at AS createdAt, finished_at AS finishedAt FROM bot_check_backs";

type Raw<T> = { [K in keyof T]: T[K] extends boolean ? number : T[K] };
const routine = (row: Raw<RoutineRow>): RoutineRow => ({ ...row, quietEnabled: row.quietEnabled === 1, pausedByHold: row.pausedByHold === 1 });
const run = (row: Raw<RoutineRunRow>): RoutineRunRow => ({ ...row, manual: row.manual === 1, quiet: row.quiet === 1, wasUnread: row.wasUnread === 1, notified: row.notified === 1 });
const checkBack = (row: Raw<CheckBackRow>): CheckBackRow => ({ ...row, pausedByHold: row.pausedByHold === 1 });

/** Runs kept per routine: enough history for the drawer, bounded so a 5-minute routine never grows the database. */
export const ROUTINE_RUNS_KEPT = 200;
/** Settled check-backs kept per thread for their inline lines; pending ones are never trimmed. */
export const CHECK_BACKS_KEPT_PER_THREAD = 50;
/** A Run now that BB has not dispatched within this window never claims a later scheduled run. */
export const MANUAL_ATTACH_WINDOW_MS = 10 * 60_000;

export function createRoutineStore(db: Db) {
  type CachedStatement = { run(...params: unknown[]): { changes: number }; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  const statements = new Map<string, CachedStatement>();
  const stmt = (sql: string): CachedStatement => {
    let cached = statements.get(sql);
    if (!cached) { cached = db.prepare(sql) as unknown as CachedStatement; statements.set(sql, cached); }
    return cached;
  };
  return {
    routines: {
      insert(row: Omit<RoutineRow, "pausedByHold" | "createdAt" | "updatedAt"> & { pausedByHold?: boolean; now?: number }) {
        const now = row.now ?? Date.now();
        stmt("INSERT INTO bot_routines(automation_id,bot_id,project_id,quiet_enabled,paused_by_hold,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
          .run(row.automationId, row.botId, row.projectId, row.quietEnabled ? 1 : 0, row.pausedByHold ? 1 : 0, now, now);
      },
      get: (automationId: string) => { const row = stmt(`${routineSelect} WHERE automation_id = ?`).get(automationId) as Raw<RoutineRow> | undefined; return row ? routine(row) : null; },
      forBot: (botId: string) => (stmt(`${routineSelect} WHERE bot_id = ? ORDER BY created_at, automation_id`).all(botId) as Raw<RoutineRow>[]).map(routine),
      all: () => (stmt(`${routineSelect} ORDER BY created_at, automation_id`).all() as Raw<RoutineRow>[]).map(routine),
      /** Routines of a deleted bot whose BB automation could not be deleted yet (Automations was off). */
      orphans: () => (stmt(`${routineSelect} WHERE bot_id NOT IN (SELECT id FROM bots) ORDER BY created_at`).all() as Raw<RoutineRow>[]).map(routine),
      setPausedByHold(automationId: string, held: boolean) { stmt("UPDATE bot_routines SET paused_by_hold = ?, updated_at = ? WHERE automation_id = ?").run(held ? 1 : 0, Date.now(), automationId); },
      setQuiet(automationId: string, quiet: boolean) { stmt("UPDATE bot_routines SET quiet_enabled = ?, updated_at = ? WHERE automation_id = ?").run(quiet ? 1 : 0, Date.now(), automationId); },
      setProject(automationId: string, projectId: string) { stmt("UPDATE bot_routines SET project_id = ?, updated_at = ? WHERE automation_id = ?").run(projectId, Date.now(), automationId); },
      delete(automationId: string) {
        db.transaction(() => {
          stmt("DELETE FROM bot_routine_runs WHERE automation_id = ?").run(automationId);
          stmt("DELETE FROM bot_routines WHERE automation_id = ?").run(automationId);
        }).immediate();
      },
    },
    runs: {
      start(row: { runKey: string; automationId: string; botId: string; threadId: string | null; manual: boolean; wasUnread?: boolean; startedAt?: number }) {
        db.transaction(() => {
          stmt("INSERT OR IGNORE INTO bot_routine_runs(run_key,automation_id,bot_id,thread_id,manual,was_unread,status,started_at) VALUES (?,?,?,?,?,?,'running',?)")
            .run(row.runKey, row.automationId, row.botId, row.threadId, row.manual ? 1 : 0, row.wasUnread ? 1 : 0, row.startedAt ?? Date.now());
          stmt("DELETE FROM bot_routine_runs WHERE automation_id = ? AND run_key NOT IN (SELECT run_key FROM bot_routine_runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)")
            .run(row.automationId, row.automationId, ROUTINE_RUNS_KEPT);
        }).immediate();
      },
      get: (runKey: string) => { const row = stmt(`${runSelect} WHERE run_key = ?`).get(runKey) as Raw<RoutineRunRow> | undefined; return row ? run(row) : null; },
      /** The run a thread is executing now, if any: a routine's own thread, or a bot conversation a routine targets. */
      runningForThread: (threadId: string) => { const row = stmt(`${runSelect} WHERE thread_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`).get(threadId) as Raw<RoutineRunRow> | undefined; return row ? run(row) : null; },
      /** A Run now this plugin started whose thread BB has not dispatched yet. */
      unattachedManual: (automationId: string, now = Date.now()) => { const row = stmt(`${runSelect} WHERE automation_id = ? AND thread_id IS NULL AND status = 'running' AND manual = 1 AND started_at >= ? ORDER BY started_at DESC LIMIT 1`).get(automationId, now - MANUAL_ATTACH_WINDOW_MS) as Raw<RoutineRunRow> | undefined; return row ? run(row) : null; },
      /** A pre-recorded Run now that BB answered with a run already going (single-flight): it never ran. */
      delete(runKey: string) { stmt("DELETE FROM bot_routine_runs WHERE run_key = ?").run(runKey); },
      forThreadAny: (threadId: string) => { const row = stmt(`${runSelect} WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1`).get(threadId) as Raw<RoutineRunRow> | undefined; return row ? run(row) : null; },
      attach(runKey: string, threadId: string, wasUnread: boolean) { stmt("UPDATE bot_routine_runs SET thread_id = ?, was_unread = ? WHERE run_key = ?").run(threadId, wasUnread ? 1 : 0, runKey); },
      noteNoUpdate(runKey: string, reason: string) { stmt("UPDATE bot_routine_runs SET quiet_reason = ? WHERE run_key = ? AND status = 'running'").run(reason, runKey); },
      finish(runKey: string, result: { status: Exclude<RunStatus, "running">; quiet: boolean; summary: string | null; manual?: boolean; finishedAt?: number }) {
        return stmt("UPDATE bot_routine_runs SET status = ?, quiet = ?, summary = ?, manual = CASE WHEN ? IS NULL THEN manual ELSE ? END, finished_at = ? WHERE run_key = ? AND status = 'running'")
          .run(result.status, result.quiet ? 1 : 0, result.summary, result.manual === undefined ? null : 1, result.manual ? 1 : 0, result.finishedAt ?? Date.now(), runKey).changes > 0;
      },
      markNotified(runKey: string) { stmt("UPDATE bot_routine_runs SET notified = 1 WHERE run_key = ?").run(runKey); },
      forAutomation: (automationId: string, limit = 20) => (stmt(`${runSelect} WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(automationId, Math.max(1, Math.min(limit, ROUTINE_RUNS_KEPT))) as Raw<RoutineRunRow>[]).map(run),
      /** The settled run before this one, for "first failure in a streak". */
      previousSettled: (automationId: string, runKey: string) => {
        const row = stmt(`${runSelect} WHERE automation_id = ? AND run_key != ? AND status != 'running' ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC LIMIT 1`).get(automationId, runKey) as Raw<RoutineRunRow> | undefined;
        return row ? run(row) : null;
      },
      running: () => (stmt(`${runSelect} WHERE status = 'running'`).all() as Raw<RoutineRunRow>[]).map(run),
      /** Whether a push already reached someone for the failure streak this run continues. */
      streakNotified(automationId: string, runKey: string) {
        const rows = (stmt(`${runSelect} WHERE automation_id = ? AND run_key != ? AND status != 'running' ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC LIMIT ?`).all(automationId, runKey, ROUTINE_RUNS_KEPT) as Raw<RoutineRunRow>[]).map(run);
        for (const row of rows) {
          if (row.status === "skipped") continue;
          if (row.status !== "failed") return false;
          if (row.notified) return true;
        }
        return false;
      },
    },
    checkBacks: {
      insert(row: Omit<CheckBackRow, "status" | "pausedByHold" | "messageId" | "finishedAt"> & { status?: CheckBackStatus }) {
        stmt("INSERT INTO bot_check_backs(id,automation_id,bot_id,thread_id,project_id,message_id,due_at,note,condition,status,paused_by_hold,created_at) VALUES (?,?,?,?,?,NULL,?,?,?,?,0,?)")
          .run(row.id, row.automationId, row.botId, row.threadId, row.projectId, row.dueAt, row.note, row.condition, row.status ?? "pending", row.createdAt);
      },
      get: (id: string) => { const row = stmt(`${checkBackSelect} WHERE id = ?`).get(id) as Raw<CheckBackRow> | undefined; return row ? checkBack(row) : null; },
      byAutomation: (automationId: string) => { const row = stmt(`${checkBackSelect} WHERE automation_id = ?`).get(automationId) as Raw<CheckBackRow> | undefined; return row ? checkBack(row) : null; },
      forThread: (threadId: string) => (stmt(`${checkBackSelect} WHERE thread_id = ? ORDER BY created_at, id`).all(threadId) as Raw<CheckBackRow>[]).map(checkBack),
      pendingForBot: (botId: string) => (stmt(`${checkBackSelect} WHERE bot_id = ? AND status = 'pending' ORDER BY due_at`).all(botId) as Raw<CheckBackRow>[]).map(checkBack),
      pendingAll: () => (stmt(`${checkBackSelect} WHERE status = 'pending' ORDER BY due_at`).all() as Raw<CheckBackRow>[]).map(checkBack),
      openForBot: (botId: string) => (stmt(`${checkBackSelect} WHERE bot_id = ? AND status IN ('pending','firing')`).all(botId) as Raw<CheckBackRow>[]).map(checkBack),
      pendingCount: (column: "thread_id" | "bot_id", value: string) => (stmt(`SELECT COUNT(*) AS n FROM bot_check_backs WHERE ${column} = ? AND status = 'pending'`).get(value) as { n: number }).n,
      firingForThread: (threadId: string) => { const row = stmt(`${checkBackSelect} WHERE thread_id = ? AND status = 'firing' ORDER BY due_at DESC LIMIT 1`).get(threadId) as Raw<CheckBackRow> | undefined; return row ? checkBack(row) : null; },
      /** Every follow-up admitted to the thread's current turn: two that land in one turn settle together. */
      firingAllForThread: (threadId: string) => (stmt(`${checkBackSelect} WHERE thread_id = ? AND status = 'firing' ORDER BY due_at`).all(threadId) as Raw<CheckBackRow>[]).map(checkBack),
      /** Open check-backs of a deleted bot whose BB automation could not be deleted yet. */
      orphans: () => (stmt(`${checkBackSelect} WHERE status IN ('pending','firing') AND bot_id NOT IN (SELECT id FROM bots)`).all() as Raw<CheckBackRow>[]).map(checkBack),
      delete(id: string) { stmt("DELETE FROM bot_check_backs WHERE id = ?").run(id); },
      unanchored: (threadId: string, before: number) => (stmt(`${checkBackSelect} WHERE thread_id = ? AND message_id IS NULL AND created_at <= ?`).all(threadId, before) as Raw<CheckBackRow>[]).map(checkBack),
      anchor(id: string, messageId: string) { stmt("UPDATE bot_check_backs SET message_id = ? WHERE id = ? AND message_id IS NULL").run(messageId, id); },
      setStatus(id: string, status: CheckBackStatus, from?: readonly CheckBackStatus[]) {
        const finished = status === "pending" || status === "firing" ? null : Date.now();
        const guard = from?.length ? ` AND status IN (${from.map(() => "?").join(",")})` : "";
        const changed = stmt(`UPDATE bot_check_backs SET status = ?, finished_at = ? WHERE id = ?${guard}`).run(status, finished, id, ...(from ?? [])).changes > 0;
        if (changed && finished !== null) {
          const threadId = (stmt("SELECT thread_id AS threadId FROM bot_check_backs WHERE id = ?").get(id) as { threadId: string } | undefined)?.threadId;
          if (threadId) stmt("DELETE FROM bot_check_backs WHERE thread_id = ? AND status NOT IN ('pending','firing') AND id NOT IN (SELECT id FROM bot_check_backs WHERE thread_id = ? AND status NOT IN ('pending','firing') ORDER BY created_at DESC, rowid DESC LIMIT ?)")
            .run(threadId, threadId, CHECK_BACKS_KEPT_PER_THREAD);
        }
        return changed;
      },
      setPausedByHold(id: string, held: boolean) { stmt("UPDATE bot_check_backs SET paused_by_hold = ? WHERE id = ?").run(held ? 1 : 0, id); },
      setDueAt(id: string, dueAt: number) { stmt("UPDATE bot_check_backs SET due_at = ? WHERE id = ?").run(dueAt, id); },
    },
    holds: {
      any: () => stmt("SELECT 1 FROM pause_holds LIMIT 1").get() !== undefined,
      list: () => stmt("SELECT kind, target_id AS targetId, paused_at AS pausedAt, reason FROM pause_holds ORDER BY paused_at, kind, target_id").all() as PauseHold[],
      has: (kind: HoldKind, targetId: string) => stmt("SELECT 1 FROM pause_holds WHERE kind = ? AND target_id = ?").get(kind, targetId) !== undefined,
      add(kind: HoldKind, targetId: string, reason: string | null = null) {
        return stmt("INSERT OR IGNORE INTO pause_holds(kind,target_id,paused_at,reason) VALUES (?,?,?,?)").run(kind, targetId, Date.now(), reason).changes > 0;
      },
      remove(kind: HoldKind, targetId: string) { return stmt("DELETE FROM pause_holds WHERE kind = ? AND target_id = ?").run(kind, targetId).changes > 0; },
    },
    /**
     * Everything this plugin recorded about a deleted bot. The caller deletes the BB automations first;
     * `pendingCleanup` names the ones BB could not delete yet (Automations off), whose rows stay as
     * orphans until a later sweep deletes them, so they never run as plain BB automations.
     */
    forgetBot(botId: string, pendingCleanup: ReadonlySet<string> = new Set()) {
      stmt("DELETE FROM bot_routine_runs WHERE bot_id = ?").run(botId);
      for (const row of stmt("SELECT automation_id AS id FROM bot_routines WHERE bot_id = ?").all(botId) as { id: string }[]) {
        if (!pendingCleanup.has(row.id)) stmt("DELETE FROM bot_routines WHERE automation_id = ?").run(row.id);
      }
      for (const row of stmt("SELECT automation_id AS id FROM bot_check_backs WHERE bot_id = ?").all(botId) as { id: string }[]) {
        if (!pendingCleanup.has(row.id)) stmt("DELETE FROM bot_check_backs WHERE automation_id = ?").run(row.id);
      }
      stmt("DELETE FROM pause_holds WHERE kind IN ('bot','routines') AND target_id = ?").run(botId);
    },
    forgetSection(sectionId: string) { stmt("DELETE FROM pause_holds WHERE kind = 'section' AND target_id = ?").run(sectionId); },
  };
}
export type RoutineStore = ReturnType<typeof createRoutineStore>;
