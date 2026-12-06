// The plugin's own records for Wave 3 (migrations #31–34): which BB automations are bot routines or
// check-backs, how each routine run settled, and the pause holds. The schedules themselves live in BB's
// automations plugin; nothing here fires anything.
import { z } from "zod";
import { checkBackViewSchema, pauseScopeSchema, routineRunViewSchema, type CheckBackStatus, type PauseScope, type RoutineRunStatus } from "../contract";
import { sql, sqlBool, type Db } from "./kernel";

const routineRow = z.object({ automationId: z.string(), botId: z.string(), projectId: z.string(), quietEnabled: sqlBool, pausedByHold: sqlBool });
export type RoutineRow = z.infer<typeof routineRow>;
const runViewRow = routineRunViewSchema.extend({ quiet: sqlBool, manual: sqlBool });
const runRow = runViewRow.extend({ automationId: z.string(), botId: z.string(), quietReason: z.string().nullable(), wasUnread: sqlBool, notified: sqlBool });
export type RoutineRunRow = z.infer<typeof runRow>;
const checkBackRow = checkBackViewSchema.extend({ automationId: z.string(), projectId: z.string(), pausedByHold: sqlBool });
export type CheckBackRow = z.infer<typeof checkBackRow>;
const holdRow = z.object({ kind: pauseScopeSchema, targetId: z.string(), pausedAt: z.number() });

const routineSelect = "SELECT automation_id AS automationId, bot_id AS botId, project_id AS projectId, quiet_enabled AS quietEnabled, paused_by_hold AS pausedByHold FROM bot_routines";
const runViewColumns = "run_key AS runKey, status, quiet, manual, thread_id AS threadId, summary, started_at AS startedAt, finished_at AS finishedAt";
const runSelect = `SELECT ${runViewColumns}, automation_id AS automationId, bot_id AS botId, quiet_reason AS quietReason, was_unread AS wasUnread, notified FROM bot_routine_runs`;
const checkBackSelect = "SELECT id, automation_id AS automationId, bot_id AS botId, thread_id AS threadId, project_id AS projectId, message_id AS messageId, due_at AS dueAt, note, status, paused_by_hold AS pausedByHold, finished_at AS finishedAt FROM bot_check_backs";
const OPEN = "status IN ('pending','firing')";

/** Runs kept per routine: enough history for the drawer, bounded so a 5-minute routine never grows the database. */
const ROUTINE_RUNS_KEPT = 200;
/** Settled check-backs kept per thread for their inline lines; pending ones are never trimmed. */
const CHECK_BACKS_KEPT_PER_THREAD = 50;
/** A Run now that BB has not dispatched within this window never claims a later scheduled run. */
const MANUAL_ATTACH_WINDOW_MS = 10 * 60_000;

export function createRoutineStore(db: Db) {
  const q = sql(db);
  const routines = (where: string, ...params: unknown[]) => q.all(routineRow, `${routineSelect} ${where}`, ...params);
  const runs = (where: string, ...params: unknown[]) => q.all(runRow, `${runSelect} ${where}`, ...params);
  const checkBacks = (where: string, ...params: unknown[]) => q.all(checkBackRow, `${checkBackSelect} ${where}`, ...params);
  return {
    routines: {
      insert(row: RoutineRow) {
        const now = Date.now();
        q.run("INSERT INTO bot_routines(automation_id,bot_id,project_id,quiet_enabled,paused_by_hold,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
          row.automationId, row.botId, row.projectId, Number(row.quietEnabled), Number(row.pausedByHold), now, now);
      },
      get: (automationId: string) => routines("WHERE automation_id = ?", automationId).at(0) ?? null,
      forBot: (botId: string) => routines("WHERE bot_id = ? ORDER BY created_at, automation_id", botId),
      all: () => routines("ORDER BY created_at, automation_id"),
      /** Routines of a deleted bot whose BB automation could not be deleted yet (Automations was off). */
      orphans: () => routines("WHERE bot_id NOT IN (SELECT id FROM bots) ORDER BY created_at"),
      set(automationId: string, column: "paused_by_hold" | "quiet_enabled", value: boolean) {
        q.run(`UPDATE bot_routines SET ${column} = ?, updated_at = ? WHERE automation_id = ?`, Number(value), Date.now(), automationId);
      },
      delete(automationId: string) {
        q.transaction(() => {
          q.run("DELETE FROM bot_routine_runs WHERE automation_id = ?", automationId);
          q.run("DELETE FROM bot_routines WHERE automation_id = ?", automationId);
        });
      },
    },
    runs: {
      start(row: { runKey: string; automationId: string; botId: string; threadId: string | null; manual: boolean; wasUnread: boolean; startedAt: number }) {
        q.transaction(() => {
          q.run("INSERT OR IGNORE INTO bot_routine_runs(run_key,automation_id,bot_id,thread_id,manual,was_unread,status,started_at) VALUES (?,?,?,?,?,?,'running',?)",
            row.runKey, row.automationId, row.botId, row.threadId, Number(row.manual), Number(row.wasUnread), row.startedAt);
          q.run("DELETE FROM bot_routine_runs WHERE automation_id = ? AND run_key NOT IN (SELECT run_key FROM bot_routine_runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)",
            row.automationId, row.automationId, ROUTINE_RUNS_KEPT);
        });
      },
      /** The run a thread is executing now, if any: a routine's own thread, or a bot conversation a routine targets. */
      runningForThread: (threadId: string) => runs("WHERE thread_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1", threadId).at(0) ?? null,
      /** The thread's running run, else its newest. */
      latestForThread: (threadId: string) => runs("WHERE thread_id = ? ORDER BY status = 'running' DESC, started_at DESC LIMIT 1", threadId).at(0) ?? null,
      /** A Run now this plugin started whose thread BB has not dispatched yet. */
      unattachedManual: (automationId: string) => runs("WHERE automation_id = ? AND thread_id IS NULL AND status = 'running' AND manual = 1 AND started_at >= ? ORDER BY started_at DESC LIMIT 1",
        automationId, Date.now() - MANUAL_ATTACH_WINDOW_MS).at(0) ?? null,
      /** A pre-recorded Run now that BB answered with a run already going (single-flight): it never ran. */
      delete(runKey: string) { q.run("DELETE FROM bot_routine_runs WHERE run_key = ?", runKey); },
      attach(runKey: string, threadId: string, wasUnread: boolean) { q.run("UPDATE bot_routine_runs SET thread_id = ?, was_unread = ? WHERE run_key = ?", threadId, Number(wasUnread), runKey); },
      noteNoUpdate(runKey: string, reason: string) { q.run("UPDATE bot_routine_runs SET quiet_reason = ? WHERE run_key = ? AND status = 'running'", reason, runKey); },
      /** Settles a running run; `quiet` is still written for builds that read it instead of the status. */
      finish(runKey: string, status: Exclude<RoutineRunStatus, "running">, summary: string | null, manual: boolean | null = null) {
        return q.run("UPDATE bot_routine_runs SET status = ?, quiet = ?, summary = ?, manual = COALESCE(?, manual), finished_at = ? WHERE run_key = ? AND status = 'running'",
          status, Number(status === "quiet"), summary, manual === null ? null : Number(manual), Date.now(), runKey) > 0;
      },
      markNotified(runKey: string) { q.run("UPDATE bot_routine_runs SET notified = 1 WHERE run_key = ?", runKey); },
      forAutomation: (automationId: string, limit: number) => q.all(runViewRow, `SELECT ${runViewColumns} FROM bot_routine_runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`, automationId, limit),
      /** Whether a push already reached someone for the failure streak this run continues. */
      streakNotified(automationId: string, runKey: string) {
        const settled = q.all(z.object({ status: z.string(), notified: sqlBool }), "SELECT status, notified FROM bot_routine_runs WHERE automation_id = ? AND run_key != ? AND status != 'running' ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC LIMIT ?", automationId, runKey, ROUTINE_RUNS_KEPT);
        for (const row of settled) {
          if (row.status === "failed" && row.notified) return true;
          if (row.status !== "failed" && row.status !== "skipped") return false;
        }
        return false;
      },
    },
    checkBacks: {
      insert(row: { id: string; automationId: string; botId: string; threadId: string; projectId: string; dueAt: number; note: string; condition: string | null; createdAt: number }) {
        q.run("INSERT INTO bot_check_backs(id,automation_id,bot_id,thread_id,project_id,message_id,due_at,note,condition,status,paused_by_hold,created_at) VALUES (?,?,?,?,?,NULL,?,?,?,'pending',0,?)",
          row.id, row.automationId, row.botId, row.threadId, row.projectId, row.dueAt, row.note, row.condition, row.createdAt);
      },
      get: (id: string) => checkBacks("WHERE id = ?", id).at(0) ?? null,
      byAutomation: (automationId: string) => checkBacks("WHERE automation_id = ?", automationId).at(0) ?? null,
      forThread: (threadId: string) => checkBacks("WHERE thread_id = ? ORDER BY created_at, id", threadId),
      pendingForBot: (botId: string) => checkBacks("WHERE bot_id = ? AND status = 'pending' ORDER BY due_at", botId),
      openForBot: (botId: string) => checkBacks(`WHERE bot_id = ? AND ${OPEN}`, botId),
      pendingCount: (column: "thread_id" | "bot_id", value: string) => q.one(z.object({ n: z.number() }), `SELECT COUNT(*) AS n FROM bot_check_backs WHERE ${column} = ? AND status = 'pending'`, value)?.n ?? 0,
      /** Every follow-up admitted to the thread's current turn: two that land in one turn settle together. */
      firingForThread: (threadId: string) => checkBacks("WHERE thread_id = ? AND status = 'firing' ORDER BY due_at", threadId),
      /** Open check-backs of a deleted bot whose BB automation could not be deleted yet. */
      orphans: () => checkBacks(`WHERE ${OPEN} AND bot_id NOT IN (SELECT id FROM bots)`),
      delete(id: string) { q.run("DELETE FROM bot_check_backs WHERE id = ?", id); },
      unanchored: (threadId: string, before: number) => checkBacks("WHERE thread_id = ? AND message_id IS NULL AND created_at <= ?", threadId, before),
      anchor(id: string, messageId: string) { q.run("UPDATE bot_check_backs SET message_id = ? WHERE id = ? AND message_id IS NULL", messageId, id); },
      /** Moves a check-back to `status` (only from `from`, when given); a settled one trims its thread's settled history. */
      setStatus(id: string, status: CheckBackStatus, from?: CheckBackStatus) {
        const finished = status === "pending" || status === "firing" ? null : Date.now();
        const changed = q.run(`UPDATE bot_check_backs SET status = ?, finished_at = ? WHERE id = ?${from === undefined ? "" : " AND status = ?"}`, status, finished, id, ...(from === undefined ? [] : [from])) > 0;
        const threadId = changed && finished !== null ? q.one(z.object({ threadId: z.string() }), "SELECT thread_id AS threadId FROM bot_check_backs WHERE id = ?", id)?.threadId : undefined;
        if (threadId !== undefined) {
          q.run(`DELETE FROM bot_check_backs WHERE thread_id = ? AND NOT ${OPEN} AND id NOT IN (SELECT id FROM bot_check_backs WHERE thread_id = ? AND NOT ${OPEN} ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
            threadId, threadId, CHECK_BACKS_KEPT_PER_THREAD);
        }
        return changed;
      },
      setPausedByHold(id: string, held: boolean) { q.run("UPDATE bot_check_backs SET paused_by_hold = ? WHERE id = ?", Number(held), id); },
      setDueAt(id: string, dueAt: number) { q.run("UPDATE bot_check_backs SET due_at = ? WHERE id = ?", dueAt, id); },
    },
    holds: {
      list: () => q.all(holdRow, "SELECT kind, target_id AS targetId, paused_at AS pausedAt FROM pause_holds ORDER BY paused_at, kind, target_id"),
      has: (kind: PauseScope, targetId: string) => q.one(z.unknown(), "SELECT 1 FROM pause_holds WHERE kind = ? AND target_id = ?", kind, targetId) !== null,
      add(kind: PauseScope, targetId: string) { q.run("INSERT OR IGNORE INTO pause_holds(kind,target_id,paused_at,reason) VALUES (?,?,?,NULL)", kind, targetId, Date.now()); },
      remove(kind: PauseScope, targetId: string) { q.run("DELETE FROM pause_holds WHERE kind = ? AND target_id = ?", kind, targetId); },
    },
    /**
     * Everything this plugin recorded about a deleted bot. The caller deletes the BB automations first;
     * `pendingCleanup` names the ones BB could not delete yet (Automations off), whose rows stay as
     * orphans until a later sweep deletes them, so they never run as plain BB automations.
     */
    forgetBot(botId: string, pendingCleanup: ReadonlySet<string> = new Set()) {
      q.run("DELETE FROM bot_routine_runs WHERE bot_id = ?", botId);
      for (const table of ["bot_routines", "bot_check_backs"]) {
        for (const { id } of q.all(z.object({ id: z.string() }), `SELECT automation_id AS id FROM ${table} WHERE bot_id = ?`, botId)) {
          if (!pendingCleanup.has(id)) q.run(`DELETE FROM ${table} WHERE automation_id = ?`, id);
        }
      }
      q.run("DELETE FROM pause_holds WHERE kind IN ('bot','routines') AND target_id = ?", botId);
    },
    forgetSection(sectionId: string) { q.run("DELETE FROM pause_holds WHERE kind = 'section' AND target_id = ?", sectionId); },
  };
}
