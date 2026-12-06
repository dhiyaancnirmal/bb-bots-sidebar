// Completion is a plugin-private shelf for bot conversations. A completed
// conversation leaves the bot's list until new activity reopens it. The
// first ordered root conversation (the bot's default "main" target) is never
// completed or archived automatically.

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export type CompletionRecord = {
  threadId: string;
  completedAt: number | null;
  /** Explicit un-complete or reopening activity; restarts the idle clock. */
  reopenedAt: number | null;
};

/** The thread facts completion reads, available from both sidebar and SDK rows. */
export type CompletionThread = {
  id: string;
  parentThreadId: string | null;
  createdAt: number;
  titleFallback?: string | null;
  /** The plugin that spawned the thread; "automations" marks a routine's own run (never a segment). */
  originPluginId?: string | null;
  updatedAt: number;
  latestAttentionAt: number;
  pinned: boolean;
  busy: boolean;
};

export type CompletionSettings = { autoComplete: boolean; autoCompleteAfterHours: number; autoArchive: boolean; autoArchiveAfterDays: number };

/** Clamp user-entered settings; invalid numbers fall back to defaults (72 hours, 7 days). */
export function normalizeCompletionSettings(raw: Partial<Record<keyof CompletionSettings, unknown>>): CompletionSettings {
  const hours = Number(raw.autoCompleteAfterHours);
  const days = Number(raw.autoArchiveAfterDays);
  return {
    autoComplete: raw.autoComplete === undefined || raw.autoComplete === true,
    autoCompleteAfterHours: Number.isFinite(hours) && hours >= 1 && hours <= 24 * 90 ? hours : 72,
    autoArchive: raw.autoArchive === true,
    autoArchiveAfterDays: Number.isFinite(days) && days >= 0 && days <= 365 ? days : 7,
  };
}

/**
 * Whether a stored completion still applies. Live work, a raised hand, or
 * attention newer than the completion bring the conversation back.
 */
export function isCompleted(record: CompletionRecord | undefined, thread: Pick<CompletionThread, "latestAttentionAt" | "busy">): boolean {
  const at = record?.completedAt ?? null;
  return at !== null && !thread.busy && thread.latestAttentionAt <= at;
}

function childrenIndex<T extends { id: string; parentThreadId: string | null }>(threads: readonly T[]) {
  const ids = new Set(threads.map((thread) => thread.id));
  const children = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.parentThreadId === null || !ids.has(thread.parentThreadId)) continue;
    children.set(thread.parentThreadId, [...children.get(thread.parentThreadId) ?? [], thread]);
  }
  return children;
}

export function descendantIds(threads: readonly { id: string; parentThreadId: string | null }[], rootId: string): string[] {
  const children = childrenIndex(threads);
  const result: string[] = [];
  const seen = new Set<string>([rootId]);
  const stack = [...children.get(rootId) ?? []];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    result.push(next.id);
    stack.push(...children.get(next.id) ?? []);
  }
  return result;
}

/**
 * Whether each thread holds over its whole subtree, memoized; a cycle reads as `cycle`.
 * Shared by the visibility and auto-complete walks below.
 */
function subtreeAll<T extends { id: string; parentThreadId: string | null }>(threads: readonly T[], self: (thread: T) => boolean, cycle: boolean, any: boolean) {
  const children = childrenIndex(threads);
  const memo = new Map<string, boolean>();
  const visit = (thread: T, path: Set<string>): boolean => {
    const cached = memo.get(thread.id);
    if (cached !== undefined) return cached;
    if (path.has(thread.id)) return cycle;
    path.add(thread.id);
    const kids = children.get(thread.id) ?? [];
    // `any` visits every child; `all` stops at the first that fails, as the walks always did.
    const result = any ? kids.reduce((shown, child) => visit(child, path) || shown, self(thread)) : self(thread) && kids.every((child) => visit(child, path));
    path.delete(thread.id);
    memo.set(thread.id, result);
    return result;
  };
  return (thread: T) => visit(thread, new Set());
}

/**
 * Conversations hidden from a bot's list: completed, and with no descendant
 * that still needs to be shown. `keepVisible` (for example the conversation
 * being viewed) overrides completion and keeps its ancestors visible.
 */
export function hiddenCompletedIds<T extends CompletionThread>(threads: readonly T[], records: ReadonlyMap<string, CompletionRecord>, keepVisible: (thread: T) => boolean = () => false): Set<string> {
  const shown = subtreeAll(threads, (thread) => keepVisible(thread) || !isCompleted(records.get(thread.id), thread), true, true);
  const visible = new Set(threads.filter(shown).map((thread) => thread.id));
  return new Set(threads.filter((thread) => !visible.has(thread.id)).map((thread) => thread.id));
}

/**
 * Decide the automatic transitions for one bot's conversations.
 *
 * `threads` are the bot's non-archived visible conversations; `mainId` is its
 * first ordered visible root, which is never completed or archived here. A
 * parent completes only when its whole subtree is complete or completing, so a
 * quiet parent never hides a child that still has something to say. Archiving
 * cascades to children in BB, so only fully completed top-most subtrees that
 * do not contain the main conversation are archived. `exempt` are workers on
 * open BB Tasks: the worker board's sweep closes them, not idle time.
 */
export function decideCompletion({ threads, records, mainId, now, settings, exempt = new Set() }: {
  threads: readonly CompletionThread[];
  records: ReadonlyMap<string, CompletionRecord>;
  mainId: string | null;
  now: number;
  settings: CompletionSettings;
  exempt?: ReadonlySet<string>;
}): { complete: string[]; archive: string[] } {
  const completed = (thread: CompletionThread) => isCompleted(records.get(thread.id), thread);
  const held = (thread: CompletionThread) => thread.id === mainId || thread.pinned || thread.busy || exempt.has(thread.id);
  const complete: string[] = [];
  if (settings.autoComplete) {
    const cutoff = now - settings.autoCompleteAfterHours * HOUR_MS;
    const idleSince = (thread: CompletionThread) => Math.max(thread.createdAt, thread.updatedAt, thread.latestAttentionAt, records.get(thread.id)?.reopenedAt ?? 0);
    const qualifies = subtreeAll(threads, (thread) => completed(thread) || (!held(thread) && idleSince(thread) < cutoff), false, false);
    complete.push(...threads.filter((thread) => !completed(thread) && qualifies(thread)).map((thread) => thread.id));
  }

  const archive: string[] = [];
  if (settings.autoArchive) {
    const cutoff = now - settings.autoArchiveAfterDays * DAY_MS;
    const completedAt = (thread: CompletionThread) => complete.includes(thread.id) ? now : completed(thread) ? records.get(thread.id)?.completedAt ?? null : null;
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const archivable = (thread: CompletionThread): boolean => {
      const at = completedAt(thread);
      return !held(thread) && at !== null && at <= cutoff && descendantIds(threads, thread.id).every((id) => {
        const child = byId.get(id);
        return child !== undefined && !held(child) && completedAt(child) !== null;
      });
    };
    for (const thread of threads) {
      // Archive only the top-most archivable ancestor; BB cascades to children.
      const parent = thread.parentThreadId === null ? undefined : byId.get(thread.parentThreadId);
      if (archivable(thread) && !(parent && archivable(parent))) archive.push(thread.id);
    }
  }
  return { complete, archive };
}
