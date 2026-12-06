import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { hiddenCompletedIds, isCompleted, type CompletionThread } from "./completion";

const WORKING_INDICATORS = new Set(["runtime", "workflow", "background-agent", "background-command", "plan-mode", "goal", "working-draft"]);

export function isWorking(thread: PluginSidebarThread): boolean {
  return WORKING_INDICATORS.has(thread.indicator) || Object.values(thread.activity).some((count) => count > 0);
}

type OwnershipThread = Pick<PluginSidebarThread, "id" | "parentThreadId" | "sourceThreadId">;

// Ownership is explicit, or continued by a fork from its source; never inferred
// from a project (several bots can link one) and never from a parent: a child
// spawned or adopted under a bot conversation is that bot's subagent, not the bot.
export function conversationOwners(
  threads: readonly OwnershipThread[],
  bindings: readonly { threadId: string; botId: string }[],
  /** Threads the user set to "No bot": inheritance stops there. */
  detached: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const direct = new Map(bindings.map(({ threadId, botId }) => [threadId, botId]));
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const owners = new Map<string, string>();
  for (const thread of threads) {
    let id: string | null = thread.id;
    const visited = new Set<string>();
    while (id !== null && id !== "" && !visited.has(id)) {
      visited.add(id);
      const owner = direct.get(id);
      if (owner !== undefined && owner !== "") { owners.set(thread.id, owner); break; }
      if (detached.has(id)) break;
      id = byId.get(id)?.sourceThreadId ?? null;
    }
  }
  return owners;
}

export type SubagentAnchor = {
  botId: string;
  /** The nearest bot conversation above it: its tree, group and project/machine seat. */
  conversationId: string;
};

/** Threads below a bot conversation that are not the bot's own: its subagents (background threads). */
export function subagentAnchors(
  threads: readonly OwnershipThread[],
  owners: ReadonlyMap<string, string>,
  detached: ReadonlySet<string> = new Set(),
): Map<string, SubagentAnchor> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const anchors = new Map<string, SubagentAnchor>();
  for (const thread of threads) {
    if (owners.has(thread.id) || detached.has(thread.id)) continue;
    const visited = new Set([thread.id]);
    for (let id = thread.parentThreadId; id !== null && id !== "" && !visited.has(id) && byId.has(id); id = byId.get(id)?.parentThreadId ?? null) {
      visited.add(id);
      const botId = owners.get(id);
      if (botId !== undefined && botId !== "") { anchors.set(thread.id, { botId, conversationId: id }); break; }
      if (detached.has(id)) break;
    }
  }
  return anchors;
}

/** Live work, a raised hand, or queued input: never completed, and it unfolds its bot. */
export function isBusy(thread: PluginSidebarThread): boolean {
  return isWorking(thread) || thread.hasPendingInteraction || thread.indicator === "waiting-for-input" || thread.queuedWork !== "none";
}

export function sidebarCompletionThread(thread: PluginSidebarThread): CompletionThread {
  return {
    id: thread.id, parentThreadId: thread.parentThreadId, createdAt: thread.createdAt, updatedAt: thread.updatedAt,
    titleFallback: thread.titleFallback, latestAttentionAt: thread.latestAttentionAt, pinned: thread.isPinned, busy: isBusy(thread),
  };
}

/**
 * A bot's hidden (completed, folded away) and completed conversations. The conversation being
 * viewed always stays visible (with its ancestors) so navigation never lands
 * on a row the sidebar cannot show.
 */
export function splitCompletedConversations(
  threads: readonly PluginSidebarThread[],
  completions: ReadonlyMap<string, number>,
  activeThreadId: string | null,
) {
  const records = new Map([...completions].map(([threadId, completedAt]) => [threadId, { threadId, completedAt, reopenedAt: null }]));
  const view = threads.map(sidebarCompletionThread);
  const hidden = hiddenCompletedIds(view, records, (thread) => thread.id === activeThreadId);
  const completed = new Set(view.filter((thread) => isCompleted(records.get(thread.id), thread)).map((thread) => thread.id));
  return { hidden, completed };
}
