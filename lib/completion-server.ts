import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotStore } from "./bot-store";
import { errorText, sql } from "./kernel";
import { conversationSegments, type SegmentRule } from "./segments";
import { decideCompletion, descendantIds, normalizeCompletionSettings, type CompletionThread } from "./completion";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type ListQuery = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0]>;

/** Every thread a query lists, 100 a page; a query's signal is checked before each page. */
export async function allThreads(bb: BbPluginApi, query: Omit<ListQuery, "offset" | "limit">): Promise<SdkThread[]> {
  const threads: SdkThread[] = [];
  for (let offset = 0; ; offset += 100) {
    query.signal?.throwIfAborted();
    const page = await bb.sdk.threads.list({ ...query, offset, limit: 100 });
    threads.push(...page);
    if (page.length < 100) return threads;
  }
}

const TURN_IN_FLIGHT = new Set(["active", "pending", "starting", "stopping"]);
// Older hosts or partial rows may omit activity fields; absent means none.
type BusyFacts = Pick<SdkThread, "status"> & { hasPendingInteraction?: boolean | null; queuedWork?: string | null; activity?: Partial<SdkThread["activity"]> | null };

/** Live work, a pending question, or queued input keeps a conversation open. */
export function sdkThreadBusy(thread: BusyFacts): boolean {
  const counts = thread.activity ?? {};
  return TURN_IN_FLIGHT.has(thread.status) || thread.hasPendingInteraction === true || (thread.queuedWork ?? "none") !== "none"
    || [counts.activeWorkflowCount, counts.activeBackgroundAgentCount, counts.activeBackgroundCommandCount, counts.activePlanModeCount].some((count) => (count ?? 0) > 0);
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
  for (const thread of threads) {
    const seen = new Set<string>();
    for (let id: string | null = thread.id; id !== null && !seen.has(id); id = byId.get(id)?.parentThreadId ?? null) {
      seen.add(id);
      const bound = owner(id);
      if (bound !== null && bound !== "") { owners.set(thread.id, bound); break; }
    }
  }
  return owners;
}

/**
 * The bot's one conversation: its newest segment (lib/segments.ts), completed or not.
 * It is the click target, the default `bb bots message` recipient and the protected main.
 * `threads` are one bot's own threads.
 */
export function mainConversationId(threads: readonly CompletionThread[], rule: SegmentRule = {}): string | null {
  return botSegments(threads, rule).at(-1)?.id ?? null;
}
function botSegments<T extends CompletionThread>(threads: readonly T[], rule: SegmentRule): T[] {
  const ids = new Set(threads.map((thread) => thread.id));
  return conversationSegments(threads, (id) => ids.has(id) ? "bot" : null, "bot", rule);
}

const recordRow = z.object({ threadId: z.string(), completedAt: z.number().nullable() });

export function createCompletion(bb: BbPluginApi, store: BotStore, publish: () => void, liveWorkflowOwners: () => Promise<ReadonlySet<string>>, boardThreads: () => ReadonlySet<string>) {
  const db = sql(bb.storage.database());
  // thread_completion is created by the bot store's append-only migrations.
  const settingsHandle = bb.settings.define({
    autoComplete: { type: "boolean", label: "Auto-complete idle bot conversations", description: "Hide a bot's threads once they have been idle for the configured time. The bot's conversation itself is never completed automatically. New activity brings a conversation back.", default: true },
    autoCompleteAfterHours: { type: "number", label: "Auto-complete after (hours idle)", description: "1–2160 hours. Default 72 (3 days).", default: 72 },
    autoArchive: { type: "boolean", label: "Auto-archive completed bot conversations", description: "Archive completed conversations (and their children) after the configured number of days. Never archives a bot's conversation, its earlier segments, or anything pinned or working.", default: false },
    autoArchiveAfterDays: { type: "number", label: "Auto-archive after (days completed)", description: "0–365 days. 0 archives as soon as a conversation is completed. Default 7.", default: 7 },
  });
  const readSettings = async () => normalizeCompletionSettings(await settingsHandle.get());

  const records = () => new Map(db.all(recordRow.extend({ reopenedAt: z.number().nullable() }), "SELECT thread_id AS threadId, completed_at AS completedAt, reopened_at AS reopenedAt FROM thread_completion").map((row) => [row.threadId, row]));
  const upsert = (threadId: string, completedAt: number | null, reopenedAt: number | null) =>
    db.run("INSERT INTO thread_completion(thread_id, completed_at, reopened_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET completed_at = excluded.completed_at, reopened_at = excluded.reopened_at", threadId, completedAt, reopenedAt);
  const markCompleted = (ids: readonly string[], at: number) => { db.transaction(() => { for (const id of ids) upsert(id, at, null); }); publish(); };
  /** Activity only touches conversations that are currently completed; it restarts the idle clock. */
  const reopenForActivity = (threadId: string) => {
    if (db.run("UPDATE thread_completion SET completed_at = NULL, reopened_at = ? WHERE thread_id = ? AND completed_at IS NOT NULL", Date.now(), threadId) > 0) publish();
  };

  const listThreads = async () => (await allThreads(bb, { archived: false }))
    .filter((thread) => thread.archivedAt === null && thread.deletedAt === null && thread.visibility !== "hidden");

  let running: Promise<unknown> | null = null;
  function evaluate() {
    running ??= (async () => {
      const settings = await readSettings();
      if (!settings.autoComplete && !settings.autoArchive) return;
      const [threads, workflowOwners] = await Promise.all([listThreads(), liveWorkflowOwners()]);
      const owners = ownersByThread(threads, store.owner);
      const now = Date.now();
      const current = records();
      const completed: string[] = [];
      const archived: string[] = [];
      const exempt = boardThreads();
      for (const botId of new Set(owners.values())) {
        if (!store.get(botId)) continue;
        // A running BB workflow keeps the conversation that started it open.
        const view = threads.filter((thread) => owners.get(thread.id) === botId)
          .map((thread) => ({ ...toCompletionThread(thread), ...(workflowOwners.has(thread.id) ? { busy: true } : {}) }));
        const rule = store.segmentRule();
        const decision = decideCompletion({ threads: view, records: current, mainId: mainConversationId(view, rule), now, settings, exempt });
        completed.push(...decision.complete);
        // Earlier segments are the conversation's history: never archive them, so retention never deletes it.
        const segments = new Set(botSegments(view, rule).map((thread) => thread.id));
        archived.push(...decision.archive.filter((threadId) => !segments.has(threadId)));
      }
      if (completed.length > 0) markCompleted(completed, now);
      for (const threadId of archived) {
        try { await bb.sdk.threads.archive({ threadId }); }
        catch (error) { bb.log.warn(`Could not auto-archive ${threadId}: ${errorText(error)}`); }
      }
    })().finally(() => { running = null; });
    return running;
  }

  bb.background.schedule("auto-complete", "*/15 * * * *", async () => { await evaluate(); });
  settingsHandle.onChange(() => { void evaluate().catch((error: unknown) => { bb.log.warn(`Auto-complete evaluation failed: ${errorText(error)}`); }); });
  // Real activity reopens a completed conversation and restarts its idle clock.
  for (const event of ["thread.active", "interaction.pending", "thread.unarchived"] as const) bb.events.on(event, ({ thread }) => { reopenForActivity(thread.id); });
  bb.events.on("thread.deleted", ({ thread }) => {
    if (db.run("DELETE FROM thread_completion WHERE thread_id = ?", thread.id) > 0) publish();
  });

  return {
    /** Workflow progress on a conversation counts as its own activity. */
    reopenForActivity,
    /** Manually complete a conversation and its subtree, or reopen just this one (always restarting its idle clock). */
    async setCompleted(threadId: string, completed: boolean) {
      if (!completed) { upsert(threadId, null, Date.now()); publish(); return { ok: true as const, threadIds: [threadId] }; }
      const now = Date.now();
      const threads = await listThreads();
      if (!threads.some((thread) => thread.id === threadId)) throw new Error("This conversation is archived or no longer available.");
      const ids = [threadId, ...descendantIds(threads, threadId)];
      markCompleted(ids, now);
      const settings = await readSettings();
      if (settings.autoArchive && settings.autoArchiveAfterDays === 0) void evaluate().catch(() => undefined);
      return { ok: true as const, threadIds: ids };
    },
    completions: () => db.all(recordRow, "SELECT thread_id AS threadId, completed_at AS completedAt FROM thread_completion")
      .flatMap(({ threadId, completedAt }) => completedAt === null ? [] : [{ threadId, completedAt }]),
  };
}
