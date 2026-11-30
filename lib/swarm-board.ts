import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import {
  BOARD_DEFAULT_CLAIM_TTL_MS,
  boardAttachmentsSchema,
  boardChannelArchiveInputSchema,
  boardChannelCreateInputSchema,
  boardChannelListInputSchema,
  boardChannelSchema,
  boardClaimSchema,
  boardClaimToolSchema,
  boardDecisionInputSchema,
  boardDecisionOptionsSchema,
  boardDecisionSchema,
  boardDecisionToolSchema,
  boardMentionsSchema,
  boardMessageSchema,
  boardPostInputSchema,
  boardPostToolSchema,
  boardReadInputSchema,
  boardRefsSchema,
  boardReleaseToolSchema,
  boardResolveDecisionInputSchema,
  boardTaskCreateInputSchema,
  boardTaskListInputSchema,
  boardTaskSchema,
  boardTaskUpdateInputSchema,
  type BoardChannel,
  type BoardChannelCreateInput,
  type BoardChannelListInput,
  type BoardClaim,
  type BoardClaimToolInput,
  type BoardDecision,
  type BoardDecisionToolInput,
  type BoardMessage,
  type BoardPostToolInput,
  type BoardReadInput,
  type BoardReleaseToolInput,
  type BoardResolveDecisionInput,
  type BoardTask,
  type BoardTaskCreateInput,
  type BoardTaskListInput,
  type BoardTaskUpdateInput,
} from "./swarm-board-schema";

export const SWARM_BOARD_MIGRATIONS = [
  "CREATE TABLE board_channels (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, project_id TEXT, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, archived_at INTEGER)",
  "CREATE UNIQUE INDEX board_channels_project_slug_unique ON board_channels(COALESCE(project_id, ''), slug)",
  "INSERT OR IGNORE INTO board_channels (id, slug, name, project_id, description, created_at, archived_at) VALUES ('board_channel_general', 'general', 'General', NULL, 'Global swarm coordination', CAST(strftime('%s','now') AS INTEGER) * 1000, NULL), ('board_channel_decisions', 'decisions', 'Decisions', NULL, 'Swarm decisions awaiting resolution', CAST(strftime('%s','now') AS INTEGER) * 1000, NULL)",
  "CREATE TABLE board_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES board_channels(id), author_bot_id TEXT, author_thread_id TEXT, author_label TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('status','claim','artifact','blocker','handoff','decision','note')), body TEXT NOT NULL, refs_json TEXT NOT NULL, mentions_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX board_messages_by_channel_created ON board_messages(channel_id, created_at DESC)",
  "CREATE TABLE board_claims (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES board_channels(id), resource_key TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('file','task','lane')), owner_bot_id TEXT, owner_thread_id TEXT NOT NULL, owner_label TEXT NOT NULL, summary TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, released_at INTEGER)",
  "CREATE UNIQUE INDEX board_claims_one_active_resource ON board_claims(resource_key) WHERE released_at IS NULL",
  "CREATE INDEX board_claims_by_channel_created ON board_claims(channel_id, created_at DESC)",
  "CREATE TABLE board_decisions (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES board_channels(id), message_id TEXT NOT NULL REFERENCES board_messages(id), bot_id TEXT, thread_id TEXT, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', options_json TEXT NOT NULL, attachments_json TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','snoozed','converted')), resolution_note TEXT, resolved_at INTEGER, created_at INTEGER NOT NULL)",
  "CREATE INDEX board_decisions_by_channel_status ON board_decisions(channel_id, status, created_at DESC)",
  "CREATE TABLE board_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK (status IN ('triage','in_progress','blocked','done')), priority TEXT NOT NULL CHECK (priority IN ('p0','p1','p2','p3')), tags_json TEXT NOT NULL, project_id TEXT, bot_id TEXT, linked_thread_id TEXT, source_decision_id TEXT REFERENCES board_decisions(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX board_tasks_listing ON board_tasks(status, priority, updated_at DESC)",
  "CREATE INDEX board_tasks_by_project ON board_tasks(project_id, updated_at DESC)",
  "CREATE INDEX board_tasks_by_bot ON board_tasks(bot_id, updated_at DESC)",
];

export interface BoardAuthor {
  botId: string | null;
  threadId: string | null;
  label: string;
}
export interface BoardClaimActor extends BoardAuthor {
  threadId: string;
}

type ChannelRow = { id: string; slug: string; name: string; project_id: string | null; description: string; created_at: number; archived_at: number | null };
type MessageRow = { id: string; channel_id: string; author_bot_id: string | null; author_thread_id: string | null; author_label: string; kind: BoardMessage["kind"]; body: string; refs_json: string; mentions_json: string; created_at: number };
type ClaimRow = { id: string; channel_id: string; resource_key: string; scope: BoardClaim["scope"]; owner_bot_id: string | null; owner_thread_id: string; owner_label: string; summary: string; expires_at: number; created_at: number; released_at: number | null };
type DecisionRow = { id: string; channel_id: string; message_id: string; bot_id: string | null; thread_id: string | null; title: string; summary: string; options_json: string; attachments_json: string; status: BoardDecision["status"]; resolution_note: string | null; resolved_at: number | null; created_at: number };
type TaskRow = { id: string; title: string; notes: string; status: BoardTask["status"]; priority: BoardTask["priority"]; tags_json: string; project_id: string | null; bot_id: string | null; linked_thread_id: string | null; source_decision_id: string | null; created_at: number; updated_at: number };

function parseJsonColumn<T>(text: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, fallback: T): T {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");

/**
 * Durable swarm board operations. Claim rows are immutable history: releasing a
 * lease sets released_at, and lazily reaping an expired lease also sets
 * released_at to the time it was first observed expired. released_at therefore
 * means "lease inactive since", not necessarily a manual release; expires_at
 * distinguishes expiration from an early explicit release.
 */
export function createSwarmBoard(db: Database, options: { now?: () => number } = {}) {
  const now = options.now ?? (() => Date.now());
  const channel = (row: ChannelRow): BoardChannel => boardChannelSchema.parse({
    id: row.id, slug: row.slug, name: row.name, projectId: row.project_id, description: row.description,
    createdAt: row.created_at, archivedAt: row.archived_at,
  });
  const message = (row: MessageRow): BoardMessage => boardMessageSchema.parse({
    id: row.id, channelId: row.channel_id, authorBotId: row.author_bot_id, authorThreadId: row.author_thread_id,
    authorLabel: row.author_label, kind: row.kind, body: row.body,
    refs: parseJsonColumn(row.refs_json, boardRefsSchema, []), mentions: parseJsonColumn(row.mentions_json, boardMentionsSchema, []),
    createdAt: row.created_at,
  });
  const claim = (row: ClaimRow, at = now()): BoardClaim => boardClaimSchema.parse({
    id: row.id, channelId: row.channel_id, resourceKey: row.resource_key, scope: row.scope,
    ownerBotId: row.owner_bot_id, ownerThreadId: row.owner_thread_id, ownerLabel: row.owner_label,
    summary: row.summary, expiresAt: row.expires_at, createdAt: row.created_at, releasedAt: row.released_at,
    expired: row.expires_at <= at, active: row.released_at === null && row.expires_at > at,
  });
  const decision = (row: DecisionRow): BoardDecision => boardDecisionSchema.parse({
    id: row.id, channelId: row.channel_id, messageId: row.message_id, botId: row.bot_id, threadId: row.thread_id,
    title: row.title, summary: row.summary,
    options: parseJsonColumn(row.options_json, boardDecisionOptionsSchema, []),
    attachments: parseJsonColumn(row.attachments_json, boardAttachmentsSchema, []),
    status: row.status, resolutionNote: row.resolution_note, resolvedAt: row.resolved_at, createdAt: row.created_at,
  });
  const task = (row: TaskRow): BoardTask => boardTaskSchema.parse({
    id: row.id, title: row.title, notes: row.notes, status: row.status, priority: row.priority,
    tags: parseJsonColumn(row.tags_json, boardTaskSchema.shape.tags, []),
    projectId: row.project_id, botId: row.bot_id, linkedThreadId: row.linked_thread_id, sourceDecisionId: row.source_decision_id,
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
  const channelRow = (channelId: string) => db.prepare("SELECT * FROM board_channels WHERE id = ?").get(channelId) as ChannelRow | undefined;
  function resolveChannel(input: { channelId?: string; channel?: string; projectId?: string | null }, defaultSlug: string) {
    if (input.channelId) {
      const found = channelRow(input.channelId);
      if (!found) throw new Error("Board channel no longer exists");
      if (input.projectId !== undefined && found.project_id !== (input.projectId ?? null)) throw new Error("Board channel belongs to a different project");
      return found;
    }
    const slug = input.channel ?? defaultSlug;
    if (input.projectId) {
      const projectChannel = db.prepare("SELECT * FROM board_channels WHERE project_id = ? AND slug = ?").get(input.projectId, slug) as ChannelRow | undefined;
      if (projectChannel) return projectChannel;
    }
    const global = db.prepare("SELECT * FROM board_channels WHERE project_id IS NULL AND slug = ?").get(slug) as ChannelRow | undefined;
    if (!global) throw new Error(`Board channel #${slug} does not exist`);
    return global;
  }
  function requireWritableChannel(input: { channelId?: string; channel?: string; projectId?: string | null }, defaultSlug: string) {
    const found = resolveChannel(input, defaultSlug);
    if (found.archived_at !== null) throw new Error(`Board channel #${found.slug} is archived`);
    return found;
  }
  function insertMessage(fields: {
    channelId: string; author: BoardAuthor; kind: BoardMessage["kind"]; body: string;
    refs?: unknown; mentions?: unknown; createdAt: number;
  }) {
    const refs = boardRefsSchema.parse(fields.refs ?? []);
    const mentions = boardMentionsSchema.parse(fields.mentions ?? []);
    const value: MessageRow = {
      id: id("board_message"), channel_id: fields.channelId, author_bot_id: fields.author.botId, author_thread_id: fields.author.threadId,
      author_label: fields.author.label, kind: fields.kind, body: fields.body, refs_json: JSON.stringify(refs), mentions_json: JSON.stringify(mentions), created_at: fields.createdAt,
    };
    db.prepare("INSERT INTO board_messages (id, channel_id, author_bot_id, author_thread_id, author_label, kind, body, refs_json, mentions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(value.id, value.channel_id, value.author_bot_id, value.author_thread_id, value.author_label, value.kind, value.body, value.refs_json, value.mentions_json, value.created_at);
    return message(value);
  }
  function reapExpiredClaims(at: number, resourceKey?: string, channelId?: string) {
    const clauses = ["released_at IS NULL", "expires_at <= ?"];
    const params: unknown[] = [at];
    if (resourceKey !== undefined) { clauses.push("resource_key = ?"); params.push(resourceKey); }
    if (channelId !== undefined) { clauses.push("channel_id = ?"); params.push(channelId); }
    db.prepare(`UPDATE board_claims SET released_at = ? WHERE ${clauses.join(" AND ")}`).run(at, ...params);
  }
  const activeClaimRow = (resourceKey: string) => db.prepare("SELECT * FROM board_claims WHERE resource_key = ? AND released_at IS NULL").get(resourceKey) as ClaimRow | undefined;
  const claimRow = (claimId: string) => db.prepare("SELECT * FROM board_claims WHERE id = ?").get(claimId) as ClaimRow | undefined;
  const decisionRow = (decisionId: string) => db.prepare("SELECT * FROM board_decisions WHERE id = ?").get(decisionId) as DecisionRow | undefined;
  const taskRow = (taskId: string) => db.prepare("SELECT * FROM board_tasks WHERE id = ?").get(taskId) as TaskRow | undefined;
  function insertTask(input: BoardTaskCreateInput, at: number) {
    if (input.sourceDecisionId && !decisionRow(input.sourceDecisionId)) throw new Error("Source decision no longer exists");
    const row: TaskRow = {
      id: id("board_task"), title: input.title, notes: input.notes ?? "", status: input.status ?? "triage", priority: input.priority ?? "p2",
      tags_json: JSON.stringify(input.tags ?? []), project_id: input.projectId ?? null, bot_id: input.botId ?? null,
      linked_thread_id: input.linkedThreadId ?? null, source_decision_id: input.sourceDecisionId ?? null, created_at: at, updated_at: at,
    };
    db.prepare("INSERT INTO board_tasks (id, title, notes, status, priority, tags_json, project_id, bot_id, linked_thread_id, source_decision_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.title, row.notes, row.status, row.priority, row.tags_json, row.project_id, row.bot_id, row.linked_thread_id, row.source_decision_id, row.created_at, row.updated_at);
    return task(row);
  }

  return {
    listChannels(rawInput: BoardChannelListInput = {}) {
      const input = boardChannelListInputSchema.parse(rawInput);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (input.projectId !== undefined) {
        if (input.projectId === null) clauses.push("project_id IS NULL");
        else { clauses.push("project_id = ?"); params.push(input.projectId); }
      }
      if (!input.includeArchived) clauses.push("archived_at IS NULL");
      const sql = `SELECT * FROM board_channels${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY project_id IS NOT NULL, created_at, rowid LIMIT ?`;
      const rows = db.prepare(sql).all(...params, input.limit ?? 200) as ChannelRow[];
      return { channels: rows.map(channel) };
    },
    createChannel(rawInput: BoardChannelCreateInput) {
      const input = boardChannelCreateInputSchema.parse(rawInput);
      return db.transaction(() => {
        const value: ChannelRow = {
          id: id("board_channel"), slug: input.slug, name: input.name, project_id: input.projectId ?? null,
          description: input.description ?? "", created_at: now(), archived_at: null,
        };
        try {
          db.prepare("INSERT INTO board_channels (id, slug, name, project_id, description, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
            .run(value.id, value.slug, value.name, value.project_id, value.description, value.created_at);
        } catch (error) {
          if (error instanceof Error && /UNIQUE/.test(error.message)) throw new Error(`Board channel #${input.slug} already exists for this project`);
          throw error;
        }
        return { channel: channel(value) };
      }).immediate();
    },
    archiveChannel(rawInput: unknown) {
      const input = boardChannelArchiveInputSchema.parse(rawInput);
      return db.transaction(() => {
        const existing = channelRow(input.channelId);
        if (!existing) throw new Error("Board channel no longer exists");
        if (existing.archived_at !== null) return { channel: channel(existing), changed: false };
        const at = now();
        db.prepare("UPDATE board_channels SET archived_at = ? WHERE id = ?").run(at, input.channelId);
        return { channel: channel({ ...existing, archived_at: at }), changed: true };
      }).immediate();
    },
    post(rawInput: BoardPostToolInput, author: BoardAuthor) {
      const input = boardPostInputSchema.parse(rawInput);
      return db.transaction(() => {
        const target = requireWritableChannel(input, "general");
        const created = insertMessage({
          channelId: target.id, author, kind: input.kind ?? "status", body: input.body,
          refs: input.refs, mentions: input.mentions, createdAt: now(),
        });
        return { message: created };
      }).immediate();
    },
    read(rawInput: BoardReadInput = {}) {
      const input = boardReadInputSchema.parse(rawInput);
      return db.transaction(() => {
        const target = resolveChannel(input, "general");
        const at = now();
        reapExpiredClaims(at, undefined, target.id);
        const clauses = ["channel_id = ?"];
        const params: unknown[] = [target.id];
        if (input.kinds) { clauses.push(`kind IN (${placeholders(input.kinds.length)})`); params.push(...input.kinds); }
        if (input.sinceCreatedAt !== undefined) { clauses.push("created_at >= ?"); params.push(input.sinceCreatedAt); }
        if (input.beforeCreatedAt !== undefined) { clauses.push("created_at < ?"); params.push(input.beforeCreatedAt); }
        const limit = input.limit ?? 50;
        const rows = db.prepare(`SELECT * FROM board_messages WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
          .all(...params, limit + 1) as MessageRow[];
        const claims = db.prepare("SELECT * FROM board_claims WHERE channel_id = ? AND released_at IS NULL ORDER BY created_at DESC LIMIT 100")
          .all(target.id) as ClaimRow[];
        const decisions = db.prepare("SELECT * FROM board_decisions WHERE channel_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 100")
          .all(target.id) as DecisionRow[];
        return {
          channel: channel(target),
          messages: rows.slice(0, limit).map(message),
          claims: claims.map((row) => claim(row, at)),
          decisions: decisions.map(decision),
          hasMore: rows.length > limit,
        };
      }).immediate();
    },
    claim(rawInput: BoardClaimToolInput, actor: BoardClaimActor) {
      const input = boardClaimToolSchema.parse(rawInput);
      return db.transaction(() => {
        const target = requireWritableChannel(input, "general");
        const at = now();
        reapExpiredClaims(at, input.resourceKey);
        const existing = activeClaimRow(input.resourceKey);
        if (existing) return { status: "conflict" as const, claim: claim(existing, at) };
        const row: ClaimRow = {
          id: id("board_claim"), channel_id: target.id, resource_key: input.resourceKey, scope: input.scope,
          owner_bot_id: actor.botId, owner_thread_id: actor.threadId, owner_label: actor.label,
          summary: input.summary, expires_at: at + (input.ttlMs ?? BOARD_DEFAULT_CLAIM_TTL_MS), created_at: at, released_at: null,
        };
        db.prepare("INSERT INTO board_claims (id, channel_id, resource_key, scope, owner_bot_id, owner_thread_id, owner_label, summary, expires_at, created_at, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)")
          .run(row.id, row.channel_id, row.resource_key, row.scope, row.owner_bot_id, row.owner_thread_id, row.owner_label, row.summary, row.expires_at, row.created_at);
        insertMessage({
          channelId: target.id, author: actor, kind: "claim", createdAt: at,
          body: `Claimed ${input.scope} ${input.resourceKey}: ${input.summary}`,
          refs: [{ type: "claim", id: row.id, label: input.resourceKey }], mentions: [],
        });
        return { status: "claimed" as const, claim: claim(row, at) };
      }).immediate();
    },
    release(rawInput: BoardReleaseToolInput, actor: BoardAuthor, options: { privileged?: boolean } = {}) {
      const input = boardReleaseToolSchema.parse(rawInput);
      return db.transaction(() => {
        const at = now();
        if (input.resourceKey) reapExpiredClaims(at, input.resourceKey);
        let row = input.claimId ? claimRow(input.claimId) : activeClaimRow(input.resourceKey!);
        if (!row) throw new Error("Board claim not found or no longer active");
        if (row.released_at === null && row.expires_at <= at) {
          reapExpiredClaims(at, row.resource_key);
          row = claimRow(row.id)!;
        }
        if (row.released_at !== null) return { claim: claim(row, at), changed: false };
        const sameThread = actor.threadId !== null && actor.threadId === row.owner_thread_id;
        const sameBot = actor.botId !== null && row.owner_bot_id !== null && actor.botId === row.owner_bot_id;
        if (!options.privileged && !sameThread && !sameBot) {
          throw new Error(`Only the owning thread or another thread owned by ${row.owner_label}'s bot can release this claim`);
        }
        db.prepare("UPDATE board_claims SET released_at = ? WHERE id = ?").run(at, row.id);
        const released = { ...row, released_at: at };
        insertMessage({
          channelId: row.channel_id, author: actor, kind: "claim", createdAt: at,
          body: `Released ${row.scope} ${row.resource_key}`,
          refs: [{ type: "claim", id: row.id, label: row.resource_key }], mentions: [],
        });
        return { claim: claim(released, at), changed: true };
      }).immediate();
    },
    createDecision(rawInput: BoardDecisionToolInput, author: BoardAuthor) {
      const input = boardDecisionInputSchema.parse(rawInput);
      return db.transaction(() => {
        const target = requireWritableChannel(input, "decisions");
        const at = now();
        const summary = input.summary ?? "";
        const posted = insertMessage({
          channelId: target.id, author, kind: "decision", createdAt: at,
          body: summary ? `${input.title}\n\n${summary}` : input.title,
          refs: input.attachments ?? [], mentions: [],
        });
        const row: DecisionRow = {
          id: id("board_decision"), channel_id: target.id, message_id: posted.id, bot_id: author.botId, thread_id: author.threadId,
          title: input.title, summary, options_json: JSON.stringify(input.options ?? []), attachments_json: JSON.stringify(input.attachments ?? []),
          status: "pending", resolution_note: null, resolved_at: null, created_at: at,
        };
        db.prepare("INSERT INTO board_decisions (id, channel_id, message_id, bot_id, thread_id, title, summary, options_json, attachments_json, status, resolution_note, resolved_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)")
          .run(row.id, row.channel_id, row.message_id, row.bot_id, row.thread_id, row.title, row.summary, row.options_json, row.attachments_json, row.status, row.created_at);
        return { decision: decision(row), message: posted };
      }).immediate();
    },
    resolveDecision(rawInput: BoardResolveDecisionInput, actor: BoardAuthor | null = null) {
      const input = boardResolveDecisionInputSchema.parse(rawInput);
      return db.transaction(() => {
        const current = decisionRow(input.decisionId);
        if (!current) throw new Error("Board decision no longer exists");
        if (["approved", "rejected", "converted"].includes(current.status)) throw new Error(`Board decision is already ${current.status}`);
        const at = now();
        let convertedTask: BoardTask | null = null;
        if (input.status === "converted") {
          const requested = input.task ?? {};
          convertedTask = insertTask({
            title: requested.title ?? current.title,
            notes: requested.notes ?? current.summary,
            priority: requested.priority ?? "p2",
            tags: requested.tags ?? [],
            projectId: requested.projectId !== undefined ? requested.projectId : null,
            botId: requested.botId !== undefined ? requested.botId : actor?.botId ?? null,
            linkedThreadId: requested.linkedThreadId !== undefined ? requested.linkedThreadId : actor?.threadId ?? null,
            sourceDecisionId: current.id,
          }, at);
        }
        db.prepare("UPDATE board_decisions SET status = ?, resolution_note = ?, resolved_at = ? WHERE id = ?")
          .run(input.status, input.resolutionNote || null, at, input.decisionId);
        const updated = decisionRow(input.decisionId)!;
        return { decision: decision(updated), task: convertedTask };
      }).immediate();
    },
    createTask(rawInput: BoardTaskCreateInput) {
      const input = boardTaskCreateInputSchema.parse(rawInput);
      return db.transaction(() => ({ task: insertTask(input, now()) })).immediate();
    },
    listTasks(rawInput: BoardTaskListInput = {}) {
      const input = boardTaskListInputSchema.parse(rawInput);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (input.statuses) { clauses.push(`status IN (${placeholders(input.statuses.length)})`); params.push(...input.statuses); }
      if (input.priorities) { clauses.push(`priority IN (${placeholders(input.priorities.length)})`); params.push(...input.priorities); }
      for (const [column, value] of [["project_id", input.projectId], ["bot_id", input.botId], ["linked_thread_id", input.linkedThreadId], ["source_decision_id", input.sourceDecisionId]] as const) {
        if (value === undefined) continue;
        if (value === null) clauses.push(`${column} IS NULL`);
        else { clauses.push(`${column} = ?`); params.push(value); }
      }
      for (const tag of input.tags ?? []) {
        clauses.push("EXISTS (SELECT 1 FROM json_each(board_tasks.tags_json) WHERE json_each.value = ?)");
        params.push(tag);
      }
      const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      const rows = db.prepare(`SELECT * FROM board_tasks${where} ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as TaskRow[];
      const total = (db.prepare(`SELECT COUNT(*) AS count FROM board_tasks${where}`).get(...params) as { count: number }).count;
      return { tasks: rows.map(task), total, hasMore: offset + rows.length < total };
    },
    updateTask(rawInput: BoardTaskUpdateInput) {
      const input = boardTaskUpdateInputSchema.parse(rawInput);
      return db.transaction(() => {
        const current = taskRow(input.taskId);
        if (!current) throw new Error("Board task no longer exists");
        const next = {
          title: input.title ?? current.title,
          notes: input.notes ?? current.notes,
          status: input.status ?? current.status,
          priority: input.priority ?? current.priority,
          tags_json: JSON.stringify(input.tags ?? parseJsonColumn(current.tags_json, boardTaskSchema.shape.tags, [])),
          project_id: input.projectId !== undefined ? input.projectId : current.project_id,
          bot_id: input.botId !== undefined ? input.botId : current.bot_id,
          linked_thread_id: input.linkedThreadId !== undefined ? input.linkedThreadId : current.linked_thread_id,
        };
        const unchanged = next.title === current.title && next.notes === current.notes && next.status === current.status && next.priority === current.priority
          && next.tags_json === current.tags_json && next.project_id === current.project_id && next.bot_id === current.bot_id && next.linked_thread_id === current.linked_thread_id;
        if (unchanged) return { task: task(current) };
        const at = now();
        db.prepare("UPDATE board_tasks SET title = ?, notes = ?, status = ?, priority = ?, tags_json = ?, project_id = ?, bot_id = ?, linked_thread_id = ?, updated_at = ? WHERE id = ?")
          .run(next.title, next.notes, next.status, next.priority, next.tags_json, next.project_id, next.bot_id, next.linked_thread_id, at, input.taskId);
        return { task: task(taskRow(input.taskId)!) };
      }).immediate();
    },
  };
}

export type SwarmBoard = ReturnType<typeof createSwarmBoard>;
