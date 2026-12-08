// The plugin's own records for Wave 3 (migrations #31–34): which BB automations are bot routines or
// check-backs, how each routine run settled, and the pause holds. The schedules themselves live in BB's
// automations plugin; nothing here fires anything.
import { z } from "zod";
import { createStatementCache, sqlBool, type Db } from "./sql-store";

const runStatusSchema = z.enum(["running", "quiet", "reported", "failed", "skipped"]);
const checkBackStatusSchema = z.enum(["pending", "firing", "done", "cancelled", "failed"]);
const holdKindSchema = z.enum(["bot", "routines", "section", "all"]);

const routineRowSchema = z.object({
  automationId: z.string(),
  botId: z.string(),
  projectId: z.string(),
  quietEnabled: sqlBool,
  pausedByHold: sqlBool,
  createdAt: z.number(),
  updatedAt: z.number(),
});
const routineRunRowSchema = z.object({
  runKey: z.string(),
  automationId: z.string(),
  botId: z.string(),
  threadId: z.string().nullable(),
  manual: sqlBool,
  quiet: sqlBool,
  quietReason: z.string().nullable(),
  wasUnread: sqlBool,
  status: runStatusSchema,
  summary: z.string().nullable(),
  notified: sqlBool,
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});
const checkBackRowSchema = z.object({
  id: z.string(),
  automationId: z.string(),
  botId: z.string(),
  threadId: z.string(),
  projectId: z.string(),
  messageId: z.string().nullable(),
  dueAt: z.number(),
  note: z.string(),
  condition: z.string().nullable(),
  status: checkBackStatusSchema,
  pausedByHold: sqlBool,
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
});
const pauseHoldRowSchema = z.object({
  kind: holdKindSchema,
  targetId: z.string(),
  pausedAt: z.number(),
  reason: z.string().nullable(),
});
const countRowSchema = z.object({ n: z.number() });
const threadIdRowSchema = z.object({ threadId: z.string() });
const idRowSchema = z.object({ id: z.string() });

export type RoutineRow = z.infer<typeof routineRowSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;
export type RoutineRunRow = z.infer<typeof routineRunRowSchema>;
export type CheckBackStatus = z.infer<typeof checkBackStatusSchema>;
export type CheckBackRow = z.infer<typeof checkBackRowSchema>;
export type HoldKind = z.infer<typeof holdKindSchema>;
export type PauseHold = z.infer<typeof pauseHoldRowSchema>;
export const ALL_TARGET = "*";

const routineSelect = "SELECT automation_id AS automationId, bot_id AS botId, project_id AS projectId, quiet_enabled AS quietEnabled, paused_by_hold AS pausedByHold, created_at AS createdAt, updated_at AS updatedAt FROM bot_routines";
const runSelect = "SELECT run_key AS runKey, automation_id AS automationId, bot_id AS botId, thread_id AS threadId, manual, quiet, quiet_reason AS quietReason, was_unread AS wasUnread, status, summary, notified, started_at AS startedAt, finished_at AS finishedAt FROM bot_routine_runs";
const checkBackSelect = "SELECT id, automation_id AS automationId, bot_id AS botId, thread_id AS threadId, project_id AS projectId, message_id AS messageId, due_at AS dueAt, note, condition, status, paused_by_hold AS pausedByHold, created_at AS createdAt, finished_at AS finishedAt FROM bot_check_backs";

/** Runs kept per routine: enough history for the drawer, bounded so a 5-minute routine never grows the database. */
export const ROUTINE_RUNS_KEPT = 200;
/** Settled check-backs kept per thread for their inline lines; pending ones are never trimmed. */
export const CHECK_BACKS_KEPT_PER_THREAD = 50;
/** A Run now that BB has not dispatched within this window never claims a later scheduled run. */
export const MANUAL_ATTACH_WINDOW_MS = 10 * 60_000;

export function createRoutineStore(db: Db) {
  const sql = createStatementCache(db);
  return {
    routines: {
      insert(row: Omit<RoutineRow, "pausedByHold" | "createdAt" | "updatedAt"> & { pausedByHold?: boolean; now?: number }) {
        const now = row.now ?? Date.now();
        sql.run("INSERT INTO bot_routines(automation_id,bot_id,project_id,quiet_enabled,paused_by_hold,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
          row.automationId, row.botId, row.projectId, row.quietEnabled ? 1 : 0, row.pausedByHold ? 1 : 0, now, now);
      },
      get: (automationId: string) => sql.get(`${routineSelect} WHERE automation_id = ?`, routineRowSchema, automationId) ?? null,
      forBot: (botId: string) => sql.all(`${routineSelect} WHERE bot_id = ? ORDER BY created_at, automation_id`, routineRowSchema, botId),
      all: () => sql.all(`${routineSelect} ORDER BY created_at, automation_id`, routineRowSchema),
      /** Routines of a deleted bot whose BB automation could not be deleted yet (Automations was off). */
      orphans: () => sql.all(`${routineSelect} WHERE bot_id NOT IN (SELECT id FROM bots) ORDER BY created_at`, routineRowSchema),
      setPausedByHold(automationId: string, held: boolean) { sql.run("UPDATE bot_routines SET paused_by_hold = ?, updated_at = ? WHERE automation_id = ?", held ? 1 : 0, Date.now(), automationId); },
      setQuiet(automationId: string, quiet: boolean) { sql.run("UPDATE bot_routines SET quiet_enabled = ?, updated_at = ? WHERE automation_id = ?", quiet ? 1 : 0, Date.now(), automationId); },
      setProject(automationId: string, projectId: string) { sql.run("UPDATE bot_routines SET project_id = ?, updated_at = ? WHERE automation_id = ?", projectId, Date.now(), automationId); },
      delete(automationId: string) {
        db.transaction(() => {
          sql.run("DELETE FROM bot_routine_runs WHERE automation_id = ?", automationId);
          sql.run("DELETE FROM bot_routines WHERE automation_id = ?", automationId);
        }).immediate();
      },
    },
    runs: {
      start(row: { runKey: string; automationId: string; botId: string; threadId: string | null; manual: boolean; wasUnread?: boolean; startedAt?: number }) {
        db.transaction(() => {
          sql.run("INSERT OR IGNORE INTO bot_routine_runs(run_key,automation_id,bot_id,thread_id,manual,was_unread,status,started_at) VALUES (?,?,?,?,?,?,'running',?)",
            row.runKey, row.automationId, row.botId, row.threadId, row.manual ? 1 : 0, row.wasUnread ? 1 : 0, row.startedAt ?? Date.now());
          sql.run("DELETE FROM bot_routine_runs WHERE automation_id = ? AND run_key NOT IN (SELECT run_key FROM bot_routine_runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)",
            row.automationId, row.automationId, ROUTINE_RUNS_KEPT);
        }).immediate();
      },
      get: (runKey: string) => sql.get(`${runSelect} WHERE run_key = ?`, routineRunRowSchema, runKey) ?? null,
      /** The run a thread is executing now, if any: a routine's own thread, or a bot conversation a routine targets. */
      runningForThread: (threadId: string) => sql.get(`${runSelect} WHERE thread_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`, routineRunRowSchema, threadId) ?? null,
      /** A Run now this plugin started whose thread BB has not dispatched yet. */
      unattachedManual: (automationId: string, now = Date.now()) => sql.get(`${runSelect} WHERE automation_id = ? AND thread_id IS NULL AND status = 'running' AND manual = 1 AND started_at >= ? ORDER BY started_at DESC LIMIT 1`, routineRunRowSchema, automationId, now - MANUAL_ATTACH_WINDOW_MS) ?? null,
      /** A pre-recorded Run now that BB answered with a run already going (single-flight): it never ran. */
      delete(runKey: string) { sql.run("DELETE FROM bot_routine_runs WHERE run_key = ?", runKey); },
      forThreadAny: (threadId: string) => sql.get(`${runSelect} WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1`, routineRunRowSchema, threadId) ?? null,
      attach(runKey: string, threadId: string, wasUnread: boolean) { sql.run("UPDATE bot_routine_runs SET thread_id = ?, was_unread = ? WHERE run_key = ?", threadId, wasUnread ? 1 : 0, runKey); },
      noteNoUpdate(runKey: string, reason: string) { sql.run("UPDATE bot_routine_runs SET quiet_reason = ? WHERE run_key = ? AND status = 'running'", reason, runKey); },
      finish(runKey: string, result: { status: Exclude<RunStatus, "running">; quiet: boolean; summary: string | null; manual?: boolean; finishedAt?: number }) {
        return sql.run("UPDATE bot_routine_runs SET status = ?, quiet = ?, summary = ?, manual = CASE WHEN ? IS NULL THEN manual ELSE ? END, finished_at = ? WHERE run_key = ? AND status = 'running'",
          result.status, result.quiet ? 1 : 0, result.summary, result.manual === undefined ? null : 1, result.manual ? 1 : 0, result.finishedAt ?? Date.now(), runKey).changes > 0;
      },
      markNotified(runKey: string) { sql.run("UPDATE bot_routine_runs SET notified = 1 WHERE run_key = ?", runKey); },
      forAutomation: (automationId: string, limit = 20) => sql.all(`${runSelect} WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`, routineRunRowSchema, automationId, Math.max(1, Math.min(limit, ROUTINE_RUNS_KEPT))),
      /** The settled run before this one, for "first failure in a streak". */
      previousSettled: (automationId: string, runKey: string) =>
        sql.get(`${runSelect} WHERE automation_id = ? AND run_key != ? AND status != 'running' ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC LIMIT 1`, routineRunRowSchema, automationId, runKey) ?? null,
      running: () => sql.all(`${runSelect} WHERE status = 'running'`, routineRunRowSchema),
      /** Whether a push already reached someone for the failure streak this run continues. */
      streakNotified(automationId: string, runKey: string) {
        const rows = sql.all(`${runSelect} WHERE automation_id = ? AND run_key != ? AND status != 'running' ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC LIMIT ?`, routineRunRowSchema, automationId, runKey, ROUTINE_RUNS_KEPT);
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
        sql.run("INSERT INTO bot_check_backs(id,automation_id,bot_id,thread_id,project_id,message_id,due_at,note,condition,status,paused_by_hold,created_at) VALUES (?,?,?,?,?,NULL,?,?,?,?,0,?)",
          row.id, row.automationId, row.botId, row.threadId, row.projectId, row.dueAt, row.note, row.condition, row.status ?? "pending", row.createdAt);
      },
      get: (id: string) => sql.get(`${checkBackSelect} WHERE id = ?`, checkBackRowSchema, id) ?? null,
      byAutomation: (automationId: string) => sql.get(`${checkBackSelect} WHERE automation_id = ?`, checkBackRowSchema, automationId) ?? null,
      forThread: (threadId: string) => sql.all(`${checkBackSelect} WHERE thread_id = ? ORDER BY created_at, id`, checkBackRowSchema, threadId),
      pendingForBot: (botId: string) => sql.all(`${checkBackSelect} WHERE bot_id = ? AND status = 'pending' ORDER BY due_at`, checkBackRowSchema, botId),
      pendingAll: () => sql.all(`${checkBackSelect} WHERE status = 'pending' ORDER BY due_at`, checkBackRowSchema),
      openForBot: (botId: string) => sql.all(`${checkBackSelect} WHERE bot_id = ? AND status IN ('pending','firing')`, checkBackRowSchema, botId),
      pendingCount: (column: "thread_id" | "bot_id", value: string) => sql.get(`SELECT COUNT(*) AS n FROM bot_check_backs WHERE ${column} = ? AND status = 'pending'`, countRowSchema, value)?.n ?? 0,
      firingForThread: (threadId: string) => sql.get(`${checkBackSelect} WHERE thread_id = ? AND status = 'firing' ORDER BY due_at DESC LIMIT 1`, checkBackRowSchema, threadId) ?? null,
      /** Every follow-up admitted to the thread's current turn: two that land in one turn settle together. */
      firingAllForThread: (threadId: string) => sql.all(`${checkBackSelect} WHERE thread_id = ? AND status = 'firing' ORDER BY due_at`, checkBackRowSchema, threadId),
      /** Open check-backs of a deleted bot whose BB automation could not be deleted yet. */
      orphans: () => sql.all(`${checkBackSelect} WHERE status IN ('pending','firing') AND bot_id NOT IN (SELECT id FROM bots)`, checkBackRowSchema),
      delete(id: string) { sql.run("DELETE FROM bot_check_backs WHERE id = ?", id); },
      unanchored: (threadId: string, before: number) => sql.all(`${checkBackSelect} WHERE thread_id = ? AND message_id IS NULL AND created_at <= ?`, checkBackRowSchema, threadId, before),
      anchor(id: string, messageId: string) { sql.run("UPDATE bot_check_backs SET message_id = ? WHERE id = ? AND message_id IS NULL", messageId, id); },
      setStatus(id: string, status: CheckBackStatus, from?: readonly CheckBackStatus[]) {
        const finished = status === "pending" || status === "firing" ? null : Date.now();
        const guard = from?.length ? ` AND status IN (${from.map(() => "?").join(",")})` : "";
        const changed = sql.run(`UPDATE bot_check_backs SET status = ?, finished_at = ? WHERE id = ?${guard}`, status, finished, id, ...(from ?? [])).changes > 0;
        if (changed && finished !== null) {
          const threadId = sql.get("SELECT thread_id AS threadId FROM bot_check_backs WHERE id = ?", threadIdRowSchema, id)?.threadId;
          if (threadId) sql.run("DELETE FROM bot_check_backs WHERE thread_id = ? AND status NOT IN ('pending','firing') AND id NOT IN (SELECT id FROM bot_check_backs WHERE thread_id = ? AND status NOT IN ('pending','firing') ORDER BY created_at DESC, rowid DESC LIMIT ?)",
            threadId, threadId, CHECK_BACKS_KEPT_PER_THREAD);
        }
        return changed;
      },
      setPausedByHold(id: string, held: boolean) { sql.run("UPDATE bot_check_backs SET paused_by_hold = ? WHERE id = ?", held ? 1 : 0, id); },
      setDueAt(id: string, dueAt: number) { sql.run("UPDATE bot_check_backs SET due_at = ? WHERE id = ?", dueAt, id); },
    },
    holds: {
      any: () => sql.prepare("SELECT 1 FROM pause_holds LIMIT 1").get() !== undefined,
      list: () => sql.all("SELECT kind, target_id AS targetId, paused_at AS pausedAt, reason FROM pause_holds ORDER BY paused_at, kind, target_id", pauseHoldRowSchema),
      has: (kind: HoldKind, targetId: string) => sql.prepare("SELECT 1 FROM pause_holds WHERE kind = ? AND target_id = ?").get(kind, targetId) !== undefined,
      add(kind: HoldKind, targetId: string, reason: string | null = null) {
        return sql.run("INSERT OR IGNORE INTO pause_holds(kind,target_id,paused_at,reason) VALUES (?,?,?,?)", kind, targetId, Date.now(), reason).changes > 0;
      },
      remove(kind: HoldKind, targetId: string) { return sql.run("DELETE FROM pause_holds WHERE kind = ? AND target_id = ?", kind, targetId).changes > 0; },
    },
    /**
     * Everything this plugin recorded about a deleted bot. The caller deletes the BB automations first;
     * `pendingCleanup` names the ones BB could not delete yet (Automations off), whose rows stay as
     * orphans until a later sweep deletes them, so they never run as plain BB automations.
     */
    forgetBot(botId: string, pendingCleanup: ReadonlySet<string> = new Set()) {
      sql.run("DELETE FROM bot_routine_runs WHERE bot_id = ?", botId);
      for (const row of sql.all("SELECT automation_id AS id FROM bot_routines WHERE bot_id = ?", idRowSchema, botId)) {
        if (!pendingCleanup.has(row.id)) sql.run("DELETE FROM bot_routines WHERE automation_id = ?", row.id);
      }
      for (const row of sql.all("SELECT automation_id AS id FROM bot_check_backs WHERE bot_id = ?", idRowSchema, botId)) {
        if (!pendingCleanup.has(row.id)) sql.run("DELETE FROM bot_check_backs WHERE automation_id = ?", row.id);
      }
      sql.run("DELETE FROM pause_holds WHERE kind IN ('bot','routines') AND target_id = ?", botId);
    },
    forgetSection(sectionId: string) { sql.run("DELETE FROM pause_holds WHERE kind = 'section' AND target_id = ?", sectionId); },
  };
}
export type RoutineStore = ReturnType<typeof createRoutineStore>;
