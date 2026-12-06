// Manual placement wins; unplaced conversations follow in stable newest-first
// creation order. Activity, unread state, and navigation never reshuffle rows.
export function orderConversations<T extends { id: string; createdAt: number }>(threads: readonly T[], order: readonly string[] = []): T[] {
  const ranks = new Map(order.map((id, index) => [id, index]));
  return [...threads].sort((a, b) => firstNonZero((ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity), b.createdAt - a.createdAt, a.id.localeCompare(b.id)));
}

/** Chained comparisons, like `a || b || c` on numbers: the first that is neither 0 nor NaN, else the last. */
export function firstNonZero(...values: number[]): number {
  return values.find((value) => value !== 0 && !Number.isNaN(value)) ?? values.at(-1) ?? 0;
}

export function conversationRoots<T extends { id: string; parentThreadId: string | null }>(threads: readonly T[]): T[] {
  const ids = new Set(threads.map(thread => thread.id));
  return threads.filter(thread => thread.parentThreadId === null || thread.parentThreadId === "" || !ids.has(thread.parentThreadId));
}
