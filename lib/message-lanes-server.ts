// Applies lib/message-lanes.ts to every thread on the server: the dispatch hook's answer, and
// the reorder of each thread's queue whenever a row is queued.
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";

type ThreadQueuedMessage = PluginThreadEventPayloads["message.queued"]["entry"];
import { laneDecision, lanePlan, pendingTyped } from "./message-lanes";
import { isNotFound } from "./plugin-send";

type TypedRow = Pick<ThreadQueuedMessage, "id" | "initiator" | "senderThreadId" | "originPluginId" | "state" | "sendAt" | "content">;

export function createMessageLanes(bb: BbPluginApi) {
  // Typed rows per thread, kept from queue events, so a dispatch of his row releases what waited behind it.
  const typed = new Map<string, Map<string, TypedRow>>();
  // Threads where this plugin returned `wait` (or saw a row waitingOn this plugin at start).
  const heldThreads = new Set<string>();
  const chains = new Map<string, Promise<void>>();
  type PendingOrder = { retries: number; awaiting: (readonly string[])[]; promise: Promise<void> };
  const pendingOrders = new Map<string, PendingOrder>();

  function appendAwaiting(target: (readonly string[])[], incoming?: readonly string[]) {
    if (!incoming?.length) return;
    const key = incoming.join("\0");
    if (target.some((group) => group.join("\0") === key)) return;
    target.push([...incoming]);
  }

  function remember(threadId: string, row: TypedRow) {
    const rows = typed.get(threadId) ?? new Map<string, TypedRow>();
    // A sendAt is judged when the hook decides, so keep every typed row that is still waiting.
    if (pendingTyped(row, bb.pluginId, Number.POSITIVE_INFINITY)) rows.set(row.id, row); else rows.delete(row.id);
    if (rows.size) typed.set(threadId, rows); else typed.delete(threadId);
  }
  /** Replace a thread's typed rows from a fresh list; true when one that was waiting is gone. */
  function refresh(threadId: string, rows: readonly ThreadQueuedMessage[]): boolean {
    const before = new Set(typed.get(threadId)?.keys() ?? []);
    typed.delete(threadId);
    let anyHeld = false;
    for (const row of rows) {
      remember(threadId, row);
      if (row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === bb.pluginId) anyHeld = true;
    }
    if (anyHeld) heldThreads.add(threadId); else heldThreads.delete(threadId);
    const after = typed.get(threadId);
    return [...before].some((id) => !after?.has(id));
  }
  async function released() { await bb.experimental_hooks.recheck("message.dispatch"); }

  function onThread(threadId: string, work: () => Promise<void>) {
    const next = (chains.get(threadId) ?? Promise.resolve()).then(work).catch((error) => {
      if (isNotFound(error)) {
        typed.delete(threadId);
        heldThreads.delete(threadId);
        return;
      }
      bb.log.warn(`Message lanes: ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    chains.set(threadId, next);
    void next.finally(() => { if (chains.get(threadId) === next) chains.delete(threadId); });
    return next;
  }

  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { disposed = true; for (const timer of timers) clearTimeout(timer); timers.clear(); });
  async function runOrder(threadId: string, retries: number, awaiting: readonly (readonly string[])[]): Promise<void> {
    let rows = await bb.sdk.threads.queuedMessages.list({ threadId });
    const gone = refresh(threadId, rows);
    // Moves clear every group, so plan once more after them to group what is now at the head.
    for (let pass = 0; pass < 2; pass++) {
      const ops = lanePlan(rows, bb.pluginId, Date.now());
      for (const op of ops) {
        if (op.kind === "move") { const { kind: _, ...move } = op; await bb.sdk.threads.queuedMessages.reorder({ threadId, ...move }); }
        else {
          const { kind: _, ...group } = op;
          // Grouping only saves turns; a queue that changed under it is laid out again on the next event.
          await bb.sdk.threads.queuedMessages.setGroupBoundary({ threadId, ...group }).catch((error: unknown) => {
            bb.log.debug(`Message lanes: ${threadId}: group skipped: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      if (!ops.some((op) => op.kind === "move")) break;
      rows = await bb.sdk.threads.queuedMessages.list({ threadId });
    }
    if (gone) await released();
    // BB 0.51.0 hides claimed rows from queuedMessages.list; keep polling briefly until requeued rows reappear.
    const rowIds = awaiting.length > 0 ? new Set(rows.map((row) => row.id)) : null;
    const unresolved = rowIds ? awaiting.filter((group) => !group.some((id) => rowIds.has(id))) : [];
    const stillClaimed = (rows.some((row) => row.state === "claimed") && rows.some((row) => row.state !== "claimed"))
      || unresolved.length > 0;
    if (!disposed && retries > 0 && stillClaimed) {
      const delayMs = awaiting.length > 0 ? 100 : 500;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!disposed) void enqueueOrder(threadId, retries - 1, unresolved);
      }, delayMs);
      timers.add(timer);
    }
  }

  /**
   * Lays out a thread's queue in lanes: his rows first, theirs grouped into one turn. BB checks each
   * call against the order it was computed from. Bursts on the same thread coalesce into at most one
   * trailing pass behind the currently running pass, unioning awaitingIds across coalesced callers.
   */
  function enqueueOrder(threadId: string, retries: number, groups: readonly (readonly string[])[]): Promise<void> {
    const waiting = pendingOrders.get(threadId);
    if (waiting) {
      if (retries > waiting.retries) waiting.retries = retries;
      for (const group of groups) appendAwaiting(waiting.awaiting, group);
      return waiting.promise;
    }
    const awaiting: (readonly string[])[] = [];
    for (const group of groups) appendAwaiting(awaiting, group);
    const entry: PendingOrder = { retries, awaiting, promise: Promise.resolve() };
    entry.promise = onThread(threadId, () => {
      if (pendingOrders.get(threadId) === entry) pendingOrders.delete(threadId);
      return runOrder(threadId, entry.retries, entry.awaiting);
    });
    pendingOrders.set(threadId, entry);
    return entry.promise;
  }

  function order(threadId: string, retries = 0, awaitingIds?: readonly string[]): Promise<void> {
    return enqueueOrder(threadId, retries, awaitingIds?.length ? [awaitingIds] : []);
  }

  /** Re-run lane layout after a dispatch hook returns `wait` on a group whose lead was deleted (no `message.queued`). */
  function scheduleOrder(threadId: string, awaitingIds: readonly string[]) {
    if (disposed) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!disposed) void order(threadId, 5, awaitingIds);
    }, 0);
    timers.add(timer);
  }

  bb.events.on("message.queued", async ({ entry }) => { remember(entry.threadId, entry); await order(entry.threadId); });
  for (const name of ["message.dispatched", "message.cancelled"] as const) {
    bb.events.on(name, async ({ entry }) => {
      const had = typed.get(entry.threadId)?.delete(entry.id) ?? false;
      if (!typed.get(entry.threadId)?.size) typed.delete(entry.threadId);
      if (had) await released();
      // Theirs that waited behind his can now go together.
      await order(entry.threadId, 4);
    });
  }
  // A row this plugin holds is released when the thread is free: BB's idle drain skips it. A typed row can
  // also stop waiting without an event (it failed for good, or a sendAt moved it later).
  bb.events.on("thread.idle", async ({ thread }) => {
    if (thread.queuedMessageCount === 0 && !typed.has(thread.id) && !heldThreads.has(thread.id)) return;
    await onThread(thread.id, async () => {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId: thread.id });
      const held = rows.some((row) => row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === bb.pluginId);
      if (refresh(thread.id, rows) || held) await released();
    });
  });
  for (const name of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(name, ({ thread }) => { typed.delete(thread.id); heldThreads.delete(thread.id); });
  }

  async function start() {
    const rows = await bb.sdk.threads.queue.list();
    for (const row of rows) {
      remember(row.threadId, row);
      if (row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === bb.pluginId) heldThreads.add(row.threadId);
    }
  }

  return {
    start,
    scheduleOrder,
    async decide(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
      const decision = laneDecision(ctx, bb.pluginId, false);
      if (decision.action !== "proceed" || laneDecision(ctx, bb.pluginId, true).action === "proceed") {
        if (decision.action === "wait") heldThreads.add(ctx.thread.id);
        return decision;
      }
      // Theirs starting a turn: read the queue, since some of his rows enter it without a message.queued event.
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId: ctx.thread.id });
      refresh(ctx.thread.id, rows);
      const own = new Set(ctx.queuedMessages.map((row) => row.id));
      const now = Date.now();
      const finalDecision = laneDecision(ctx, bb.pluginId, rows.some((row) => !own.has(row.id) && pendingTyped(row, bb.pluginId, now)));
      if (finalDecision.action === "wait") heldThreads.add(ctx.thread.id);
      return finalDecision;
    },
  };
}
