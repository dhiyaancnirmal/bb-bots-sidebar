import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { metadataSchema, sectionSchema, type BotMetadata, type BotSection, type HarnessLink, type SwitchHistory } from "../contract";
import { errorText, safeJson, sql, sqlBool } from "./kernel";
import type { SegmentRule } from "./segments";
import type { MemoryJournalEntry } from "./memory/journal";
import { createRoutineStore } from "./routine-store";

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
  const q = sql(db);
  const legacySchema = metadataSchema.omit({ stateReady: true, legacyHomeProjectId: true }).extend({ homePath: z.string(), homeProjectId: z.string().nullable() }).strict();
  const raw = (id: string) => q.one(dataRow, "SELECT data FROM bots WHERE id = ?", id);
  function decode(data: string): BotMetadata {
    const parsed: unknown = JSON.parse(data);
    const current = metadataSchema.safeParse(parsed);
    if (current.success) return current.data;
    const { homePath, homeProjectId, ...legacy } = legacySchema.parse(parsed);
    return { ...legacy, legacyHomeProjectId: homeProjectId, stateReady: false };
  }
  /** The Wave 1 fields live in bot_switchable_prefs (#30); bots.data never carries them. */
  function withPrefs(bot: BotMetadata): BotMetadata {
    const row = q.one(prefsRow, "SELECT favorite_models, prefer_switchable FROM bot_switchable_prefs WHERE bot_id = ?", bot.id);
    if (!row) return bot;
    // A torn value reads as no pins.
    const favorites = z.array(z.unknown()).safeParse(safeJson(row.favorite_models)).data ?? [];
    return {
      ...bot,
      ...(favorites.length > 0 ? { favoriteModels: favorites.filter((key) => typeof key === "string") } : {}),
      ...(row.prefer_switchable ? { preferSwitchableProvider: true } : {}),
    };
  }
  const get = (id: string): BotMetadata | null => {
    const row = raw(id);
    return row ? withPrefs(decode(row.data)) : null;
  };
  const requireBot = (id: string): BotMetadata => {
    const bot = get(id);
    if (!bot) throw new Error("Bot no longer exists");
    return bot;
  };
  const list = (): BotMetadata[] => q.all(idDataRow, "SELECT id, data FROM bots")
    .flatMap((row) => {
      try {
        return [withPrefs(decode(row.data))];
      } catch (error) {
        bb.log.warn(`Skipping corrupt bot row ${row.id}: ${errorText(error)}`);
        return [];
      }
    }).sort((a, b) => a.order === b.order ? a.id.localeCompare(b.id) : a.order - b.order);
  /** A bot_state value as stored JSON. */
  const stored = (key: string): unknown => {
    const row = q.one(dataRow, "SELECT data FROM bot_state WHERE key = ?", key);
    return row ? JSON.parse(row.data) : null;
  };
  /** A bot_state value parsed with its schema; null when absent or unreadable. */
  const parsedState = <T>(key: string, schema: z.ZodType<T>): T | null => schema.safeParse(stored(key)).data ?? null;
  const setState = (key: string, value: unknown) => { q.run("INSERT INTO bot_state(key,data) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data", key, JSON.stringify(value)); };
  const deleteState = (key: string) => { q.run("DELETE FROM bot_state WHERE key = ?", key); };
  const save = (bot: BotMetadata) => q.transaction(() => {
    const value = metadataSchema.parse(bot);
    const previous = raw(bot.id);
    const legacy = previous ? legacySchema.safeParse(JSON.parse(previous.data)) : null;
    if (legacy?.success === true) {
      if (stored(`legacy-state:${bot.id}`) === null) setState(`legacy-state:${bot.id}`, { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId });
      if (stored(`legacy-record:${bot.id}`) === null) setState(`legacy-record:${bot.id}`, legacy.data);
    }
    const { favoriteModels, preferSwitchableProvider, ...base } = value;
    q.run("INSERT INTO bots(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", value.id, JSON.stringify(base));
    if ((favoriteModels?.length ?? 0) > 0 || preferSwitchableProvider === true) {
      q.run("INSERT INTO bot_switchable_prefs(bot_id,favorite_models,prefer_switchable) VALUES (?,?,?) ON CONFLICT(bot_id) DO UPDATE SET favorite_models=excluded.favorite_models, prefer_switchable=excluded.prefer_switchable",
        value.id, JSON.stringify(favoriteModels ?? []), preferSwitchableProvider === true ? 1 : 0);
    } else q.run("DELETE FROM bot_switchable_prefs WHERE bot_id = ?", value.id);
    return value;
  });
  const timestamp = (key: string) => parsedState(key, z.number()) ?? 0;
  for (const key of [SKILL_HOMES_SINCE, SEGMENTS_SINCE, PROJECT_DEFAULTS_SINCE]) {
    // Set once, at the first start of a version that knows the feature. Bot threads created before
    // segments_since are conversation history (earlier segments); after it, only switches add segments.
    if (stored(key) === null) setState(key, Date.now());
  }
  // Pinned bots (Wave 5): an ordered list in bot_state, never in bots.data, so a code-only rollback reads every row.
  const pins = (): string[] => (parsedState(PINS_KEY, z.array(z.unknown())) ?? []).filter((id) => typeof id === "string");
  const owner = (threadId: string): string | null => q.one(botIdRow, "SELECT bot_id AS botId FROM bot_threads WHERE thread_id = ?", threadId)?.botId ?? null;
  const bind = (threadId: string, botId: string) => {
    if (!get(botId)) throw new Error("Bot no longer exists");
    const existing = owner(threadId);
    if (existing !== null && existing !== botId) throw new Error("Conversation already belongs to another bot");
    if (q.run("INSERT OR IGNORE INTO bot_threads(thread_id,bot_id) VALUES (?,?)", threadId, botId) > 0) {
      q.run("INSERT OR REPLACE INTO thread_bound_at(thread_id,bound_at) VALUES (?,?)", threadId, Date.now());
      q.run("DELETE FROM thread_project_default WHERE thread_id = ?", threadId);
    }
    q.run("DELETE FROM thread_detached WHERE thread_id = ?", threadId);
  };
  const detach = (threadId: string) => { q.run("INSERT INTO thread_detached(thread_id,detached_at) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET detached_at=excluded.detached_at", threadId, Date.now()); };
  const ownerQuery = "SELECT p.project_id AS projectId, p.bot_id AS botId, p.assigned_at AS assignedAt FROM bot_project_owners p JOIN bots b ON b.id = p.bot_id WHERE EXISTS (SELECT 1 FROM json_each(b.data, '$.linkedProjectIds') j WHERE j.value = p.project_id)";
  const rawProjectOwner = (projectId: string) => q.one(botIdRow, "SELECT bot_id AS botId FROM bot_project_owners WHERE project_id = ?", projectId);
  const projectOwner = (projectId: string): ProjectOwnership | null => q.one(ownershipRow, `${ownerQuery} AND p.project_id = ?`, projectId);
  const ownedProjects = (botId: string) => q.all(ownershipRow, `${ownerQuery} AND p.bot_id = ? ORDER BY p.project_id`, botId).map((entry) => entry.projectId);
  const ownerConflict = (botId: string) => `Project already owned by ${get(botId)?.name ?? botId}. Release that ownership first.`;
  const skillHomePin = (threadId: string): ThreadSkillHomePin | null => q.one(skillHomeRow, "SELECT thread_id AS threadId, bot_id AS botId, host_id AS hostId, provider_id AS providerId, home_path AS homePath, created_at AS createdAt FROM thread_skill_homes WHERE thread_id = ?", threadId);
  function saveWithProjects(bot: BotMetadata, desiredOwners?: string[]) {
    return q.transaction(() => {
      const previous = q.all(assignedRow, "SELECT project_id AS projectId, assigned_at AS assignedAt FROM bot_project_owners WHERE bot_id = ?", bot.id);
      const validPrevious = new Set(ownedProjects(bot.id));
      const desired = desiredOwners ?? [...validPrevious].filter((id) => bot.linkedProjectIds.includes(id));
      if (new Set(desired).size !== desired.length || desired.some((id) => !bot.linkedProjectIds.includes(id))) throw new Error("Every owned project must be linked exactly once");
      for (const projectId of desired) {
        const current = rawProjectOwner(projectId);
        if (current && current.botId !== bot.id) throw new Error(ownerConflict(current.botId));
      }
      const value = save(bot);
      q.run("DELETE FROM bot_project_owners WHERE bot_id = ?", bot.id);
      for (const projectId of desired) {
        const kept = previous.find((entry) => entry.projectId === projectId && validPrevious.has(projectId));
        q.run("INSERT INTO bot_project_owners(project_id,bot_id,assigned_at) VALUES (?,?,?)", projectId, bot.id, kept?.assignedAt ?? Date.now());
      }
      return value;
    });
  }
  const harnessLink = (threadId: string, direction: "previous" | "next"): HarnessLink | null =>
    q.one(harnessLinkRow, `SELECT ${HARNESS_LINK_COLUMNS} FROM harness_switches WHERE ${direction === "previous" ? "thread_id" : "source_thread_id"} = ?`, threadId);
  const harnessLinks = (): HarnessLink[] => q.all(harnessLinkRow, `SELECT ${HARNESS_LINK_COLUMNS} FROM harness_switches ORDER BY rowid`);
  const threadIds = (query: string, ...params: unknown[]) => q.all(threadIdRow, query, ...params).map((row) => row.threadId);
  const lateBoundIds = () => threadIds("SELECT thread_id AS threadId FROM thread_bound_at WHERE bound_at >= ?", timestamp(SEGMENTS_SINCE));
  const projectDefaultIds = () => threadIds("SELECT thread_id AS threadId FROM thread_project_default");
  const markProjectDefault = (threadId: string) => { q.run("INSERT OR REPLACE INTO thread_project_default(thread_id,bound_at) VALUES (?,?)", threadId, Date.now()); };
  const pendingStart = (token: string): string | null => q.one(botIdRow, "SELECT bot_id AS botId FROM bot_starts WHERE token = ?", token)?.botId ?? null;
  /** Adds a project to a bot's links when it is not linked yet; the new list, or null when nothing changes. */
  const joinedLinks = (bot: BotMetadata, projectId: string | null) => projectId !== null && !bot.linkedProjectIds.includes(projectId) ? [...bot.linkedProjectIds, projectId] : null;
  return {
    get, list, save, owner, bind, projectOwner, ownedProjects, saveWithProjects, setState, deleteState, require: requireBot,
    /** @deprecated Unparsed: use parsedState. Kept until every caller passes a schema. */
    state: <T>(key: string) => stored(key) as T | null,
    parsedState,
    detached: (threadId: string) => q.exists("SELECT 1 FROM thread_detached WHERE thread_id = ?", threadId),
    projectOwners: (): ProjectOwnership[] => q.all(ownershipRow, `${ownerQuery} ORDER BY p.project_id`),
    /** A conversation branched from one of the bot's (bot menu → Branch conversation), kept in bot_state: never in
     * bots.data, and an unknown key to old code. Counts only while the thread is still bound to that bot. */
    branchOf(threadId: string): Branch | null {
      const branch = parsedState(`${BRANCH_KEY}${threadId}`, branchSchema);
      return branch !== null && owner(threadId) === branch.botId ? branch : null;
    },
    /** Thread ids of branched conversations still bound to their bot (optionally filtered to one bot). */
    branchThreadIds(botId?: string): string[] {
      return q.all(keyDataRow, "SELECT key, data FROM bot_state WHERE substr(key, 1, ?) = ?", BRANCH_KEY.length, BRANCH_KEY).flatMap((row) => {
        const threadId = row.key.slice(BRANCH_KEY.length);
        // A corrupt bot_state entry is ignored.
        const branch = z.object({ botId: z.string() }).safeParse(safeJson(row.data)).data;
        const counts = threadId !== "" && branch !== undefined && (botId === undefined || branch.botId === botId) && owner(threadId) === branch.botId;
        return counts ? [threadId] : [];
      });
    },
    recordBranch(threadId: string, botId: string, sourceThreadId: string) { setState(`${BRANCH_KEY}${threadId}`, { botId, sourceThreadId, at: Date.now() }); },
    forgetBranch(threadId: string) { deleteState(`${BRANCH_KEY}${threadId}`); },
    /** Pinned bot ids, first pinned first; ids of deleted bots are dropped. */
    pins: () => { const known = new Set(list().map((bot) => bot.id)); return pins().filter((id) => known.has(id)); },
    setPinned(botId: string, pinned: boolean) {
      return q.transaction(() => {
        requireBot(botId);
        const current = pins();
        const next = pinned ? (current.includes(botId) ? current : [...current, botId]) : current.filter((id) => id !== botId);
        if (next.length !== current.length) setState(PINS_KEY, next);
        return next.length !== current.length;
      });
    },
    setDetached(threadId: string, detachedNow: boolean) {
      if (detachedNow) detach(threadId);
      else q.run("DELETE FROM thread_detached WHERE thread_id = ?", threadId);
    },
    skillHomePin,
    pinSkillHome(pin: Omit<ThreadSkillHomePin, "createdAt"> & { createdAt?: number }): ThreadSkillHomePin {
      q.run("INSERT OR IGNORE INTO thread_skill_homes(thread_id,bot_id,host_id,provider_id,home_path,created_at) VALUES (?,?,?,?,?,?)",
        pin.threadId, pin.botId, pin.hostId, pin.providerId, pin.homePath, pin.createdAt ?? Date.now());
      const saved = skillHomePin(pin.threadId);
      if (!saved) throw new Error("Skill home pin was not saved");
      return saved;
    },
    moveSkillHome(threadId: string, botId: string, homePath: string) { q.run("UPDATE thread_skill_homes SET bot_id = ?, home_path = ? WHERE thread_id = ?", botId, homePath, threadId); },
    skillHomesEnabledAt: () => timestamp(SKILL_HOMES_SINCE),
    segmentsSince: () => timestamp(SEGMENTS_SINCE),
    /** The hidden thread `bb bots message` names as sender when run from a bare command line (lib/plugin-send.ts). */
    standInSender: { get: () => parsedState(STAND_IN_KEY, z.string()), set: (threadId: string) => { setState(STAND_IN_KEY, threadId); } },
    /**
     * Whether the thread's binding is only its project owner's default: true or false when recorded,
     * null for a binding from before project_defaults_since (the caller infers it).
     */
    boundByProjectDefault(threadId: string): boolean | null {
      if (q.exists("SELECT 1 FROM thread_project_default WHERE thread_id = ?", threadId)) return true;
      const boundAt = q.one(z.object({ boundAt: z.number() }), "SELECT bound_at AS boundAt FROM thread_bound_at WHERE thread_id = ?", threadId)?.boundAt;
      return boundAt !== undefined && boundAt >= timestamp(PROJECT_DEFAULTS_SINCE) ? false : null;
    },
    /** Threads that joined their bot at or after segments_since. */
    lateBoundIds,
    /** The inputs of conversationSegments for this store (lib/segments.ts). */
    segmentRule: (): SegmentRule => ({ links: harnessLinks(), since: timestamp(SEGMENTS_SINCE), lateJoins: lateBoundIds(), projectDefaults: projectDefaultIds() }),
    projectDefaultIds,
    /** A thread continuing a project-default thread (a handoff of it) is one too. */
    markProjectDefault,
    harnessLink,
    harnessLinkBySource: (sourceThreadId: string) => harnessLink(sourceThreadId, "next"),
    harnessLinks,
    recordHarnessSwitch(botId: string, link: HarnessLink, placeBefore: string, projectId: string | null = null) {
      q.transaction(() => {
        bind(link.threadId, botId);
        q.run("INSERT INTO harness_switches (thread_id, source_thread_id, from_provider_id, provider_id, from_model, model, switched_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          link.threadId, link.sourceThreadId, link.fromProviderId, link.providerId, link.fromModel, link.model, link.switchedAt, link.reason ?? "manual");
        const bot = requireBot(botId);
        const order = [...(bot.threadOrder ?? [])];
        const index = order.indexOf(placeBefore);
        order.splice(index < 0 ? order.length : index, 0, link.threadId);
        saveWithProjects({ ...bot, linkedProjectIds: joinedLinks(bot, projectId) ?? bot.linkedProjectIds, threadOrder: order, updatedAt: nextTimestamp(bot.updatedAt) });
      });
    },
    /**
     * Deletes a bot and only the plugin's own records about it. Its conversations
     * lose their binding (they become unassigned chats); BB threads, projects and
     * histories are never touched. One transaction, so a failure changes nothing.
     */
    deleteBot(id: string, pendingCleanup: ReadonlySet<string> = new Set()) {
      return q.transaction(() => {
        const bot = requireBot(id);
        const ids = threadIds("SELECT thread_id AS threadId FROM bot_threads WHERE bot_id = ?", id);
        for (const threadId of ids) q.run("DELETE FROM thread_completion WHERE thread_id = ?", threadId);
        q.run("DELETE FROM bot_threads WHERE bot_id = ?", id);
        q.run("DELETE FROM bot_project_owners WHERE bot_id = ?", id);
        q.run("DELETE FROM bot_starts WHERE bot_id = ?", id);
        q.run("DELETE FROM memory_journal WHERE bot_id = ?", id);
        for (const key of [`legacy-state:${id}`, `legacy-record:${id}`, `private-state-warning:${id}`, `memory-files:${id}`]) deleteState(key);
        // The legacy importer must not bring back a bot the user deleted.
        const snapshot = parsedState("legacy-snapshot", legacySnapshotSchema);
        if (snapshot && bot.legacyProjectId !== null && !snapshot.done.includes(bot.legacyProjectId)) setState("legacy-snapshot", { ...snapshot, done: [...snapshot.done, bot.legacyProjectId] });
        q.run("DELETE FROM bot_switchable_prefs WHERE bot_id = ?", id);
        routineRecords.forgetBot(id, pendingCleanup);
        // Quiet Main (#35–37): its decisions, relays held for it, and what the board told its threads. Relays it
        // sent to Main stay (they still reach Main), named by their thread instead.
        q.run("DELETE FROM bot_decisions WHERE bot_id = ?", id);
        q.run("DELETE FROM bot_digest_items WHERE to_bot_id = ?", id);
        q.run("UPDATE bot_digest_items SET from_bot_id = NULL WHERE from_bot_id = ?", id);
        for (const threadId of ids) q.run("DELETE FROM board_alert_acks WHERE key = ? OR key LIKE ?", `stall:${threadId}`, `blocked:${threadId}:%`);
        const pinned = pins();
        if (pinned.includes(id)) setState(PINS_KEY, pinned.filter((botId) => botId !== id));
        for (const threadId of ids) deleteState(`${BRANCH_KEY}${threadId}`);
        q.run("DELETE FROM bots WHERE id = ?", id);
        return { threadIds: ids };
      });
    },
    detachedIds: () => threadIds("SELECT thread_id AS threadId FROM thread_detached ORDER BY thread_id"),
    /**
     * The user's explicit choice of bot for a conversation (and the descendants that
     * moved with it). Moving or detaching is only ever this deliberate action; routing
     * never steals. Null detaches the conversation so it no longer inherits a bot.
     */
    reassign(threadId: string, moved: readonly string[], botId: string | null, projectId: string | null) {
      return q.transaction(() => {
        const target = botId === null ? null : requireBot(botId);
        const moving = new Set([threadId, ...moved]);
        const previous = new Set([...moving].flatMap((id) => { const from = owner(id); return from !== null && from !== botId ? [from] : []; }));
        for (const id of previous) {
          const bot = get(id);
          if (bot?.threadOrder?.some((entry) => moving.has(entry)) !== true) continue;
          save({ ...bot, threadOrder: bot.threadOrder.filter((entry) => !moving.has(entry)), updatedAt: nextTimestamp(bot.updatedAt) });
        }
        for (const id of moving) q.run("DELETE FROM bot_threads WHERE thread_id = ?", id);
        let joined = false;
        if (target) {
          const linkedProjectIds = joinedLinks(target, projectId);
          joined = linkedProjectIds !== null;
          if (linkedProjectIds) saveWithProjects({ ...target, linkedProjectIds, updatedAt: nextTimestamp(target.updatedAt) });
          for (const id of moving) bind(id, target.id);
        } else {
          detach(threadId);
          for (const id of moved) if (id !== threadId) q.run("DELETE FROM thread_detached WHERE thread_id = ?", id);
        }
        return { joined, previous: [...previous] };
      });
    },
    changeProjectRole(id: string, projectId: string, action: "join" | "leave" | "own" | "release") {
      return q.transaction(() => {
        const bot = requireBot(id);
        const currentOwner = rawProjectOwner(projectId);
        const ownerElsewhere = currentOwner !== null && currentOwner.botId !== id ? currentOwner.botId : null;
        if (action === "own" && ownerElsewhere !== null) throw new Error(ownerConflict(ownerElsewhere));
        if (action === "release" && ownerElsewhere !== null) throw new Error("Only this project's owner can release ownership");
        const linked = new Set(bot.linkedProjectIds);
        const owned = new Set(ownedProjects(id));
        switch (action) {
          case "join": linked.add(projectId); break;
          case "own": linked.add(projectId); owned.add(projectId); break;
          case "leave": linked.delete(projectId); owned.delete(projectId); break;
          case "release": owned.delete(projectId); break;
        }
        const releasing = (action === "leave" || action === "release") && currentOwner?.botId === id;
        const changed = releasing || JSON.stringify([...linked]) !== JSON.stringify(bot.linkedProjectIds) || JSON.stringify([...owned].sort()) !== JSON.stringify(ownedProjects(id).sort());
        if (!changed) return { bot, changed: false };
        return { bot: saveWithProjects({ ...bot, linkedProjectIds: [...linked], updatedAt: nextTimestamp(bot.updatedAt) }, [...owned]), changed: true };
      });
    },
    mutateWithProjects(id: string, update: (current: BotMetadata) => BotMetadata, desiredOwners?: string[]): BotMetadata {
      return q.transaction(() => saveWithProjects(update(requireBot(id)), desiredOwners));
    },
    adoptInherited(threadId: string, botId: string, projectId: string | null, placeFirst = false, appendAfter?: string[], placeBefore?: string) {
      return q.transaction(() => {
        const existing = owner(threadId);
        if (existing !== null) return { botId: existing, changed: false, joined: false };
        const bot = requireBot(botId);
        const linkedProjectIds = joinedLinks(bot, projectId);
        const current = bot.threadOrder ?? [];
        const order = current.filter((id) => id !== threadId);
        const beforeIndex = placeBefore === undefined ? -1 : order.indexOf(placeBefore);
        if (linkedProjectIds || placeFirst || appendAfter || beforeIndex >= 0) saveWithProjects({ ...bot,
          linkedProjectIds: linkedProjectIds ?? bot.linkedProjectIds,
          ...(placeFirst ? { threadOrder: [threadId, ...order] } : {}),
          ...(beforeIndex >= 0 ? { threadOrder: [...order.slice(0, beforeIndex), threadId, ...order.slice(beforeIndex)] } : {}),
          ...(appendAfter ? { threadOrder: [...new Set([...current, ...appendAfter].filter((id) => id !== threadId)), threadId] } : {}),
          updatedAt: nextTimestamp(bot.updatedAt),
        });
        bind(threadId, botId);
        return { botId, changed: true, joined: linkedProjectIds !== null };
      });
    },
    bindProjectDefault(threadId: string, projectId: string, createdAt: number): string | null {
      return q.transaction(() => {
        const existing = owner(threadId);
        if (existing !== null) return existing;
        const project = projectOwner(projectId);
        // Treat the claim's entire millisecond conservatively: a pre-existing
        // pending thread can share its timestamp with the ownership change.
        if (!project || createdAt <= project.assignedAt) return null;
        bind(threadId, project.botId);
        markProjectDefault(threadId);
        return project.botId;
      });
    },
    databasePath: db.name,
    /** Wave 3: routines, routine runs, check-backs and pause holds (migrations #31–34). */
    routines: routineRecords,
    memoryJournal: {
      insert(entry: MemoryJournalEntry) {
        q.transaction(() => {
          q.run("INSERT INTO memory_journal(id,bot_id,at,path,actor,via,thread_id,kind,before_hash,after_hash,before_text,after_text,diff,added,removed,can_revert,revert_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            entry.id, entry.botId, entry.at, entry.path, entry.actor, entry.via, entry.threadId ?? null, entry.kind, entry.beforeHash, entry.afterHash, entry.before, entry.after, entry.diff, entry.added, entry.removed, entry.canRevert ? 1 : 0, entry.revertUnavailableReason ?? null);
          // Bounded per bot: the newest MEMORY_JOURNAL_MAX_ROWS rows, within MEMORY_JOURNAL_MAX_CHARS of kept text.
          const sizes = q.all(z.object({ seq: z.number(), size: z.number() }), "SELECT rowid AS seq, COALESCE(length(before_text),0) + COALESCE(length(after_text),0) + length(diff) AS size FROM memory_journal WHERE bot_id = ? ORDER BY rowid DESC", entry.botId);
          let total = 0;
          const cut = sizes.find((row, index) => {
            total += row.size;
            return (total > MEMORY_JOURNAL_MAX_CHARS && index > 0) || index >= MEMORY_JOURNAL_MAX_ROWS;
          });
          // Index 0 never matches, so the newest row always stays.
          if (cut) q.run("DELETE FROM memory_journal WHERE bot_id = ? AND rowid <= ?", entry.botId, cut.seq);
        });
      },
      list: (botId: string, limit: number) => q.all(journalRow, `${JOURNAL_SELECT} WHERE bot_id = ? ORDER BY rowid DESC LIMIT ?`, botId, Math.max(1, Math.min(limit, MEMORY_JOURNAL_MAX_ROWS))),
      get: (botId: string, id: string) => q.one(journalRow, `${JOURNAL_SELECT} WHERE bot_id = ? AND id = ?`, botId, id),
      last: (botId: string, path: string) => q.one(journalRow, `${JOURNAL_SELECT} WHERE bot_id = ? AND path = ? ORDER BY rowid DESC LIMIT 1`, botId, path),
      purge: (botId: string, path: string) => { q.run("DELETE FROM memory_journal WHERE bot_id = ? AND path = ?", botId, path); },
    },
    legacySource(id: string): LegacyBotStateSource | null {
      const source = parsedState(`legacy-state:${id}`, legacySourceSchema);
      if (source) return source;
      const row = raw(id);
      if (!row) return null;
      const legacy = legacySchema.safeParse(JSON.parse(row.data));
      return legacy.success ? { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId } : null;
    },
    mutate(id: string, update: (current: BotMetadata) => BotMetadata): BotMetadata {
      return q.transaction(() => save(update(requireBot(id))));
    },
    saveAll(bots: BotMetadata[]) { db.transaction(() => { bots.forEach(save); })(); },
    subagentVisible: (threadId: string) => q.exists("SELECT 1 FROM subagent_visible WHERE thread_id = ?", threadId),
    setSubagentVisible(threadId: string, visible: boolean) {
      if (visible) q.run("INSERT INTO subagent_visible(thread_id,shown_at) VALUES (?,?) ON CONFLICT(thread_id) DO NOTHING", threadId, Date.now());
      else q.run("DELETE FROM subagent_visible WHERE thread_id = ?", threadId);
    },
    visibleSubagentIds: () => threadIds("SELECT thread_id AS threadId FROM subagent_visible ORDER BY thread_id"),
    /** Removes one binding and nothing else: no detach, no membership or order change. */
    unbind: (threadId: string) => q.run("DELETE FROM bot_threads WHERE thread_id = ?", threadId) > 0,
    bindings: () => q.all(z.object({ threadId: z.string(), botId: z.string() }), "SELECT thread_id AS threadId, bot_id AS botId FROM bot_threads ORDER BY thread_id"),
    sections(): BotSection[] {
      const value = stored("sections");
      return value === null ? [] : z.array(sectionSchema).parse(value).sort((a, b) => a.order - b.order);
    },
    saveSections(sections: BotSection[]) { setState("sections", sections.map((value) => sectionSchema.parse(value))); },
    stageStart(token: string, botId: string, projectId: string) { q.run("INSERT INTO bot_starts(token,bot_id,created_at,project_id) VALUES (?,?,?,?)", token, botId, Date.now(), projectId); },
    pendingStartContext: (token: string) => q.one(z.object({ botId: z.string(), projectId: z.string().nullable() }), "SELECT bot_id AS botId, project_id AS projectId FROM bot_starts WHERE token = ?", token),
    pendingStart,
    finishStart(token: string, threadId: string) {
      db.transaction(() => {
        const botId = pendingStart(token);
        if (botId === null) throw new Error("Unknown bot conversation start");
        bind(threadId, botId);
        q.run("DELETE FROM bot_starts WHERE token = ?", token);
      })();
    },
    cancelStart(token: string) { q.run("DELETE FROM bot_starts WHERE token = ?", token); },
    switchHistory: {
      /** Records one switch; a repeated client request id for the same thread is recorded once. */
      record(entry: Omit<SwitchHistoryEntry, "id"> & { id?: string }): SwitchHistoryEntry | null {
        return q.transaction(() => {
          if (entry.clientRequestId !== null && entry.clientRequestId !== "" && q.exists("SELECT 1 FROM switch_history WHERE thread_id = ? AND client_request_id = ?", entry.threadId, entry.clientRequestId)) return null;
          const row: SwitchHistoryEntry = { ...entry, id: entry.id ?? `sw_${randomUUID().replaceAll("-", "")}` };
          q.run("INSERT INTO switch_history(id,thread_id,bot_id,at,client_request_id,from_harness,from_model,to_harness,to_model,reason,note_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            row.id, row.threadId, row.botId, row.at, row.clientRequestId, row.fromHarness, row.fromModel, row.toHarness, row.toModel, row.reason, row.noteChars);
          // Bounded per thread: the newest SWITCH_HISTORY_MAX_PER_THREAD rows.
          q.run("DELETE FROM switch_history WHERE thread_id = ? AND id NOT IN (SELECT id FROM switch_history WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT ?)", row.threadId, row.threadId, SWITCH_HISTORY_MAX_PER_THREAD);
          return row;
        });
      },
      forThread: (threadId: string, limit = SWITCH_HISTORY_MAX_PER_THREAD): SwitchHistoryEntry[] =>
        q.all(switchRow, `${SWITCH_SELECT} WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT ?`, threadId, Math.max(1, Math.min(limit, SWITCH_HISTORY_MAX_PER_THREAD))),
      last: (threadId: string): SwitchHistoryEntry | null => q.one(switchRow, `${SWITCH_SELECT} WHERE thread_id = ? ORDER BY at DESC, rowid DESC LIMIT 1`, threadId),
    },
  };
}

const PINS_KEY = "bot_pins";
const BRANCH_KEY = "bot_branch:";
const STAND_IN_KEY = "cli_sender_thread";
const SKILL_HOMES_SINCE = "skill_homes_enabled_at";
const SEGMENTS_SINCE = "segments_since";
const PROJECT_DEFAULTS_SINCE = "project_defaults_since";
export const SWITCH_HISTORY_MAX_PER_THREAD = 200;
export const MEMORY_JOURNAL_MAX_ROWS = 1000;
export const MEMORY_JOURNAL_MAX_CHARS = 4 * 1024 * 1024;
export type SwitchReason = SwitchHistory["reason"];
export type SwitchHistoryEntry = SwitchHistory;
export type ProjectOwnership = { projectId: string; botId: string; assignedAt: number };
export type ThreadSkillHomePin = { threadId: string; botId: string; hostId: string; providerId: string; homePath: string; createdAt: number };
export type LegacyBotStateSource = { hostId: string; path: string; homeProjectId: string | null };
type Branch = z.infer<typeof branchSchema>;
export type BotStore = ReturnType<typeof createBotStore>;
export function nextTimestamp(previous: number) { return Math.max(Date.now(), previous + 1); }
export const EMPTY_HASHES: BotMetadata["stateHashes"] = { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null };

// Row shapes, parsed as rows leave SQLite.
const dataRow = z.object({ data: z.string() });
const idDataRow = z.object({ id: z.string(), data: z.string() });
const keyDataRow = z.object({ key: z.string(), data: z.string() });
const botIdRow = z.object({ botId: z.string() });
const threadIdRow = z.object({ threadId: z.string() });
const prefsRow = z.object({ favorite_models: z.string(), prefer_switchable: sqlBool });
const ownershipRow = z.object({ projectId: z.string(), botId: z.string(), assignedAt: z.number() });
const assignedRow = z.object({ projectId: z.string(), assignedAt: z.number() });
const skillHomeRow = z.object({ threadId: z.string(), botId: z.string(), hostId: z.string(), providerId: z.string(), homePath: z.string(), createdAt: z.number() });
const branchSchema = z.object({ botId: z.string(), sourceThreadId: z.string(), at: z.number() });
const legacySourceSchema = z.object({ hostId: z.string(), path: z.string(), homeProjectId: z.string().nullable() });
export const legacySnapshotSchema = z.looseObject({ projectIds: z.array(z.string()), done: z.array(z.string()), capturedAt: z.number() });
const HARNESS_LINK_COLUMNS = "thread_id AS threadId, source_thread_id AS sourceThreadId, from_provider_id AS fromProviderId, provider_id AS providerId, from_model AS fromModel, model, switched_at AS switchedAt, reason";
const harnessLinkRow = z.object({
  threadId: z.string(), sourceThreadId: z.string(), fromProviderId: z.string(), providerId: z.string(),
  fromModel: z.string(), model: z.string(), switchedAt: z.number(),
  reason: z.enum(["manual", "usage-limit", "provider-error", "model-removed"]).catch("manual"),
});
const SWITCH_SELECT = "SELECT id, thread_id AS threadId, bot_id AS botId, at, client_request_id AS clientRequestId, from_harness AS fromHarness, from_model AS fromModel, to_harness AS toHarness, to_model AS toModel, reason, note_chars AS noteChars FROM switch_history";
const switchRow = z.object({
  id: z.string(), threadId: z.string(), botId: z.string().nullable(), at: z.number(), clientRequestId: z.string().nullable(),
  fromHarness: z.string(), fromModel: z.string(), toHarness: z.string(), toModel: z.string(),
  reason: z.enum(["manual", "usage-limit", "provider-error", "model-removed", "picker"]).catch("manual"), noteChars: z.number(),
});
const JOURNAL_SELECT = "SELECT id, bot_id, at, path, actor, via, thread_id, kind, before_hash, after_hash, before_text, after_text, diff, added, removed, can_revert, revert_reason FROM memory_journal";
const journalRow = z.object({
  id: z.string(), bot_id: z.string(), at: z.number(), path: z.string(), actor: z.enum(["bot", "person", "import"]), via: z.string(),
  thread_id: z.string().nullable(), kind: z.enum(["created", "edited", "deleted"]), before_hash: z.string().nullable(), after_hash: z.string().nullable(),
  before_text: z.string().nullable(), after_text: z.string().nullable(), diff: z.string(), added: z.number(), removed: z.number(),
  can_revert: z.number(), revert_reason: z.string().nullable(),
}).transform((row): MemoryJournalEntry => ({
  id: row.id, at: row.at, botId: row.bot_id, path: row.path, actor: row.actor, via: row.via, ...(row.thread_id !== null && row.thread_id !== "" ? { threadId: row.thread_id } : {}),
  kind: row.kind, beforeHash: row.before_hash, afterHash: row.after_hash, before: row.before_text, after: row.after_text, diff: row.diff,
  added: row.added, removed: row.removed, canRevert: row.can_revert === 1, ...(row.revert_reason !== null && row.revert_reason !== "" ? { revertUnavailableReason: row.revert_reason } : {}),
}));
