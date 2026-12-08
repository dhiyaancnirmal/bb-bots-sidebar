import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotStore } from "./bot-store";
import { readRows } from "./sql-store";
import { conversationSegments, type SegmentRule } from "./segments";
import {
  decideCompletion, descendantIds, hiddenCompletedIds, normalizeCompletionSettings,
  type CompletionRecord, type CompletionSettings, type CompletionThread,
} from "./completion";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

const TURN_IN_FLIGHT = new Set(["active", "pending", "starting", "stopping"]);

/** Live work, a pending question, or queued input keeps a conversation open. */
export function sdkThreadBusy(thread: SdkThread): boolean {
  // Older hosts or partial rows may omit activity fields; absent means none.
  const activity: Partial<SdkThread["activity"]> = thread.activity ?? {};
  const queued = thread.queuedWork ?? "none";
  return TURN_IN_FLIGHT.has(thread.status) || thread.hasPendingInteraction === true || queued !== "none"
    || (activity.activeWorkflowCount ?? 0) > 0 || (activity.activeBackgroundAgentCount ?? 0) > 0 || (activity.activeBackgroundCommandCount ?? 0) > 0
    || (activity.activePlanModeCount ?? 0) > 0;
}

export function toCompletionThread(thread: SdkThread): CompletionThread {
  return {
    id: thread.id, parentThreadId: thread.parentThreadId, createdAt: thread.createdAt, updatedAt: thread.updatedAt,
    titleFallback: thread.titleFallback, originPluginId: thread.originPluginId, latestAttentionAt: thread.latestAttentionAt, pinned: thread.pinnedAt !== null, busy: sdkThreadBusy(thread),
  };
}

/**
 * Explicit bindings, else the nearest bound ancestor. Broader than ownership on purpose:
 * a bot's subagents sit in their parent conversation's subtree, so a busy subagent keeps
 * its parent open and archiving the parent covers them, like BB's own child threads.
 */
export function ownersByThread(threads: readonly { id: string; parentThreadId: string | null }[], owner: (threadId: string) => string | null) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const owners = new Map<string, string>();
  const unowned = new Set<string>();
  for (const thread of threads) {
    if (owners.has(thread.id) || unowned.has(thread.id)) continue;
    let id: string | null = thread.id;
    const trail: string[] = [];
    const seen = new Set<string>();
    let found: string | null = null;
    while (id && !seen.has(id)) {
      if (owners.has(id)) { found = owners.get(id)!; break; }
      if (unowned.has(id)) break;
      seen.add(id);
      const bound = owner(id);
      if (bound) { found = bound; trail.push(id); break; }
      trail.push(id);
      id = byId.get(id)?.parentThreadId ?? null;
    }
    if (found) for (const node of trail) owners.set(node, found);
    else for (const node of trail) unowned.add(node);
  }
  return owners;
}

/**
 * The bot's one conversation: its newest segment (lib/segments.ts), completed or not.
 * It is the click target, the default `bb bots message` recipient and the protected main.
 * `threads` are one bot's own threads.
 */
export function mainConversationId<T extends CompletionThread & { createdAt: number }>(threads: readonly T[], rule: SegmentRule = {}): string | null {
  const ids = new Set(threads.map((thread) => thread.id));
  return conversationSegments(threads, (id) => ids.has(id) ? "bot" : null, "bot", rule).at(-1)?.id ?? null;
}

export function createCompletion(bb: BbPluginApi, store: BotStore, publish: () => void, liveWorkflowOwners: () => Promise<ReadonlySet<string>> = async () => new Set(), boardThreads: () => ReadonlySet<string> = () => new Set()) {
  const db = bb.storage.database();
  // thread_completion is created by the bot store's append-only migrations.
  const settingsHandle = bb.settings.define({
    autoComplete: { type: "boolean", label: "Auto-complete idle bot conversations", description: "Hide a bot's threads once they have been idle for the configured time. The bot's conversation itself is never completed automatically. New activity brings a conversation back.", default: true },
    autoCompleteAfterHours: { type: "number", label: "Auto-complete after (hours idle)", description: "1–2160 hours. Default 72 (3 days).", default: 72 },
    autoArchive: { type: "boolean", label: "Auto-archive completed bot conversations", description: "Archive completed conversations (and their children) after the configured number of days. Never archives a bot's conversation, its earlier segments, or anything pinned or working.", default: false },
    autoArchiveAfterDays: { type: "number", label: "Auto-archive after (days completed)", description: "0–365 days. 0 archives as soon as a conversation is completed. Default 7.", default: 7 },
  });
  const readSettings = async (): Promise<CompletionSettings> => normalizeCompletionSettings(await settingsHandle.get());

  const selectRows = db.prepare("SELECT thread_id AS threadId, completed_at AS completedAt, reopened_at AS reopenedAt FROM thread_completion");
  const selectCompleted = db.prepare("SELECT 1 FROM thread_completion WHERE thread_id = ? AND completed_at IS NOT NULL");
  const selectOpenCompletions = db.prepare("SELECT thread_id AS threadId, completed_at AS completedAt FROM thread_completion WHERE completed_at IS NOT NULL");
  const reopenStmt = db.prepare("UPDATE thread_completion SET completed_at = NULL, reopened_at = ? WHERE thread_id = ? AND completed_at IS NOT NULL");
  const deleteStmt = db.prepare("DELETE FROM thread_completion WHERE thread_id = ?");
  const completionRecordSchema = z.object({
    threadId: z.string(),
    completedAt: z.number().nullable(),
    reopenedAt: z.number().nullable(),
  });
  const openCompletionSchema = z.object({ threadId: z.string(), completedAt: z.number() });
  const rows = (): CompletionRecord[] => readRows(selectRows, completionRecordSchema);
  const records = () => new Map(rows().map((row) => [row.threadId, row]));
  const upsert = db.prepare("INSERT INTO thread_completion(thread_id, completed_at, reopened_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET completed_at = excluded.completed_at, reopened_at = excluded.reopened_at");
  const markCompleted = db.transaction((ids: readonly string[], at: number) => {
    for (const id of ids) upsert.run(id, at, null);
  });
  /** Explicit un-complete: always restart the idle clock. */
  const reopen = (threadId: string, at = Date.now()) => { upsert.run(threadId, null, at); };
  /** Activity only touches conversations that are currently completed (read-first skips write locks on active threads). */
  const reopenCompleted = (threadId: string, at = Date.now()): boolean =>
    selectCompleted.get(threadId) !== undefined && reopenStmt.run(at, threadId).changes > 0;

  async function listThreads(): Promise<SdkThread[]> {
    const result: SdkThread[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await bb.sdk.threads.list({ archived: false, offset, limit: 100 });
      result.push(...page.filter((thread) => thread.archivedAt === null && thread.deletedAt === null && thread.visibility !== "hidden"));
      if (page.length < 100) break;
    }
    return result;
  }

  function botThreads(threads: readonly SdkThread[]) {
    const direct = new Map(store.bindings().map((entry) => [entry.threadId, entry.botId]));
    const owners = ownersByThread(threads, (id) => direct.get(id) ?? null);
    const byBot = new Map<string, SdkThread[]>();
    for (const thread of threads) {
      const botId = owners.get(thread.id);
      if (!botId) continue;
      const list = byBot.get(botId) ?? [];
      list.push(thread);
      byBot.set(botId, list);
    }
    return { owners, byBot };
  }

  let running: Promise<{ completed: string[]; archived: string[] }> | null = null;
  function evaluate() {
    running ??= (async () => {
      try {
        const settings = await readSettings();
        if (!settings.autoComplete && !settings.autoArchive) return { completed: [], archived: [] };
        const [threads, workflowOwners] = await Promise.all([listThreads(), liveWorkflowOwners()]);
        const { byBot } = botThreads(threads);
        const now = Date.now();
        const current = records();
        const completed: string[] = [];
        const archived: string[] = [];
        const exempt = boardThreads();
        const rule = store.segmentRule();
        const knownBots = new Set(store.list().map((bot) => bot.id));
        for (const [botId, list] of byBot) {
          if (!knownBots.has(botId)) continue;
          // A running BB workflow keeps the conversation that started it open.
          const view = list.map((thread) => { const row = toCompletionThread(thread); return workflowOwners.has(row.id) ? { ...row, busy: true } : row; });
          const ids = new Set(view.map((thread) => thread.id));
          const orderedSegments = conversationSegments(view, (id) => ids.has(id) ? "bot" : null, "bot", rule);
          const mainId = orderedSegments.at(-1)?.id ?? null;
          const decision = decideCompletion({ threads: view, records: current, mainId, now, settings, exempt });
          completed.push(...decision.complete);
          // Earlier segments are the conversation's history: never archive them, so retention never deletes it.
          if (decision.archive.length) {
            const segments = new Set(orderedSegments.map((thread) => thread.id));
            archived.push(...decision.archive.filter((threadId) => !segments.has(threadId)));
          }
        }
        if (completed.length) { markCompleted(completed, now); publish(); }
        for (const threadId of archived) {
          try { await bb.sdk.threads.archive({ threadId }); }
          catch (error) { bb.log.warn(`Could not auto-archive ${threadId}: ${error instanceof Error ? error.message : String(error)}`); }
        }
        return { completed, archived };
      } finally { running = null; }
    })();
    return running;
  }

  /** Manually complete a conversation and its subtree, or reopen just this one. */
  async function setCompleted(threadId: string, completed: boolean) {
    const now = Date.now();
    if (!completed) { reopen(threadId, now); publish(); return { ok: true as const, threadIds: [threadId] }; }
    const threads = await listThreads();
    const target = threads.find((thread) => thread.id === threadId);
    if (!target) throw new Error("This conversation is archived or no longer available.");
    const ids = [threadId, ...descendantIds(threads, threadId)];
    markCompleted(ids, now); publish();
    const settings = await readSettings();
    if (settings.autoArchive && settings.autoArchiveAfterDays === 0) void evaluate().catch(() => {});
    return { ok: true as const, threadIds: ids };
  }

  bb.background.schedule("auto-complete", "*/15 * * * *", async () => { await evaluate(); });
  settingsHandle.onChange(() => { void evaluate().catch((error) => bb.log.warn(`Auto-complete evaluation failed: ${error instanceof Error ? error.message : String(error)}`)); });
  // Real activity reopens a completed conversation and restarts its idle clock.
  bb.events.on("thread.active", ({ thread }) => { if (reopenCompleted(thread.id)) publish(); });
  bb.events.on("interaction.pending", ({ thread }) => { if (reopenCompleted(thread.id)) publish(); });
  bb.events.on("thread.unarchived", ({ thread }) => { if (reopenCompleted(thread.id)) publish(); });
  bb.events.on("thread.deleted", ({ thread }) => {
    if (deleteStmt.run(thread.id).changes) publish();
  });

  return {
    /** Workflow progress on a conversation counts as its own activity. */
    reopenForActivity: (threadId: string) => { if (reopenCompleted(threadId)) publish(); },
    records,
    evaluate,
    setCompleted,
    completions: () => readRows(selectOpenCompletions, openCompletionSchema),
    readSettings,
  };
}
