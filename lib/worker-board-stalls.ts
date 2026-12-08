// Stalled-lead watchdog extracted from worker-board-server.ts.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorText } from "./boundary";
import { sdkThreadBusy } from "./completion-server";
import { mapConcurrent } from "./concurrency";
import { sendMode } from "./message-lanes";
import { sendFromThread } from "./plugin-send";
import { readRow, type PreparedStatement } from "./sql-store";
import { formatStallAlert, LEAD_STALL_GAP_MS, leadStalled } from "./worker-board";
import { alertAckRowSchema, frameStallAlert, type WorkerBoardDeps, type WorkerStageRow } from "./worker-board-schemas";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export interface StallWatcherDeps {
  boardDeps: WorkerBoardDeps;
  rowConcurrency: number;
  readRows: () => WorkerStageRow[];
  liveThreads: (ids: readonly string[]) => Promise<Map<string, SdkThread>>;
  ownerOf: (threadId: string) => Promise<string | null>;
  readAck: PreparedStatement;
  writeAck: PreparedStatement;
  dropAck: PreparedStatement;
}

/**
 * Watches every lead the board knows and every bot's conversation (Main's aside) for episodes
 * active for `LEAD_STALL_MS` with no new thread event while no agent it runs is logging work.
 */
export function createStallWatcher(bb: BbPluginApi, deps: StallWatcherDeps) {
  let watching: Promise<{ alerted: string[] }> | null = null;
  let lastWatchAt: number | null = null;
  const unsent = new Set<string>();

  async function lastEvent(thread: SdkThread): Promise<{ at: number; episode: string } | null> {
    const events = await bb.sdk.threads.events.list({ threadId: thread.id, order: "desc", limit: "1" }).catch(() => null);
    if (!events) return null;
    const last = events[0];
    if (last) return { at: last.createdAt, episode: `${last.seq}` };
    const at = thread.updatedAt || thread.createdAt;
    return { at, episode: `status@${at}` };
  }

  async function childActivityAt(leadThreadId: string, openStored: readonly WorkerStageRow[]): Promise<number | null> {
    const children = await bb.sdk.threads.list({ parentThreadId: leadThreadId, archived: false, includeHidden: true, limit: 200 }).catch(() => []);
    const liveById = new Map<string, SdkThread>();
    for (const child of children) {
      if (child.parentThreadId === leadThreadId && child.archivedAt === null && child.deletedAt === null) liveById.set(child.id, child);
    }
    const extraWorkerIds = [...new Set(openStored.filter((row) => row.leadThreadId === leadThreadId && !liveById.has(row.threadId)).map((row) => row.threadId))];
    if (extraWorkerIds.length) {
      for (const [id, thread] of await deps.liveThreads(extraWorkerIds)) liveById.set(id, thread);
    }
    const busy = [...liveById.values()].filter((thread) => sdkThreadBusy(thread));
    if (!busy.length) return null;
    const times = (await mapConcurrent(busy, deps.rowConcurrency, (thread) => lastEvent(thread))).flatMap((event) => event ? [event.at] : []);
    return times.length ? Math.max(...times) : null;
  }

  return function watchStalls(now = Date.now()): Promise<{ alerted: string[] }> {
    watching ??= (async () => {
      const alerted: string[] = [];
      const gap = lastWatchAt === null ? 0 : now - lastWatchAt;
      lastWatchAt = now;
      if (gap < 0 || gap > LEAD_STALL_GAP_MS) return { alerted };
      let main: string | null = null;
      let botConvIds: string[] = [];
      if (deps.boardDeps.allBotConversations) {
        const map = await deps.boardDeps.allBotConversations().catch(() => new Map<string, string>());
        const chiefId = deps.boardDeps.reviewerBotId?.() ?? null;
        main = chiefId ? (map.get(chiefId) ?? null) : (await deps.boardDeps.mainConversation?.().catch(() => null) ?? null);
        botConvIds = [...map.values()];
      } else {
        [main, botConvIds] = await Promise.all([
          deps.boardDeps.mainConversation?.().catch(() => null) ?? Promise.resolve(null),
          deps.boardDeps.botConversations?.().catch(() => []) ?? Promise.resolve([]),
        ]);
      }
      const openStored = deps.readRows().filter((row) => row.closedAt === null);
      const leads = new Set(openStored.filter((row) => row.leadThreadId).map((row) => row.leadThreadId!));
      for (const threadId of botConvIds) leads.add(threadId);
      if (main) leads.delete(main);
      if (!leads.size) return { alerted };
      const threads = await deps.liveThreads([...leads]);
      const activeLeads: { threadId: string; thread: SdkThread }[] = [];
      for (const threadId of leads) {
        const thread = threads.get(threadId);
        if (!thread) continue;
        // leadStalled is always false when not active or waiting on an interaction: skip events.list RPC.
        if (thread.status !== "active" || thread.hasPendingInteraction === true) {
          deps.dropAck.run(`stall:${threadId}`);
          continue;
        }
        activeLeads.push({ threadId, thread });
      }
      const checks = await mapConcurrent(activeLeads, deps.rowConcurrency, async ({ threadId, thread }) => {
        const last = await lastEvent(thread);
        if (!last) return { threadId, thread, last: null, stalled: false };
        const looksStalled = leadStalled({ status: thread.status, pendingInteraction: false, lastEventAt: last.at, now });
        if (!looksStalled) return { threadId, thread, last, stalled: false };
        const childAt = await childActivityAt(threadId, openStored);
        return { threadId, thread, last, stalled: leadStalled({ status: thread.status, pendingInteraction: false, lastEventAt: last.at, now, childActivityAt: childAt }) };
      });
      for (const { threadId, thread, last, stalled } of checks) {
        if (!last) continue;
        const key = `stall:${threadId}`;
        if (!stalled) {
          // Working, waiting on live agents, or idle: forget the episode, so the next stall is reported.
          deps.dropAck.run(key);
          continue;
        }
        if (readRow(deps.readAck, alertAckRowSchema, key)?.fingerprint === last.episode) continue;
        const owner = await deps.ownerOf(threadId);
        const text = formatStallAlert({ threadId, title: thread.title || thread.titleFallback || "", botName: owner ? deps.boardDeps.botName(owner) : null, quietMs: now - last.at });
        if (!main) {
          // Not recorded: once Main has a conversation, the next tick tells it. Logged once per episode.
          if (!unsent.has(`${key}:${last.episode}`)) bb.log.warn(`Worker board: ${text} (no Chief of Staff conversation to tell yet)`);
          unsent.add(`${key}:${last.episode}`);
          continue;
        }
        try {
          await sendFromThread(bb, { threadId: main, mode: sendMode(null), senderThreadId: threadId, input: frameStallAlert(text) });
          deps.writeAck.run(key, last.episode, now);
          alerted.push(threadId);
        } catch (error) { bb.log.warn(`Worker board: stall alert for ${threadId}: ${errorText(error)}`); }
      }
      return { alerted };
    // Cleared in a later microtask: a tick that returns before its first await would otherwise clear the
    // guard before it is assigned, and leave it set for good.
    })().finally(() => { watching = null; });
    return watching;
  };
}
