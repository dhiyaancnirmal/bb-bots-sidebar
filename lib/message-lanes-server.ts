// Applies lib/message-lanes.ts to every thread on the server: the dispatch hook's answer, and
// the reorder of each thread's queue whenever a row is queued.
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { errorText, keyedSerial } from "./kernel";
import { laneDecision, lanePlan, pendingTyped } from "./message-lanes";

type ThreadQueuedMessage = PluginThreadEventPayloads["message.queued"]["entry"];

export function createMessageLanes(bb: BbPluginApi) {
  // Typed rows per thread, kept from queue events, so a dispatch of his row releases what waited behind it.
  const typed = new Map<string, Set<string>>();
  const serial = keyedSerial();

  function remember(threadId: string, row: ThreadQueuedMessage) {
    const rows = typed.get(threadId) ?? new Set<string>();
    // A sendAt is judged when the hook decides, so keep every typed row that is still waiting.
    if (pendingTyped(row, bb.pluginId, Number.POSITIVE_INFINITY)) rows.add(row.id); else rows.delete(row.id);
    if (rows.size > 0) typed.set(threadId, rows); else typed.delete(threadId);
  }
  /** Replace a thread's typed rows from a fresh list; true when one that was waiting is gone. */
  function refresh(threadId: string, rows: readonly ThreadQueuedMessage[]): boolean {
    const before = [...typed.get(threadId) ?? []];
    typed.delete(threadId);
    for (const row of rows) remember(threadId, row);
    const after = typed.get(threadId);
    return before.some((id) => after?.has(id) !== true);
  }
  const released = () => bb.experimental_hooks.recheck("message.dispatch");
  const onThread = (threadId: string, work: () => Promise<void>) =>
    serial(threadId, work).catch((error: unknown) => { bb.log.warn(`Message lanes: ${threadId}: ${errorText(error)}`); });

  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });
  /**
   * Lays out a thread's queue in lanes: his rows first, theirs grouped into one turn. BB checks each
   * call against the order it was computed from. A row still dispatching blocks grouping, so look
   * again shortly after it has gone.
   */
  function order(threadId: string, retries = 0): Promise<void> {
    return onThread(threadId, async () => {
      let rows = await bb.sdk.threads.queuedMessages.list({ threadId });
      const gone = refresh(threadId, rows);
      // Moves clear every group, so plan once more after them to group what is now at the head.
      for (let pass = 0; pass < 2; pass++) {
        const ops = lanePlan(rows, bb.pluginId, Date.now());
        for (const op of ops) {
          switch (op.kind) {
            case "move":
              await bb.sdk.threads.queuedMessages.reorder({ threadId, queuedMessageId: op.queuedMessageId, previousQueuedMessageId: op.previousQueuedMessageId, nextQueuedMessageId: op.nextQueuedMessageId });
              break;
            case "group":
              // Grouping only saves turns; a queue that changed under it is laid out again on the next event.
              await bb.sdk.threads.queuedMessages.setGroupBoundary({ threadId, groupBoundaryQueuedMessageId: op.groupBoundaryQueuedMessageId, expectedGroupedPrefixQueuedMessageIds: op.expectedGroupedPrefixQueuedMessageIds })
                .catch((error: unknown) => { bb.log.debug(`Message lanes: ${threadId}: group skipped: ${errorText(error)}`); });
          }
        }
        if (!ops.some((op) => op.kind === "move")) break;
        rows = await bb.sdk.threads.queuedMessages.list({ threadId });
      }
      if (gone) await released();
      if (retries > 0 && rows.some((row) => row.state === "claimed") && rows.some((row) => row.state !== "claimed")) {
        const timer = setTimeout(() => { timers.delete(timer); void order(threadId, retries - 1); }, 500);
        timers.add(timer);
      }
    });
  }

  bb.events.on("message.queued", async ({ entry }) => { remember(entry.threadId, entry); await order(entry.threadId); });
  for (const name of ["message.dispatched", "message.cancelled"] as const) {
    bb.events.on(name, async ({ entry }) => {
      const rows = typed.get(entry.threadId);
      const had = rows?.delete(entry.id) ?? false;
      if (rows === undefined || rows.size === 0) typed.delete(entry.threadId);
      if (had) await released();
      // Theirs that waited behind his can now go together.
      await order(entry.threadId, 4);
    });
  }
  // A row this plugin holds is released when the thread is free: BB's idle drain skips it. A typed row can
  // also stop waiting without an event (it failed for good, or a sendAt moved it later).
  bb.events.on("thread.idle", async ({ thread }) => {
    await onThread(thread.id, async () => {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId: thread.id });
      const held = rows.some((row) => row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === bb.pluginId);
      if (refresh(thread.id, rows) || held) await released();
    });
  });
  for (const name of ["thread.archived", "thread.deleted"] as const) bb.events.on(name, ({ thread }) => { typed.delete(thread.id); });

  return {
    async start() {
      for (const row of await bb.sdk.threads.queue.list()) remember(row.threadId, row);
    },
    async decide(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
      const decision = laneDecision(ctx, bb.pluginId, false);
      if (decision.action !== "proceed" || laneDecision(ctx, bb.pluginId, true).action === "proceed") return decision;
      // Theirs starting a turn: read the queue, since some of his rows enter it without a message.queued event.
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId: ctx.thread.id });
      refresh(ctx.thread.id, rows);
      const own = new Set(ctx.queuedMessages.map((row) => row.id));
      const now = Date.now();
      return laneDecision(ctx, bb.pluginId, rows.some((row) => !own.has(row.id) && pendingTyped(row, bb.pluginId, now)));
    },
  };
}
