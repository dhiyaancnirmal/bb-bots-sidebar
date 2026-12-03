import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { metadataSchema, sectionSchema, type BotMetadata, type BotSection, type HarnessLink } from "../contract";
import type { SegmentRule } from "./segments";
import { applyBrainUpdates, brainBotConfigSchema, brainCursorSchema, brainRuleSchema, brainStatusSchema, brainUpdateSchema, EMPTY_BRAIN_STATUS, type BrainBotConfig, type BrainCursor, type BrainRule, type BrainStatus, type BrainUpdateInput, type BrainUpdateResult } from "./brain";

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
    "CREATE TABLE IF NOT EXISTS brain_rules (id TEXT PRIMARY KEY, lane TEXT NOT NULL CHECK (lane IN ('global','product','eng','design','growth')), rule TEXT NOT NULL, date TEXT NOT NULL, signal INTEGER NOT NULL DEFAULT 2 CHECK (signal IN (1,2,3)), source_thread_id TEXT, source_message_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS brain_bot_config (bot_id TEXT PRIMARY KEY, lane TEXT NOT NULL CHECK (lane IN ('all','product','eng','design','growth')), is_source INTEGER NOT NULL DEFAULT 1, inject INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS brain_cursors (thread_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, last_created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
  ]);
  const harnessLinkColumns = "thread_id AS threadId, source_thread_id AS sourceThreadId, from_provider_id AS fromProviderId, provider_id AS providerId, from_model AS fromModel, model, switched_at AS switchedAt, reason";
  const legacySchema = metadataSchema.omit({ stateReady: true, legacyHomeProjectId: true }).extend({ homePath: z.string(), homeProjectId: z.string().nullable() }).strict();
  const raw = (id: string) => db.prepare("SELECT data FROM bots WHERE id = ?").get(id) as { data: string } | undefined;
  function decode(data: string): BotMetadata {
    const parsed: unknown = JSON.parse(data);
    const current = metadataSchema.safeParse(parsed);
    if (current.success) return current.data;
    const { homePath: _path, homeProjectId, ...legacy } = legacySchema.parse(parsed);
    return { ...legacy, legacyHomeProjectId: homeProjectId, stateReady: false };
  }
  const get = (id: string): BotMetadata | null => {
    const row = raw(id);
    return row ? decode(row.data) : null;
  };
  const list = (): BotMetadata[] => (db.prepare("SELECT id, data FROM bots").all() as { id: string; data: string }[])
    .flatMap((row) => {
      try {
        return [decode(row.data)];
      } catch (error) {
        bb.log.warn(`Skipping corrupt bot row ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    }).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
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
    db.prepare("INSERT INTO bots(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(value.id, JSON.stringify(value));
    return value;
  }).immediate();
  const state = <T>(key: string): T | null => {
    const row = db.prepare("SELECT data FROM bot_state WHERE key = ?").get(key) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as T : null;
  };
  const setState = (key: string, value: unknown) => { db.prepare("INSERT INTO bot_state(key,data) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(value)); };
  const skillHomesEnabledKey = "skill_homes_enabled_at";
  if (state<number>(skillHomesEnabledKey) === null) setState(skillHomesEnabledKey, Date.now());
  // Bot threads created before this moment are conversation history (earlier segments); after it, only
  // harness switches add segments. Set once, at the first start of a version that knows segments.
  const segmentsSinceKey = "segments_since";
  if (state<number>(segmentsSinceKey) === null) setState(segmentsSinceKey, Date.now());
  const owner = (threadId: string): string | null => (db.prepare("SELECT bot_id FROM bot_threads WHERE thread_id = ?").get(threadId) as { bot_id: string } | undefined)?.bot_id ?? null;
  const bind = (threadId: string, botId: string) => {
    if (!get(botId)) throw new Error("Bot no longer exists");
    const existing = owner(threadId);
    if (existing && existing !== botId) throw new Error("Conversation already belongs to another bot");
    const inserted = db.prepare("INSERT OR IGNORE INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run(threadId, botId).changes > 0;
    if (inserted) db.prepare("INSERT OR REPLACE INTO thread_bound_at(thread_id,bound_at) VALUES (?,?)").run(threadId, Date.now());
    db.prepare("DELETE FROM thread_detached WHERE thread_id = ?").run(threadId);
  };
  const detached = (threadId: string) => db.prepare("SELECT 1 FROM thread_detached WHERE thread_id = ?").get(threadId) !== undefined;
  const ownerQuery = "SELECT p.project_id AS projectId, p.bot_id AS botId, p.assigned_at AS assignedAt FROM bot_project_owners p JOIN bots b ON b.id = p.bot_id WHERE EXISTS (SELECT 1 FROM json_each(b.data, '$.linkedProjectIds') j WHERE j.value = p.project_id)";
  const rawProjectOwner = (projectId: string) => db.prepare("SELECT bot_id AS botId FROM bot_project_owners WHERE project_id = ?").get(projectId) as { botId: string } | undefined;
  const projectOwner = (projectId: string) => db.prepare(`${ownerQuery} AND p.project_id = ?`).get(projectId) as ProjectOwnership | undefined;
  const projectOwners = () => db.prepare(`${ownerQuery} ORDER BY p.project_id`).all() as ProjectOwnership[];
  const ownedProjects = (botId: string) => (db.prepare(`${ownerQuery} AND p.bot_id = ? ORDER BY p.project_id`).all(botId) as ProjectOwnership[]).map((entry) => entry.projectId);
  const skillHomePin = (threadId: string): ThreadSkillHomePin | null => (db.prepare("SELECT thread_id AS threadId, bot_id AS botId, host_id AS hostId, provider_id AS providerId, home_path AS homePath, created_at AS createdAt FROM thread_skill_homes WHERE thread_id = ?").get(threadId) as ThreadSkillHomePin | undefined) ?? null;
  const pinSkillHome = (pin: Omit<ThreadSkillHomePin, "createdAt"> & { createdAt?: number }): ThreadSkillHomePin => {
    db.prepare("INSERT OR IGNORE INTO thread_skill_homes(thread_id,bot_id,host_id,provider_id,home_path,created_at) VALUES (?,?,?,?,?,?)")
      .run(pin.threadId, pin.botId, pin.hostId, pin.providerId, pin.homePath, pin.createdAt ?? Date.now());
    return skillHomePin(pin.threadId)!;
  };
  function saveWithProjects(bot: BotMetadata, desiredOwners?: string[]) {
    return db.transaction(() => {
      const previous = db.prepare("SELECT project_id AS projectId, assigned_at AS assignedAt FROM bot_project_owners WHERE bot_id = ?").all(bot.id) as { projectId: string; assignedAt: number }[];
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
  const brainRuleColumns = "id, lane, rule, date, signal, source_thread_id AS sourceThreadId, source_message_id AS sourceMessageId, created_at AS createdAt, updated_at AS updatedAt";
  const decodeBrainRule = (row: unknown): BrainRule => brainRuleSchema.parse(row);
  const brainRules = (): BrainRule[] => (db.prepare(`SELECT ${brainRuleColumns} FROM brain_rules ORDER BY date DESC, updated_at DESC, id`).all() as unknown[]).map(decodeBrainRule);
  const writeBrainRules = (rules: readonly BrainRule[]) => {
    db.prepare("DELETE FROM brain_rules").run();
    const insertRule = db.prepare("INSERT INTO brain_rules(id,lane,rule,date,signal,source_thread_id,source_message_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)");
    for (const rule of rules) insertRule.run(rule.id, rule.lane, rule.rule, rule.date, rule.signal, rule.sourceThreadId, rule.sourceMessageId, rule.createdAt, rule.updatedAt);
  };
  const brainStatus = (): BrainStatus => {
    const stored = state<unknown>("brain_status");
    const parsed = brainStatusSchema.safeParse(stored);
    return parsed.success ? { ...EMPTY_BRAIN_STATUS, ...parsed.data } : { ...EMPTY_BRAIN_STATUS };
  };
  const setBrainStatus = (status: BrainStatus) => setState("brain_status", brainStatusSchema.parse(status));
  const decodeBrainCursor = (row: unknown): BrainCursor => brainCursorSchema.parse(row);
  const brainCursor = (threadId: string): BrainCursor | null => {
    const row = db.prepare("SELECT thread_id AS threadId, last_seq AS lastSeq, last_created_at AS lastCreatedAt, updated_at AS updatedAt FROM brain_cursors WHERE thread_id = ?").get(threadId);
    return row ? decodeBrainCursor(row) : null;
  };
  const upsertBrainCursor = (cursor: BrainCursor) => {
    const value = brainCursorSchema.parse(cursor);
    db.prepare("INSERT INTO brain_cursors(thread_id,last_seq,last_created_at,updated_at) VALUES (?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET last_seq=excluded.last_seq,last_created_at=excluded.last_created_at,updated_at=excluded.updated_at")
      .run(value.threadId, value.lastSeq, value.lastCreatedAt, value.updatedAt);
  };
  return {
    get, list, save, state, setState, owner, bind, detached, projectOwner,
    brainRules,
    brainStatus,
    setBrainStatus,
    brainCursor,
    brainCursors: (): BrainCursor[] => (db.prepare("SELECT thread_id AS threadId, last_seq AS lastSeq, last_created_at AS lastCreatedAt, updated_at AS updatedAt FROM brain_cursors ORDER BY thread_id").all() as unknown[]).map(decodeBrainCursor),
    brainBotConfig(botId: string): BrainBotConfig | null {
      const row = db.prepare("SELECT bot_id AS botId, lane, is_source AS isSource, inject, updated_at AS updatedAt FROM brain_bot_config WHERE bot_id = ?").get(botId) as (Omit<BrainBotConfig,"isSource"|"inject"> & { isSource: number; inject: number }) | undefined;
      return row ? brainBotConfigSchema.parse({ ...row, isSource: Boolean(row.isSource), inject: Boolean(row.inject) }) : null;
    },
    brainBotConfigs(): BrainBotConfig[] {
      return (db.prepare("SELECT bot_id AS botId, lane, is_source AS isSource, inject, updated_at AS updatedAt FROM brain_bot_config ORDER BY bot_id").all() as (Omit<BrainBotConfig,"isSource"|"inject"> & { isSource: number; inject: number })[])
        .map((row) => brainBotConfigSchema.parse({ ...row, isSource: Boolean(row.isSource), inject: Boolean(row.inject) }));
    },
    setBrainBotConfig(botId: string, config: { lane: BrainBotConfig["lane"]; isSource?: boolean; inject?: boolean } | null) {
      if (config === null) { db.prepare("DELETE FROM brain_bot_config WHERE bot_id = ?").run(botId); return; }
      if (!get(botId)) throw new Error("Bot no longer exists");
      const previous = this.brainBotConfig(botId);
      db.prepare("INSERT INTO brain_bot_config(bot_id,lane,is_source,inject,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET lane=excluded.lane,is_source=excluded.is_source,inject=excluded.inject,updated_at=excluded.updated_at")
        .run(botId, config.lane, Number(config.isSource ?? previous?.isSource ?? true), Number(config.inject ?? previous?.inject ?? true), Date.now());
    },
    deleteBrainRule(ruleId: string) { return db.prepare("DELETE FROM brain_rules WHERE id = ?").run(ruleId).changes > 0; },
    applyBrainUpdate(update: BrainUpdateInput, cursors: readonly BrainCursor[] = [], status?: BrainStatus | ((result: BrainUpdateResult) => BrainStatus)): BrainUpdateResult {
      return db.transaction(() => {
        const result = applyBrainUpdates(brainRules(), brainUpdateSchema.parse(update));
        writeBrainRules(result.rules);
        for (const cursor of cursors) upsertBrainCursor(cursor);
        if (status) setBrainStatus(typeof status === "function" ? status(result) : status);
        return result;
      }).immediate();
    },
    setDetached(threadId: string, detachedNow: boolean) {
      if (detachedNow) db.prepare("INSERT INTO thread_detached(thread_id,detached_at) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET detached_at=excluded.detached_at").run(threadId, Date.now());
      else db.prepare("DELETE FROM thread_detached WHERE thread_id = ?").run(threadId);
    },
    skillHomePin, pinSkillHome,
    skillHomesEnabledAt: () => state<number>(skillHomesEnabledKey) ?? 0,
    segmentsSince: () => state<number>(segmentsSinceKey) ?? 0,
    /** Threads that joined their bot at or after segments_since. */
    lateBoundIds: (): string[] => (db.prepare("SELECT thread_id AS id FROM thread_bound_at WHERE bound_at >= ?").all(state<number>(segmentsSinceKey) ?? 0) as { id: string }[]).map((row) => row.id),
    /** The inputs of conversationSegments for this store (lib/segments.ts). */
    segmentRule(): SegmentRule { return { links: this.harnessLinks(), since: this.segmentsSince(), lateJoins: this.lateBoundIds() }; },
    harnessLink(threadId: string, direction: "previous" | "next") {
      const column = direction === "previous" ? "thread_id" : "source_thread_id";
      return (db.prepare(`SELECT ${harnessLinkColumns} FROM harness_switches WHERE ${column} = ?`).get(threadId) as HarnessLink | undefined) ?? null;
    },
    harnessLinkBySource(sourceThreadId: string) {
      return (db.prepare(`SELECT ${harnessLinkColumns} FROM harness_switches WHERE source_thread_id = ?`).get(sourceThreadId) as HarnessLink | undefined) ?? null;
    },
    harnessLinks() {
      return db.prepare(`SELECT ${harnessLinkColumns} FROM harness_switches ORDER BY rowid`).all() as HarnessLink[];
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
     * Deletes a bot and only the plugin's own records about it. Its conversations
     * lose their binding (they become unassigned chats); BB threads, projects and
     * histories are never touched. One transaction, so a failure changes nothing.
     */
    deleteBot(id: string) {
      return db.transaction(() => {
        const bot = get(id); if (!bot) throw new Error("Bot no longer exists");
        const threadIds = (db.prepare("SELECT thread_id AS threadId FROM bot_threads WHERE bot_id = ?").all(id) as { threadId: string }[]).map((row) => row.threadId);
        const clear = db.prepare("DELETE FROM thread_completion WHERE thread_id = ?");
        for (const threadId of threadIds) clear.run(threadId);
        db.prepare("DELETE FROM bot_threads WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_project_owners WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM bot_starts WHERE bot_id = ?").run(id);
        db.prepare("DELETE FROM brain_bot_config WHERE bot_id = ?").run(id);
        for (const key of [`legacy-state:${id}`, `legacy-record:${id}`, `private-state-warning:${id}`]) db.prepare("DELETE FROM bot_state WHERE key = ?").run(key);
        // The legacy importer must not bring back a bot the user deleted.
        const snapshot = state<{ projectIds: string[]; done: string[]; capturedAt: number }>("legacy-snapshot");
        if (snapshot && bot.legacyProjectId && !snapshot.done.includes(bot.legacyProjectId)) setState("legacy-snapshot", { ...snapshot, done: [...snapshot.done, bot.legacyProjectId] });
        db.prepare("DELETE FROM bots WHERE id = ?").run(id);
        return { threadIds };
      }).immediate();
    },
    detachedIds: () => (db.prepare("SELECT thread_id AS threadId FROM thread_detached ORDER BY thread_id").all() as { threadId: string }[]).map((row) => row.threadId),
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
        return project.botId;
      }).immediate();
    },
    databasePath: db.name,
    legacySource(id: string): LegacyBotStateSource | null {
      const stored = state<LegacyBotStateSource>(`legacy-state:${id}`);
      if (stored) return stored;
      const row = raw(id);
      if (!row) return null;
      const legacy = legacySchema.safeParse(JSON.parse(row.data));
      return legacy.success ? { hostId: legacy.data.hostId, path: legacy.data.homePath, homeProjectId: legacy.data.homeProjectId } : null;
    },
    mutate(id: string, update: (current: BotMetadata) => BotMetadata): BotMetadata {
      return db.transaction(() => {
        const current = get(id); if (!current) throw new Error("Bot no longer exists");
        return save(update(current));
      }).immediate();
    },
    require(id: string) { const bot = get(id); if (!bot) throw new Error("Bot no longer exists"); return bot; },
    saveAll(bots: BotMetadata[]) { db.transaction(() => { bots.forEach(save); })(); },
    subagentVisible: (threadId: string) => db.prepare("SELECT 1 FROM subagent_visible WHERE thread_id = ?").get(threadId) !== undefined,
    setSubagentVisible(threadId: string, visible: boolean) {
      if (visible) db.prepare("INSERT INTO subagent_visible(thread_id,shown_at) VALUES (?,?) ON CONFLICT(thread_id) DO NOTHING").run(threadId, Date.now());
      else db.prepare("DELETE FROM subagent_visible WHERE thread_id = ?").run(threadId);
    },
    visibleSubagentIds: () => (db.prepare("SELECT thread_id AS threadId FROM subagent_visible ORDER BY thread_id").all() as { threadId: string }[]).map((row) => row.threadId),
    /** Removes one binding and nothing else: no detach, no membership or order change. */
    unbind(threadId: string) { return db.prepare("DELETE FROM bot_threads WHERE thread_id = ?").run(threadId).changes > 0; },
    bindings(): { threadId: string; botId: string }[] { return db.prepare("SELECT thread_id AS threadId, bot_id AS botId FROM bot_threads ORDER BY thread_id").all() as { threadId: string; botId: string }[]; },
    sections(): BotSection[] { return (state<unknown[]>("sections") ?? []).map((value) => sectionSchema.parse(value)).sort((a, b) => a.order - b.order); },
    saveSections(sections: BotSection[]) { setState("sections", sections.map((value) => sectionSchema.parse(value))); },
    stageStart(token: string, botId: string, projectId: string) { db.prepare("INSERT INTO bot_starts(token,bot_id,created_at,project_id) VALUES (?,?,?,?)").run(token, botId, Date.now(), projectId); },
    pendingStartContext(token: string): { botId: string; projectId: string | null } | null { return db.prepare("SELECT bot_id AS botId, project_id AS projectId FROM bot_starts WHERE token = ?").get(token) as { botId: string; projectId: string | null } | undefined ?? null; },
    pendingStart(token: string): string | null { return (db.prepare("SELECT bot_id FROM bot_starts WHERE token = ?").get(token) as { bot_id: string } | undefined)?.bot_id ?? null; },
    finishStart(token: string, threadId: string) { db.transaction(() => { const botId = this.pendingStart(token); if (!botId) throw new Error("Unknown bot conversation start"); bind(threadId, botId); db.prepare("DELETE FROM bot_starts WHERE token = ?").run(token); })(); },
    cancelStart(token: string) { db.prepare("DELETE FROM bot_starts WHERE token = ?").run(token); },
  };
}
export interface ProjectOwnership { projectId: string; botId: string; assignedAt: number }
export interface ThreadSkillHomePin { threadId: string; botId: string; hostId: string; providerId: string; homePath: string; createdAt: number }
export interface LegacyBotStateSource { hostId: string; path: string; homeProjectId: string | null }
export type BotStore = ReturnType<typeof createBotStore>;
export function nextTimestamp(previous: number) { return Math.max(Date.now(), previous + 1); }
export const EMPTY_HASHES: BotMetadata["stateHashes"] = { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null };
