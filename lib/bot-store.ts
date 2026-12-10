import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { metadataSchema, sectionSchema, type BotMetadata, type BotSection, type HarnessLink } from "../contract";
import type { SegmentRule } from "./segments";
import type { MemoryActor, MemoryJournalEntry } from "./memory/journal";
import { createRoutineStore } from "./routine-store";
import { safeJsonParse } from "./boundary";
import { createStatementCache } from "./sql-store";
import { APPROVALS_KEY_PREFIX, EMPTY_APPROVALS, storedApprovalsSchema, type StoredApprovals } from "./approvals";

const dataRowSchema = z.object({ data: z.string() });
const botWithPrefsRowSchema = z.object({
  id: z.string(),
  data: z.string(),
  favorite_models: z.string().nullable(),
  prefer_switchable: z.number().nullable(),
});
type BotWithPrefsRow = z.infer<typeof botWithPrefsRowSchema>;
const botIdSnakeRowSchema = z.object({ bot_id: z.string() });
const botIdRowSchema = z.object({ botId: z.string() });
const idRowSchema = z.object({ id: z.string() });
const threadIdRowSchema = z.object({ threadId: z.string() });
const bindingRowSchema = z.object({ threadId: z.string(), botId: z.string() });
const boundAtRowSchema = z.object({ boundAt: z.number() });
const projectOwnershipRowSchema = z.object({ projectId: z.string(), botId: z.string(), assignedAt: z.number() });
const prevOwnerRowSchema = z.object({ projectId: z.string(), assignedAt: z.number() });
const skillHomePinRowSchema = z.object({
  threadId: z.string(), botId: z.string(), hostId: z.string(), providerId: z.string(), homePath: z.string(), createdAt: z.number(),
});
const keyDataRowSchema = z.object({ key: z.string(), data: z.string() });
const harnessLinkRowSchema = z.object({
  threadId: z.string(),
  sourceThreadId: z.string(),
  fromProviderId: z.string(),
  providerId: z.string(),
  fromModel: z.string(),
  model: z.string(),
  switchedAt: z.number(),
  reason: z.enum(["manual", "usage-limit", "provider-error", "model-removed"]).optional(),
});
const pendingStartRowSchema = z.object({ botId: z.string(), projectId: z.string().nullable() });
const journalSizeRowSchema = z.object({ seq: z.number(), size: z.number() });
const journalRowSchema = z.object({
  id: z.string(),
  bot_id: z.string(),
  at: z.number(),
  path: z.string(),
  actor: z.enum(["bot", "person", "import"]),
  via: z.string(),
  thread_id: z.string().nullable(),
  kind: z.enum(["created", "edited", "deleted"]),
  before_hash: z.string().nullable(),
  after_hash: z.string().nullable(),
  before_text: z.string().nullable(),
  after_text: z.string().nullable(),
  diff: z.string(),
  added: z.number(),
  removed: z.number(),
  can_revert: z.number(),
  revert_reason: z.string().nullable(),
});
const switchReasonSchema = z.enum(["manual", "usage-limit", "provider-error", "model-removed", "picker"]);
const switchRowSchema = z.object({
  id: z.string(),
  thread_id: z.string(),
  bot_id: z.string().nullable(),
  at: z.number(),
  client_request_id: z.string().nullable(),
  from_harness: z.string(),
  from_model: z.string(),
  to_harness: z.string(),
  to_model: z.string(),
  reason: switchReasonSchema,
  note_chars: z.number(),
});
const branchStateSchema = z.object({ botId: z.string(), sourceThreadId: z.string(), at: z.number() });
const branchBotIdSchema = z.object({ botId: z.string() });
const legacySnapshotSchema = z.object({ projectIds: z.array(z.string()), done: z.array(z.string()), capturedAt: z.number() });
const legacySourceSchema = z.object({ hostId: z.string(), path: z.string(), homeProjectId: z.string().nullable() });

export function createBotStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE bots (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
    "CREATE TABLE bot_threads (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id))",
    "CREATE TABLE bot_state (key TEXT PRIMARY KEY, data TEXT NOT NULL)",
    "CREATE TABLE bot_starts (token TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id), created_at INTEGER NOT NULL)",
    "CREATE TABLE bot_project_owners (project_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, assigned_at INTEGER NOT NULL)",
    "CREATE INDEX bot_project_owners_by_bot ON bot_project_owners(bot_id)",
    "ALTER TABLE bot_starts ADD COLUMN project_id TEXT",
    "CREATE TABLE thread_completion (thread_id TEXT PRIMARY KEY, completed_at INTEGER, reopened_at INTEGER)",
    // A user's explicit "No bot": stops parent/fork inheritance at this thread.
    "CREATE TABLE thread_detached (thread_id TEXT PRIMARY KEY, detached_at INTEGER NOT NULL)",
    "CREATE TABLE harness_switches (thread_id TEXT PRIMARY KEY, source_thread_id TEXT NOT NULL UNIQUE, from_provider_id TEXT NOT NULL, provider_id TEXT NOT NULL)",
    "ALTER TABLE harness_switches ADD COLUMN reason TEXT NOT NULL DEFAULT 'manual'",
    "ALTER TABLE harness_switches ADD COLUMN from_model TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE harness_switches ADD COLUMN model TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE harness_switches ADD COLUMN switched_at INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE IF NOT EXISTS thread_skill_homes (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, host_id TEXT NOT NULL, provider_id TEXT NOT NULL, home_path TEXT NOT NULL, created_at INTEGER NOT NULL)",
    // A bot's subagent (a child it spawned or adopted) the user chose to list in the sidebar.
    "CREATE TABLE IF NOT EXISTS subagent_visible (thread_id TEXT PRIMARY KEY, shown_at INTEGER NOT NULL)",
    // When a thread joined its bot, recorded from BOT-17 on: a thread that joins after segments_since is the
    // bot's own thread, not history, however old it is.
    "CREATE TABLE IF NOT EXISTS thread_bound_at (thread_id TEXT PRIMARY KEY, bound_at INTEGER NOT NULL)",
    // The Shared Founder Brain was removed. Its three tables stay: migrations are append-only by
    // position, and stored rows are kept. Nothing reads or writes them.
    "CREATE TABLE IF NOT EXISTS brain_rules (id TEXT PRIMARY KEY, lane TEXT NOT NULL CHECK (lane IN ('global','product','eng','design','growth')), rule TEXT NOT NULL, date TEXT NOT NULL, signal INTEGER NOT NULL DEFAULT 2 CHECK (signal IN (1,2,3)), source_thread_id TEXT, source_message_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS brain_bot_config (bot_id TEXT PRIMARY KEY, lane TEXT NOT NULL CHECK (lane IN ('all','product','eng','design','growth')), is_source INTEGER NOT NULL DEFAULT 1, inject INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS brain_cursors (thread_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, last_created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
    // The worker board (BOT-36): one stage per (BB Task, attached worker thread), moved by the 30-minute sweep.
    "CREATE TABLE IF NOT EXISTS worker_stages (task_id TEXT NOT NULL, thread_id TEXT NOT NULL, task_key TEXT NOT NULL, stage TEXT NOT NULL, ticks INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', pr_number INTEGER, lead_thread_id TEXT, notified_stage TEXT, notified_ticks INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL, swept_at INTEGER NOT NULL, closed_at INTEGER, PRIMARY KEY (task_id, thread_id))",
    // Idle children of a lead with no task, listed once in a lead message as "Untracked".
    "CREATE TABLE IF NOT EXISTS worker_untracked_reported (thread_id TEXT PRIMARY KEY, reported_at INTEGER NOT NULL)",
    // Memory files (BOT-40): every write to a bot's MEMORY.md, topics, archive or log, newest by rowid. Outside the
    // bot's folder so the bot cannot rewrite its own audit trail.
    "CREATE TABLE IF NOT EXISTS memory_journal (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, at INTEGER NOT NULL, path TEXT NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL, thread_id TEXT, kind TEXT NOT NULL, before_hash TEXT, after_hash TEXT, before_text TEXT, after_text TEXT, diff TEXT NOT NULL, added INTEGER NOT NULL, removed INTEGER NOT NULL, can_revert INTEGER NOT NULL, revert_reason TEXT)",
    "CREATE INDEX IF NOT EXISTS memory_journal_by_bot_path ON memory_journal(bot_id, path)",
    // Threads bound to a bot only because it owns their project (BOT-52): nobody under the bot started them,
    // so they get nothing from it. Recorded from project_defaults_since on; a later explicit binding clears it.
    "CREATE TABLE IF NOT EXISTS thread_project_default (thread_id TEXT PRIMARY KEY, bound_at INTEGER NOT NULL)",
    // Raises (BOT-48): a bot's done (green) and stuck (red) marks, and the escalations to the Chief that
    // allow stuck. Greens wait in the Chief's review queue until reviewed.
    "CREATE TABLE IF NOT EXISTS bot_raises (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, task_key TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('done','stuck','escalation')), thread_id TEXT NOT NULL, summary TEXT NOT NULL, proof TEXT, needed TEXT, out_of_scope TEXT, raised_at INTEGER NOT NULL, seen_at INTEGER, cleared_at INTEGER, notified_at INTEGER, reviewed_at INTEGER, review_outcome TEXT CHECK (review_outcome IN ('accepted','sent_back')), review_note TEXT)",
    "CREATE TABLE IF NOT EXISTS worker_reopened (thread_id TEXT PRIMARY KEY, reopened_at INTEGER NOT NULL, reported_at INTEGER)",
    // #28–29 (GrokBots v2 Wave 1): every harness or model switch on a bot conversation, both the
    // single-thread switches of bots-switchable and native-provider segment handoffs. Audit only: the
    // bridge's own state drives the switch, so a rollback of this build loses nothing but history.
    "CREATE TABLE IF NOT EXISTS switch_history (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT, at INTEGER NOT NULL, client_request_id TEXT, from_harness TEXT NOT NULL, from_model TEXT NOT NULL, to_harness TEXT NOT NULL, to_model TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', note_chars INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS switch_history_by_thread ON switch_history(thread_id, at)",
    // #30: the Provider Rail's per-bot preferences. Kept out of bots.data on purpose: main's strict bot
    // decoder skips a row with keys it does not know, so a code-only rollback must find bots.data unchanged.
    "CREATE TABLE IF NOT EXISTS bot_switchable_prefs (bot_id TEXT PRIMARY KEY, favorite_models TEXT NOT NULL DEFAULT '[]', prefer_switchable INTEGER NOT NULL DEFAULT 0)",
    // #31–34 (GrokBots v2 Wave 3): routines and check-backs, which run on BB's own automations plugin, and
    // pause holds. New tables only, with no foreign keys: a code-only rollback to Wave 1 deletes bots without
    // knowing these tables, and must never trip over a row here. bots.data stays untouched.
    // #31: the BB automations that are a bot's routines. paused_by_hold marks the ones a pause turned off,
    // so Resume turns back on exactly those and never one the person paused by hand.
    "CREATE TABLE IF NOT EXISTS bot_routines (automation_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, project_id TEXT NOT NULL, quiet_enabled INTEGER NOT NULL DEFAULT 1, paused_by_hold INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS bot_routines_by_bot ON bot_routines(bot_id)",
    // #32: each routine run as it settled: quiet (marked read, no push) or reported, and whether it was a manual Run now.
    "CREATE TABLE IF NOT EXISTS bot_routine_runs (run_key TEXT PRIMARY KEY, automation_id TEXT NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT, manual INTEGER NOT NULL DEFAULT 0, quiet INTEGER NOT NULL DEFAULT 0, quiet_reason TEXT, was_unread INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL CHECK (status IN ('running','quiet','reported','failed','skipped')), summary TEXT, notified INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER); CREATE INDEX IF NOT EXISTS bot_routine_runs_by_automation ON bot_routine_runs(automation_id, started_at); CREATE INDEX IF NOT EXISTS bot_routine_runs_by_thread ON bot_routine_runs(thread_id, status)",
    // #33: one-shot check_back follow-ups a bot scheduled in its own conversation, each a BB one-shot automation.
    "CREATE TABLE IF NOT EXISTS bot_check_backs (id TEXT PRIMARY KEY, automation_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL, message_id TEXT, due_at INTEGER NOT NULL, note TEXT NOT NULL, condition TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','firing','done','cancelled','failed')), paused_by_hold INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER); CREATE INDEX IF NOT EXISTS bot_check_backs_by_thread ON bot_check_backs(thread_id, status); CREATE INDEX IF NOT EXISTS bot_check_backs_by_bot ON bot_check_backs(bot_id, status)",
    // #34: pause holds. A bot is paused by its own hold, its section's, or the global one; 'routines' pauses only its schedules.
    "CREATE TABLE IF NOT EXISTS pause_holds (kind TEXT NOT NULL CHECK (kind IN ('bot','routines','section','all')), target_id TEXT NOT NULL, paused_at INTEGER NOT NULL, reason TEXT, PRIMARY KEY (kind, target_id))",
    // Quiet Main (docs/quiet-main-posture.md). Additive tables with no foreign keys: a code-only rollback
    // ignores them and can still delete any bot.
    // #35: bot_raise action "decide", a product decision card waiting on Dhiyaan (red on the bot's row).
    "CREATE TABLE IF NOT EXISTS bot_decisions (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, task_key TEXT, lane TEXT, thread_id TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL, recommendation TEXT, context TEXT, raised_at INTEGER NOT NULL, seen_at INTEGER, cleared_at INTEGER, answered_at INTEGER)",
    // #36: routine bb bots message relays to Main, held for one digest instead of a wake each.
    "CREATE TABLE IF NOT EXISTS bot_digest_items (id TEXT PRIMARY KEY, to_bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, from_bot_id TEXT, sender_thread_id TEXT NOT NULL, text TEXT NOT NULL, dedup_key TEXT NOT NULL, repeats INTEGER NOT NULL DEFAULT 1, queued_at INTEGER NOT NULL, last_at INTEGER NOT NULL, claimed_at INTEGER, flushed_at INTEGER, outcome TEXT)",
    // #37: what the worker board already told a lead (a Blocked worker's blocker) or Main (a stalled lead), by key.
    "CREATE TABLE IF NOT EXISTS board_alert_acks (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, alerted_at INTEGER NOT NULL)",
  ]);
  const routineRecords = createRoutineStore(db);
  const sql = createStatementCache(db);
  const stmt = sql.prepare;
  const harnessLinkColumns = "thread_id AS threadId, source_thread_id AS sourceThreadId, from_provider_id AS fromProviderId, provider_id AS providerId, from_model AS fromModel, model, switched_at AS switchedAt, reason";
  const legacySchema = metadataSchema.omit({ stateReady: true, legacyHomeProjectId: true }).extend({ homePath: z.string(), homeProjectId: z.string().nullable() }).strict();
  const raw = (id: string) => sql.get("SELECT data FROM bots WHERE id = ?", dataRowSchema, id);
  function decode(data: string): BotMetadata {
    const parsed: unknown = JSON.parse(data);
    const current = metadataSchema.safeParse(parsed);
    if (current.success) return current.data;
    const { homePath: _path, homeProjectId, ...legacy } = legacySchema.parse(parsed);
    return { ...legacy, legacyHomeProjectId: homeProjectId, stateReady: false };
  }
  const botSelectWithPrefs = "SELECT b.id, b.data, p.favorite_models, p.prefer_switchable FROM bots b LEFT JOIN bot_switchable_prefs p ON p.bot_id = b.id";
  const decodedCache = new Map<string, { data: string; fav: string | null; pref: number; bot: BotMetadata }>();
  const corruptLogged = new Map<string, string>();
  /** The Wave 1 fields live in bot_switchable_prefs (#30); bots.data never carries them. Keyed by raw row values so direct SQL edits stay coherent. */
  function decodeRow(row: BotWithPrefsRow): BotMetadata {
    const pref = row.prefer_switchable ?? 0;
    const cached = decodedCache.get(row.id);
    if (cached && cached.data === row.data && cached.fav === row.favorite_models && cached.pref === pref) {
      return { ...cached.bot };
    }
    const base = decode(row.data);
    let out: BotMetadata = base;
    if (row.favorite_models !== null || row.prefer_switchable !== null) {
      let favorites: unknown = [];
      if (row.favorite_models !== null) {
        try { favorites = JSON.parse(row.favorite_models); } catch { /* a torn value reads as no pins */ }
      }
      out = { ...base };
      if (Array.isArray(favorites) && favorites.length) out.favoriteModels = favorites.filter((key): key is string => typeof key === "string");
      if (pref) out.preferSwitchableProvider = true;
    }
    decodedCache.set(row.id, { data: row.data, fav: row.favorite_models, pref, bot: out });
    corruptLogged.delete(row.id);
    return { ...out };
  }
  const get = (id: string): BotMetadata | null => {
    const row = sql.get(`${botSelectWithPrefs} WHERE b.id = ?`, botWithPrefsRowSchema, id);
    if (!row) { decodedCache.delete(id); return null; }
    return decodeRow(row);
  };
  const list = (): BotMetadata[] => {
    const rows = sql.all(botSelectWithPrefs, botWithPrefsRowSchema);
    const liveIds = new Set<string>();
    const bots: BotMetadata[] = [];
    for (const row of rows) {
      liveIds.add(row.id);
      try {
        bots.push(decodeRow(row));
      } catch (error) {
        decodedCache.delete(row.id);
        if (corruptLogged.get(row.id) !== row.data) {
          corruptLogged.set(row.id, row.data);
          bb.log.warn(`Skipping corrupt bot row ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    for (const id of decodedCache.keys()) if (!liveIds.has(id)) decodedCache.delete(id);
    return bots.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  };
  const save = (bot: BotMetadata) => db.transaction(() => {
    const value = metadataSchema.parse(bot);
    const previous = raw(bot.id);
    if (previous) {
      const legacy = legacySchema.safeParse(JSON.parse(previous.data));
      if (legacy.success) {
        if (!state(`legacy-state:${bot.id}`)) setState(`legacy-state:${bot.id}`, { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId });
        if (!state(`legacy-record:${bot.id}`)) setState(`legacy-record:${bot.id}`, legacy.data);
      }
    }
    const { favoriteModels, preferSwitchableProvider, ...base } = value;
    stmt("INSERT INTO bots(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(value.id, JSON.stringify(base));
    if (favoriteModels?.length || preferSwitchableProvider) {
      stmt("INSERT INTO bot_switchable_prefs(bot_id,favorite_models,prefer_switchable) VALUES (?,?,?) ON CONFLICT(bot_id) DO UPDATE SET favorite_models=excluded.favorite_models, prefer_switchable=excluded.prefer_switchable")
        .run(value.id, JSON.stringify(favoriteModels ?? []), preferSwitchableProvider ? 1 : 0);
    } else stmt("DELETE FROM bot_switchable_prefs WHERE bot_id = ?").run(value.id);
    decodedCache.delete(value.id);
    return value;
  }).immediate();
  const state = (key: string): unknown => {
    const row = sql.get("SELECT data FROM bot_state WHERE key = ?", dataRowSchema, key);
    return row ? JSON.parse(row.data) : null;
  };
  const parsedState = <T>(key: string, schema: z.ZodType<T>): T | null => {
    const value = state(key);
    return value === null ? null : schema.parse(value);
  };
  const setState = (key: string, value: unknown) => { stmt("INSERT INTO bot_state(key,data) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(value)); };
  const skillHomesEnabledKey = "skill_homes_enabled_at";
  if (parsedState(skillHomesEnabledKey, z.number()) === null) setState(skillHomesEnabledKey, Date.now());
  // Bot threads created before this moment are conversation history (earlier segments); after it, only
  // harness switches add segments. Set once, at the first start of a version that knows segments.
  const segmentsSinceKey = "segments_since";
  if (parsedState(segmentsSinceKey, z.number()) === null) setState(segmentsSinceKey, Date.now());
  const projectDefaultsSinceKey = "project_defaults_since";
  if (parsedState(projectDefaultsSinceKey, z.number()) === null) setState(projectDefaultsSinceKey, Date.now());
  // Pinned bots (Wave 5): an ordered list in bot_state, never in bots.data, so a code-only rollback reads every row.
  const pins = (): string[] => {
    const value = state(PINS_KEY);
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  };
  const owner = (threadId: string): string | null => sql.get("SELECT bot_id FROM bot_threads WHERE thread_id = ?", botIdSnakeRowSchema, threadId)?.bot_id ?? null;
  const bind = (threadId: string, botId: string) => {
    if (!get(botId)) throw new Error("Bot no longer exists");
    const existing = owner(threadId);
    if (existing && existing !== botId) throw new Error("Conversation already belongs to another bot");
    const inserted = stmt("INSERT OR IGNORE INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run(threadId, botId).changes > 0;
    if (inserted) {
      stmt("INSERT OR REPLACE INTO thread_bound_at(thread_id,bound_at) VALUES (?,?)").run(threadId, Date.now());
      stmt("DELETE FROM thread_project_default WHERE thread_id = ?").run(threadId);
    }
    stmt("DELETE FROM thread_detached WHERE thread_id = ?").run(threadId);
  };
  const detached = (threadId: string) => stmt("SELECT 1 FROM thread_detached WHERE thread_id = ?").get(threadId) !== undefined;
  const ownerQuery = "SELECT p.project_id AS projectId, p.bot_id AS botId, p.assigned_at AS assignedAt FROM bot_project_owners p JOIN bots b ON b.id = p.bot_id WHERE EXISTS (SELECT 1 FROM json_each(b.data, '$.linkedProjectIds') j WHERE j.value = p.project_id)";
  const rawProjectOwner = (projectId: string) => sql.get("SELECT bot_id AS botId FROM bot_project_owners WHERE project_id = ?", botIdRowSchema, projectId);
  const projectOwner = (projectId: string) => sql.get(`${ownerQuery} AND p.project_id = ?`, projectOwnershipRowSchema, projectId);
  const projectOwners = () => sql.all(`${ownerQuery} ORDER BY p.project_id`, projectOwnershipRowSchema);
  const ownedProjects = (botId: string) => sql.all(`${ownerQuery} AND p.bot_id = ? ORDER BY p.project_id`, projectOwnershipRowSchema, botId).map((entry) => entry.projectId);
  const skillHomePin = (threadId: string): ThreadSkillHomePin | null => sql.get("SELECT thread_id AS threadId, bot_id AS botId, host_id AS hostId, provider_id AS providerId, home_path AS homePath, created_at AS createdAt FROM thread_skill_homes WHERE thread_id = ?", skillHomePinRowSchema, threadId) ?? null;
  const pinSkillHome = (pin: Omit<ThreadSkillHomePin, "createdAt"> & { createdAt?: number }): ThreadSkillHomePin => {
    stmt("INSERT OR IGNORE INTO thread_skill_homes(thread_id,bot_id,host_id,provider_id,home_path,created_at) VALUES (?,?,?,?,?,?)")
      .run(pin.threadId, pin.botId, pin.hostId, pin.providerId, pin.homePath, pin.createdAt ?? Date.now());
    return skillHomePin(pin.threadId)!;
  };
  const moveSkillHome = (threadId: string, botId: string, homePath: string) => {
    stmt("UPDATE thread_skill_homes SET bot_id = ?, home_path = ? WHERE thread_id = ?").run(botId, homePath, threadId);
  };
  function saveWithProjects(bot: BotMetadata, desiredOwners?: string[]) {
    return db.transaction(() => {
      const previous = sql.all("SELECT project_id AS projectId, assigned_at AS assignedAt FROM bot_project_owners WHERE bot_id = ?", prevOwnerRowSchema, bot.id);
      const validPrevious = new Set(ownedProjects(bot.id));
      const desired = desiredOwners ?? [...validPrevious].filter((id) => bot.linkedProjectIds.includes(id));
      if (new Set(desired).size !== desired.length || desired.some((id) => !bot.linkedProjectIds.includes(id))) throw new Error("Every owned project must be linked exactly once");
      for (const projectId of desired) {
        const current = rawProjectOwner(projectId);
        if (current && current.botId !== bot.id) throw new Error(`Project already owned by ${get(current.botId)?.name ?? current.botId}. Release that ownership first.`);
      }
      const value = save(bot);
      db.prepare("DELETE FROM bot_project_owners WHERE bot_id = ?").run(bot.id);
      const insert = db.prepare("INSERT INTO bot_project_owners(project_id,bot_id,assigned_at) VALUES (?,?,?)");
      for (const projectId of desired) insert.run(projectId, bot.id, previous.find((entry) => entry.projectId === projectId && validPrevious.has(projectId))?.assignedAt ?? Date.now());
      return value;
    }).immediate();
  }
  return {
    get, list, save, state, parsedState, setState, owner, bind, detached, projectOwner,
    /** A conversation branched from one of the bot's (bot menu → Branch conversation), kept in bot_state: never in
     * bots.data, and an unknown key to old code. Counts only while the thread is still bound to that bot. */
    branchOf(threadId: string): { botId: string; sourceThreadId: string; at: number } | null {
      const branch = parsedState(`${BRANCH_KEY}${threadId}`, branchStateSchema);
      return branch && owner(threadId) === branch.botId ? branch : null;
    },
    /** Thread ids of branched conversations still bound to their bot (optionally filtered to one bot). */
    branchThreadIds(botId?: string): string[] {
      const rows = sql.all("SELECT key, data FROM bot_state WHERE substr(key, 1, ?) = ?", keyDataRowSchema, BRANCH_KEY.length, BRANCH_KEY);
      const ids: string[] = [];
      for (const row of rows) {
        const threadId = row.key.slice(BRANCH_KEY.length);
        if (!threadId) continue;
        const parsed = branchBotIdSchema.safeParse(safeJsonParse(row.data));
        if (!parsed.success) continue;
        if (botId !== undefined && parsed.data.botId !== botId) continue;
        if (owner(threadId) === parsed.data.botId) ids.push(threadId);
      }
      return ids;
    },
    recordBranch(threadId: string, botId: string, sourceThreadId: string) { setState(`${BRANCH_KEY}${threadId}`, { botId, sourceThreadId, at: Date.now() }); },
    forgetBranch(threadId: string) { db.prepare("DELETE FROM bot_state WHERE key = ?").run(`${BRANCH_KEY}${threadId}`); },
    /** The bot's approvals list (lib/approvals.ts), in bot_state so old code ignores it. A torn value reads as none. */
    approvals(botId: string): StoredApprovals {
      const parsed = storedApprovalsSchema.safeParse(state(`${APPROVALS_KEY_PREFIX}${botId}`));
      return parsed.success ? parsed.data : { ...EMPTY_APPROVALS };
    },
    setApprovals(botId: string, value: StoredApprovals) {
      if (!get(botId)) throw new Error("Bot no longer exists");
      setState(`${APPROVALS_KEY_PREFIX}${botId}`, storedApprovalsSchema.parse(value));
    },
    /** Pinned bot ids, first pinned first; ids of deleted bots are dropped. */
    pins: () => {
      const current = pins();
      if (!current.length) return [];
      const known = new Set(sql.all("SELECT id FROM bots", idRowSchema).map((row) => row.id));
      return current.filter((id) => known.has(id));
    },
    setPinned(botId: string, pinned: boolean) {
      return db.transaction(() => {
        if (!get(botId)) throw new Error("Bot no longer exists");
        const current = pins();
        const next = pinned ? (current.includes(botId) ? current : [...current, botId]) : current.filter((id) => id !== botId);
        if (next.length !== current.length) setState(PINS_KEY, next);
        return next.length !== current.length;
      }).immediate();
    },
    setDetached(threadId: string, detachedNow: boolean) {
      if (detachedNow) db.prepare("INSERT INTO thread_detached(thread_id,detached_at) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET detached_at=excluded.detached_at").run(threadId, Date.now());
      else db.prepare("DELETE FROM thread_detached WHERE thread_id = ?").run(threadId);
    },
    skillHomePin, pinSkillHome, moveSkillHome,
    skillHomesEnabledAt: () => parsedState(skillHomesEnabledKey, z.number()) ?? 0,
    segmentsSince: () => parsedState(segmentsSinceKey, z.number()) ?? 0,
    /** The hidden thread `bb bots message` names as sender when run from a bare command line (lib/plugin-send.ts). */
    standInSender: { get: () => parsedState("cli_sender_thread", z.string()), set: (threadId: string) => setState("cli_sender_thread", threadId) },
    /**
     * Whether the thread's binding is only its project owner's default: true or false when recorded,
     * null for a binding from before project_defaults_since (the caller infers it).
     */
    boundByProjectDefault(threadId: string): boolean | null {
      if (stmt("SELECT 1 FROM thread_project_default WHERE thread_id = ?").get(threadId)) return true;
      const boundAt = sql.get("SELECT bound_at AS boundAt FROM thread_bound_at WHERE thread_id = ?", boundAtRowSchema, threadId)?.boundAt;
      return boundAt !== undefined && boundAt >= (parsedState(projectDefaultsSinceKey, z.number()) ?? 0) ? false : null;
    },
    /** Threads that joined their bot at or after segments_since. */
    lateBoundIds: (): string[] => sql.all("SELECT thread_id AS id FROM thread_bound_at WHERE bound_at >= ?", idRowSchema, parsedState(segmentsSinceKey, z.number()) ?? 0).map((row) => row.id),
    /** The inputs of conversationSegments for this store (lib/segments.ts). */
    segmentRule(): SegmentRule { return { links: this.harnessLinks(), since: this.segmentsSince(), lateJoins: this.lateBoundIds(), projectDefaults: this.projectDefaultIds() }; },
    projectDefaultIds: (): string[] => sql.all("SELECT thread_id AS id FROM thread_project_default", idRowSchema).map((row) => row.id),
    /** A thread continuing a project-default thread (a handoff of it) is one too. */
    markProjectDefault(threadId: string) { stmt("INSERT OR REPLACE INTO thread_project_default(thread_id,bound_at) VALUES (?,?)").run(threadId, Date.now()); },
    harnessLink(threadId: string, direction: "previous" | "next"): HarnessLink | null {
      const column = direction === "previous" ? "thread_id" : "source_thread_id";
      return sql.get(`SELECT ${harnessLinkColumns} FROM harness_switches WHERE ${column} = ?`, harnessLinkRowSchema, threadId) ?? null;
    },
    harnessLinkBySource(sourceThreadId: string): HarnessLink | null {
      return sql.get(`SELECT ${harnessLinkColumns} FROM harness_switches WHERE source_thread_id = ?`, harnessLinkRowSchema, sourceThreadId) ?? null;
    },
    harnessLinks(): HarnessLink[] {
      return sql.all(`SELECT ${harnessLinkColumns} FROM harness_switches ORDER BY rowid`, harnessLinkRowSchema);
    },
    recordHarnessSwitch(botId: string, link: HarnessLink, placeBefore: string, projectId: string | null = null) {
      db.transaction(() => {
        bind(link.threadId, botId);
        db.prepare("INSERT INTO harness_switches (thread_id, source_thread_id, from_provider_id, provider_id, from_model, model, switched_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(link.threadId, link.sourceThreadId, link.fromProviderId, link.providerId, link.fromModel, link.model, link.switchedAt, link.reason ?? "manual");
        const bot = get(botId)!;
        const order = [...(bot.threadOrder ?? [])];
        const index = order.indexOf(placeBefore);
        order.splice(index < 0 ? order.length : index, 0, link.threadId);
        const linkedProjectIds = projectId !== null && !bot.linkedProjectIds.includes(projectId) ? [...bot.linkedProjectIds, projectId] : bot.linkedProjectIds;
        saveWithProjects({ ...bot, linkedProjectIds, threadOrder: order, updatedAt: nextTimestamp(bot.updatedAt) });
      }).immediate();
    },
    /**
     * Make a bound thread the bot's conversation (main_set, `bb bots thread new|attach`): the segment after
     * `link.sourceThreadId`, the conversation's newest one, or its first segment when `link` is null. A link
     * either end already has can only lead outside the conversation (a deleted, unbound or moved thread), so it
     * is replaced. The thread stops being a project default, which is never a segment.
     */
    recordMainSegment(botId: string, threadId: string, link: HarnessLink | null) {
      db.transaction(() => {
        if (owner(threadId) !== botId) throw new Error("Conversation does not belong to this bot");
        stmt("DELETE FROM thread_project_default WHERE thread_id = ?").run(threadId);
        if (link) {
          db.prepare("DELETE FROM harness_switches WHERE source_thread_id = ? OR thread_id = ?").run(link.sourceThreadId, threadId);
          db.prepare("INSERT INTO harness_switches (thread_id, source_thread_id, from_provider_id, provider_id, from_model, model, switched_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(threadId, link.sourceThreadId, link.fromProviderId, link.providerId, link.fromModel, link.model, link.switchedAt, link.reason ?? "manual");
        }
        const bot = get(botId)!;
        save({ ...bot, mainThreadId: threadId, updatedAt: nextTimestamp(bot.updatedAt) });
      }).immediate();
    },
    /**
     * Deletes a bot and only the plugin's own records about it. Its conversations
     * lose their binding (they become unassigned chats); BB threads, projects and
     * histories are never touched. One transaction, so a failure changes nothing.
     */
    deleteBot(id: string, pendingCleanup: ReadonlySet<string> = new Set()) {
      return db.transaction(() => {
        const bot = get(id); if (!bot) throw new Error("Bot no longer exists");
        const threadIds = sql.all("SELECT thread_id AS threadId FROM bot_threads WHERE bot_id = ?", threadIdRowSchema, id).map((row) => row.threadId);
        const clear = db.prepare("DELETE FROM thread_completion WHERE thread_id = ?");
        for (const threadId of threadIds) clear.run(threadId);
        db.prepare("DELETE FROM bot_threads WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_project_owners WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_starts WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM memory_journal WHERE bot_id = ?").run(id);
        for (const key of [`legacy-state:${id}`, `legacy-record:${id}`, `private-state-warning:${id}`, `memory-files:${id}`, `${APPROVALS_KEY_PREFIX}${id}`]) db.prepare("DELETE FROM bot_state WHERE key = ?").run(key);
        // The legacy importer must not bring back a bot the user deleted.
        const snapshot = parsedState("legacy-snapshot", legacySnapshotSchema);
        if (snapshot && bot.legacyProjectId && !snapshot.done.includes(bot.legacyProjectId)) setState("legacy-snapshot", { ...snapshot, done: [...snapshot.done, bot.legacyProjectId] });
        db.prepare("DELETE FROM bot_switchable_prefs WHERE bot_id = ?").run(id);
        routineRecords.forgetBot(id, pendingCleanup);
        // Quiet Main (#35–37): its decisions, relays held for it, and what the board told its threads. Relays it
        // sent to Main stay (they still reach Main), named by their thread instead.
        db.prepare("DELETE FROM bot_decisions WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_digest_items WHERE to_bot_id = ?").run(id);
        db.prepare("UPDATE bot_digest_items SET from_bot_id = NULL WHERE from_bot_id = ?").run(id);
        const ack = db.prepare("DELETE FROM board_alert_acks WHERE key = ? OR key LIKE ?");
        for (const threadId of threadIds) ack.run(`stall:${threadId}`, `blocked:${threadId}:%`);
        const pinned = pins();
        if (pinned.includes(id)) setState(PINS_KEY, pinned.filter((botId) => botId !== id));
        for (const threadId of threadIds) db.prepare("DELETE FROM bot_state WHERE key = ?").run(`${BRANCH_KEY}${threadId}`);
        stmt("DELETE FROM bots WHERE id = ?").run(id);
        decodedCache.delete(id);
        corruptLogged.delete(id);
        return { threadIds };
      }).immediate();
    },
    detachedIds: () => sql.all("SELECT thread_id AS threadId FROM thread_detached ORDER BY thread_id", threadIdRowSchema).map((row) => row.threadId),
    /**
     * The user's explicit choice of bot for a conversation (and the descendants that
     * moved with it). Moving or detaching is only ever this deliberate action; routing
     * never steals. Null detaches the conversation so it no longer inherits a bot.
     */
    reassign(threadId: string, threadIds: readonly string[], botId: string | null, projectId: string | null) {
      return db.transaction(() => {
        const target = botId ? get(botId) : null;
        if (botId && !target) throw new Error("Bot no longer exists");
        const moving = new Set([threadId, ...threadIds]);
        const previous = new Set([...moving].map(owner).filter((id): id is string => Boolean(id) && id !== botId));
        for (const id of previous) {
          const bot = get(id); if (!bot?.threadOrder?.some((entry) => moving.has(entry))) continue;
          save({ ...bot, threadOrder: bot.threadOrder.filter((entry) => !moving.has(entry)), updatedAt: nextTimestamp(bot.updatedAt) });
        }
        const remove = db.prepare("DELETE FROM bot_threads WHERE thread_id = ?");
        for (const id of moving) remove.run(id);
        let joined = false;
        if (target) {
          joined = projectId !== null && !target.linkedProjectIds.includes(projectId);
          if (joined) saveWithProjects({ ...target, linkedProjectIds: [...target.linkedProjectIds, projectId!], updatedAt: nextTimestamp(target.updatedAt) });
          for (const id of moving) bind(id, target.id);
        } else {
          db.prepare("INSERT INTO thread_detached(thread_id,detached_at) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET detached_at=excluded.detached_at").run(threadId, Date.now());
          const undetach = db.prepare("DELETE FROM thread_detached WHERE thread_id = ?");
          for (const id of threadIds) if (id !== threadId) undetach.run(id);
        }
        return { joined, previous: [...previous] };
      }).immediate();
    }, projectOwners, ownedProjects, saveWithProjects,
    changeProjectRole(id: string, projectId: string, action: "join" | "leave" | "own" | "release") {
      return db.transaction(() => {
        const bot = get(id); if (!bot) throw new Error("Bot no longer exists");
        const currentOwner = rawProjectOwner(projectId);
        if (action === "own" && currentOwner && currentOwner.botId !== id) throw new Error(`Project already owned by ${get(currentOwner.botId)?.name ?? currentOwner.botId}. Release that ownership first.`);
        if (action === "release" && currentOwner && currentOwner.botId !== id) throw new Error("Only this project's owner can release ownership");
        const linked = new Set(bot.linkedProjectIds);
        const owned = new Set(ownedProjects(id));
        if (action === "join" || action === "own") linked.add(projectId);
        if (action === "leave") { linked.delete(projectId); owned.delete(projectId); }
        if (action === "own") owned.add(projectId);
        if (action === "release") owned.delete(projectId);
        const releasing = (action === "leave" || action === "release") && currentOwner?.botId === id;
        const changed = releasing || JSON.stringify([...linked]) !== JSON.stringify(bot.linkedProjectIds) || JSON.stringify([...owned].sort()) !== JSON.stringify(ownedProjects(id).sort());
        if (!changed) return { bot, changed: false };
        return { bot: saveWithProjects({ ...bot, linkedProjectIds: [...linked], updatedAt: nextTimestamp(bot.updatedAt) }, [...owned]), changed: true };
      }).immediate();
    },
    mutateWithProjects(id: string, update: (current: BotMetadata) => BotMetadata, desiredOwners?: string[]): BotMetadata {
      return db.transaction(() => {
        const current = get(id); if (!current) throw new Error("Bot no longer exists");
        return saveWithProjects(update(current), desiredOwners);
      }).immediate();
    },
    adoptInherited(threadId: string, botId: string, projectId: string | null, placeFirst = false, appendAfter?: string[], placeBefore?: string) {
      return db.transaction(() => {
        const existing = owner(threadId);
        if (existing) return { botId: existing, changed: false, joined: false };
        const bot = get(botId); if (!bot) throw new Error("Bot no longer exists");
        const joined = projectId !== null && !bot.linkedProjectIds.includes(projectId);
        const order = (bot.threadOrder ?? []).filter(id => id !== threadId);
        const beforeIndex = placeBefore ? order.indexOf(placeBefore) : -1;
        if (joined || placeFirst || appendAfter || beforeIndex >= 0) saveWithProjects({ ...bot,
          linkedProjectIds: joined ? [...bot.linkedProjectIds, projectId!] : bot.linkedProjectIds,
          ...(placeFirst ? { threadOrder: [threadId, ...(bot.threadOrder ?? []).filter(id => id !== threadId)] } : {}),
          ...(beforeIndex >= 0 ? { threadOrder: [...order.slice(0, beforeIndex), threadId, ...order.slice(beforeIndex)] } : {}),
          ...(appendAfter ? { threadOrder: [...new Set([...(bot.threadOrder ?? []), ...appendAfter].filter(id => id !== threadId)), threadId] } : {}),
          updatedAt: nextTimestamp(bot.updatedAt),
        });
        bind(threadId, botId);
        return { botId, changed: true, joined };
      }).immediate();
    },
    bindProjectDefault(threadId: string, projectId: string, createdAt: number): string | null {
      return db.transaction(() => {
        if (owner(threadId)) return owner(threadId);
        const project = projectOwner(projectId);
        // Treat the claim's entire millisecond conservatively: a pre-existing
        // pending thread can share its timestamp with the ownership change.
        if (!project || createdAt <= project.assignedAt) return null;
        bind(threadId, project.botId);
        db.prepare("INSERT OR REPLACE INTO thread_project_default(thread_id,bound_at) VALUES (?,?)").run(threadId, Date.now());
        return project.botId;
      }).immediate();
    },
    databasePath: db.name,
    /** Wave 3: routines, routine runs, check-backs and pause holds (migrations #31–34). */
    routines: routineRecords,
    deleteState(key: string) { db.prepare("DELETE FROM bot_state WHERE key = ?").run(key); },
    memoryJournal: {
      insert(entry: MemoryJournalEntry) {
        db.transaction(() => {
          db.prepare("INSERT INTO memory_journal(id,bot_id,at,path,actor,via,thread_id,kind,before_hash,after_hash,before_text,after_text,diff,added,removed,can_revert,revert_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(entry.id, entry.botId, entry.at, entry.path, entry.actor, entry.via, entry.threadId ?? null, entry.kind, entry.beforeHash, entry.afterHash, entry.before, entry.after, entry.diff, entry.added, entry.removed, entry.canRevert ? 1 : 0, entry.revertUnavailableReason ?? null);
          // Bounded per bot: the newest MEMORY_JOURNAL_MAX_ROWS rows, within MEMORY_JOURNAL_MAX_CHARS of kept text.
          const sizes = sql.all("SELECT rowid AS seq, COALESCE(length(before_text),0) + COALESCE(length(after_text),0) + length(diff) AS size FROM memory_journal WHERE bot_id = ? ORDER BY rowid DESC", journalSizeRowSchema, entry.botId);
          let total = 0;
          const cut = sizes.findIndex((row, index) => (total += row.size) > MEMORY_JOURNAL_MAX_CHARS && index > 0 || index >= MEMORY_JOURNAL_MAX_ROWS);
          if (cut > 0) db.prepare("DELETE FROM memory_journal WHERE bot_id = ? AND rowid <= ?").run(entry.botId, sizes[cut]!.seq);
        }).immediate();
      },
      list: (botId: string, limit: number) => sql.all(`${journalSelect} WHERE bot_id = ? ORDER BY rowid DESC LIMIT ?`, journalRowSchema, botId, Math.max(1, Math.min(limit, MEMORY_JOURNAL_MAX_ROWS))).map(journalEntry),
      get: (botId: string, id: string) => { const row = sql.get(`${journalSelect} WHERE bot_id = ? AND id = ?`, journalRowSchema, botId, id); return row ? journalEntry(row) : null; },
      last: (botId: string, path: string) => { const row = sql.get(`${journalSelect} WHERE bot_id = ? AND path = ? ORDER BY rowid DESC LIMIT 1`, journalRowSchema, botId, path); return row ? journalEntry(row) : null; },
      purge: (botId: string, path: string) => { db.prepare("DELETE FROM memory_journal WHERE bot_id = ? AND path = ?").run(botId, path); },
    },
    legacySource(id: string): LegacyBotStateSource | null {
      const stored = parsedState(`legacy-state:${id}`, legacySourceSchema);
      if (stored) return stored;
      const row = raw(id);
      if (!row) return null;
      const legacy = legacySchema.safeParse(JSON.parse(row.data));
      return legacy.success ? { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId } : null;
    },
    mutate(id: string, update: (current: BotMetadata) => BotMetadata): BotMetadata {
      return db.transaction(() => {
        const current = get(id); if (!current) throw new Error("Bot no longer exists");
        const next = update(current);
        return next === current ? current : save(next);
      }).immediate();
    },
    require(id: string) { const bot = get(id); if (!bot) throw new Error("Bot no longer exists"); return bot; },
    saveAll(bots: BotMetadata[]) { db.transaction(() => { bots.forEach(save); })(); },
    subagentVisible: (threadId: string) => stmt("SELECT 1 FROM subagent_visible WHERE thread_id = ?").get(threadId) !== undefined,
    setSubagentVisible(threadId: string, visible: boolean) {
      if (visible) stmt("INSERT INTO subagent_visible(thread_id,shown_at) VALUES (?,?) ON CONFLICT(thread_id) DO NOTHING").run(threadId, Date.now());
      else stmt("DELETE FROM subagent_visible WHERE thread_id = ?").run(threadId);
    },
    visibleSubagentIds: () => sql.all("SELECT thread_id AS threadId FROM subagent_visible ORDER BY thread_id", threadIdRowSchema).map((row) => row.threadId),
    /** Removes one binding and nothing else: no detach, no membership or order change. */
    unbind(threadId: string) { return stmt("DELETE FROM bot_threads WHERE thread_id = ?").run(threadId).changes > 0; },
    bindings(): { threadId: string; botId: string }[] { return sql.all("SELECT thread_id AS threadId, bot_id AS botId FROM bot_threads ORDER BY thread_id", bindingRowSchema); },
    bindingsForBot(botId: string): string[] { return sql.all("SELECT thread_id AS threadId FROM bot_threads WHERE bot_id = ? ORDER BY thread_id", threadIdRowSchema, botId).map((row) => row.threadId); },
    sections(): BotSection[] { return (parsedState("sections", z.array(sectionSchema)) ?? []).sort((a, b) => a.order - b.order); },
    saveSections(sections: BotSection[]) { setState("sections", sections.map((value) => sectionSchema.parse(value))); },
    stageStart(token: string, botId: string, projectId: string) { stmt("INSERT INTO bot_starts(token,bot_id,created_at,project_id) VALUES (?,?,?,?)").run(token, botId, Date.now(), projectId); },
    pendingStartContext(token: string): { botId: string; projectId: string | null } | null { return sql.get("SELECT bot_id AS botId, project_id AS projectId FROM bot_starts WHERE token = ?", pendingStartRowSchema, token) ?? null; },
    pendingStart(token: string): string | null { return sql.get("SELECT bot_id FROM bot_starts WHERE token = ?", botIdSnakeRowSchema, token)?.bot_id ?? null; },
    finishStart(token: string, threadId: string) { db.transaction(() => { const botId = this.pendingStart(token); if (!botId) throw new Error("Unknown bot conversation start"); bind(threadId, botId); stmt("DELETE FROM bot_starts WHERE token = ?").run(token); })(); },
    cancelStart(token: string) { stmt("DELETE FROM bot_starts WHERE token = ?").run(token); },
    switchHistory: {
      /** Records one switch; a repeated client request id for the same thread is recorded once. */
      record(entry: Omit<SwitchHistoryEntry, "id"> & { id?: string }): SwitchHistoryEntry | null {
        return db.transaction(() => {
          if (entry.clientRequestId && db.prepare("SELECT 1 FROM switch_history WHERE thread_id = ? AND client_request_id = ?").get(entry.threadId, entry.clientRequestId)) return null;
          const row: SwitchHistoryEntry = { ...entry, id: entry.id ?? `sw_${randomUUID().replaceAll("-", "")}` };
          db.prepare("INSERT INTO switch_history(id,thread_id,bot_id,at,client_request_id,from_harness,from_model,to_harness,to_model,reason,note_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
            .run(row.id, row.threadId, row.botId, row.at, row.clientRequestId, row.fromHarness, row.fromModel, row.toHarness, row.toModel, row.reason, row.noteChars);
          // Bounded per thread: the newest SWITCH_HISTORY_MAX_PER_THREAD rows.
          db.prepare("DELETE FROM switch_history WHERE thread_id = ? AND id NOT IN (SELECT id FROM switch_history WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT ?)").run(row.threadId, row.threadId, SWITCH_HISTORY_MAX_PER_THREAD);
          return row;
        }).immediate();
      },
      forThread(threadId: string, limit = SWITCH_HISTORY_MAX_PER_THREAD): SwitchHistoryEntry[] {
        return sql.all(`${switchSelect} WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT ?`, switchRowSchema, threadId, Math.max(1, Math.min(limit, SWITCH_HISTORY_MAX_PER_THREAD))).map(switchEntry);
      },
      last(threadId: string): SwitchHistoryEntry | null {
        const row = sql.get(`${switchSelect} WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT 1`, switchRowSchema, threadId);
        return row ? switchEntry(row) : null;
      },
    },
  };
}
const PINS_KEY = "bot_pins";
const BRANCH_KEY = "bot_branch:";
export const SWITCH_HISTORY_MAX_PER_THREAD = 200;
export type SwitchReason = "manual" | "usage-limit" | "provider-error" | "model-removed" | "picker";
export interface SwitchHistoryEntry { id: string; threadId: string; botId: string | null; at: number; clientRequestId: string | null; fromHarness: string; fromModel: string; toHarness: string; toModel: string; reason: SwitchReason; noteChars: number }
type SwitchRow = { id: string; thread_id: string; bot_id: string | null; at: number; client_request_id: string | null; from_harness: string; from_model: string; to_harness: string; to_model: string; reason: SwitchReason; note_chars: number };
const switchSelect = "SELECT id, thread_id, bot_id, at, client_request_id, from_harness, from_model, to_harness, to_model, reason, note_chars FROM switch_history";
function switchEntry(row: SwitchRow): SwitchHistoryEntry {
  return { id: row.id, threadId: row.thread_id, botId: row.bot_id, at: row.at, clientRequestId: row.client_request_id, fromHarness: row.from_harness, fromModel: row.from_model, toHarness: row.to_harness, toModel: row.to_model, reason: row.reason, noteChars: row.note_chars };
}
export const MEMORY_JOURNAL_MAX_ROWS = 1000;
export const MEMORY_JOURNAL_MAX_CHARS = 4 * 1024 * 1024;
const journalSelect = "SELECT id, bot_id, at, path, actor, via, thread_id, kind, before_hash, after_hash, before_text, after_text, diff, added, removed, can_revert, revert_reason FROM memory_journal";
type JournalRow = { id: string; bot_id: string; at: number; path: string; actor: MemoryActor; via: string; thread_id: string | null; kind: MemoryJournalEntry["kind"]; before_hash: string | null; after_hash: string | null; before_text: string | null; after_text: string | null; diff: string; added: number; removed: number; can_revert: number; revert_reason: string | null };
function journalEntry(row: JournalRow): MemoryJournalEntry {
  return {
    id: row.id, at: row.at, botId: row.bot_id, path: row.path, actor: row.actor, via: row.via, ...(row.thread_id ? { threadId: row.thread_id } : {}),
    kind: row.kind, beforeHash: row.before_hash, afterHash: row.after_hash, before: row.before_text, after: row.after_text, diff: row.diff,
    added: row.added, removed: row.removed, canRevert: row.can_revert === 1, ...(row.revert_reason ? { revertUnavailableReason: row.revert_reason } : {}),
  };
}
export interface ProjectOwnership { projectId: string; botId: string; assignedAt: number }
export interface ThreadSkillHomePin { threadId: string; botId: string; hostId: string; providerId: string; homePath: string; createdAt: number }
export interface LegacyBotStateSource { hostId: string; path: string; homeProjectId: string | null }
export type BotStore = ReturnType<typeof createBotStore>;
export function nextTimestamp(previous: number) { return Math.max(Date.now(), previous + 1); }
export const EMPTY_HASHES: BotMetadata["stateHashes"] = { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null };
