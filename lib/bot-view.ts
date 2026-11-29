import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink } from "../contract";
import { conversationOwners, isBusy, isWorking, orderedBotConversationTree, splitCompletedConversations } from "./conversations";

export type ThreadStatus = "idle" | "working" | "waiting" | "unread" | "error";

/** The one status a row shows. Waiting wins over error, error over working, working over unread. */
export function threadStatus(thread: PluginSidebarThread): ThreadStatus {
  if (thread.hasPendingInteraction || thread.indicator === "waiting-for-input") return "waiting";
  if (thread.isUnread && thread.indicator === "unread-error") return "error";
  if (isWorking(thread)) return "working";
  if (thread.isUnread) return "unread";
  return "idle";
}

const RANK: Record<ThreadStatus, number> = { idle: 0, unread: 1, working: 2, error: 3, waiting: 4 };

export function strongestStatus(statuses: Iterable<ThreadStatus>): ThreadStatus {
  let best: ThreadStatus = "idle";
  for (const status of statuses) if (RANK[status] > RANK[best]) best = status;
  return best;
}

export interface BotViewRow {
  bot: BotMetadata;
  /** Top-level conversations in the bot's own order, finished ones hidden. */
  threads: PluginSidebarThread[];
  /** Forks and spawned children below each conversation, in the bot's own order. */
  childrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  /** The open conversation and every ancestor that must stay revealed. */
  activePath: ReadonlySet<string>;
  /** Count of every live top-level conversation, hidden or not. */
  total: number;
  status: ThreadStatus;
  unread: number;
  lastActivityAt: number;
}

export interface BotView {
  rows: BotViewRow[];
  /** Conversations that belong to no bot, newest first. */
  chats: PluginSidebarThread[];
  owners: Map<string, string>;
}

/** Bots with their conversations inline, plus everything else as plain chats. */
export function buildBotView(input: {
  bots: readonly BotMetadata[];
  threads: readonly PluginSidebarThread[];
  bindings: readonly { threadId: string; botId: string }[];
  detached?: ReadonlySet<string>;
  completions?: ReadonlyMap<string, number>;
  harnessLinks?: readonly HarnessLink[];
  activeThreadId?: string | null;
}): BotView {
  const live = input.threads.filter((thread) => !thread.isArchived && !thread.isHidden);
  const owners = conversationOwners(live, input.bindings, input.detached);
  const displayThreads = new Map(live.map((thread) => [thread.id, thread]));
  // The latest harness occupies the conversation's slot. Earlier segments stay
  // accessible underneath it without changing BB's real parent or archive tree.
  for (const link of input.harnessLinks ?? []) {
    const source = displayThreads.get(link.sourceThreadId);
    const next = displayThreads.get(link.threadId);
    const botId = owners.get(link.threadId);
    if (!source || !next || !botId || owners.get(source.id) !== botId) continue;
    let parentId = source.parentThreadId;
    const ancestors = new Set<string>();
    while (parentId && !ancestors.has(parentId)) {
      ancestors.add(parentId);
      parentId = displayThreads.get(parentId)?.parentThreadId ?? null;
    }
    if (ancestors.has(next.id)) continue;
    displayThreads.set(next.id, { ...next, parentThreadId: source.parentThreadId });
    displayThreads.set(source.id, { ...source, parentThreadId: next.id });
  }
  const byBot = new Map<string, PluginSidebarThread[]>();
  const chatRows: PluginSidebarThread[] = [];
  for (const thread of live) {
    const botId = owners.get(thread.id);
    if (!botId) { chatRows.push(thread); continue; }
    const list = byBot.get(botId) ?? [];
    list.push(displayThreads.get(thread.id) ?? thread);
    byBot.set(botId, list);
  }
  const rows = input.bots.map((bot): BotViewRow => {
    const all = byBot.get(bot.id) ?? [];
    const { shown } = splitCompletedConversations(all, input.completions ?? new Map(), input.activeThreadId ?? null);
    const tree = orderedBotConversationTree(shown, bot.threadOrder, input.activeThreadId ?? null);
    const roots = orderedBotConversationTree(all, bot.threadOrder).roots;
    return {
      bot,
      threads: tree.roots,
      childrenByParent: tree.childrenByParent,
      activePath: tree.activePath,
      total: roots.length,
      status: strongestStatus(all.map(threadStatus)),
      unread: all.filter((thread) => thread.isUnread).length,
      lastActivityAt: all.reduce((latest, thread) => Math.max(latest, thread.updatedAt, thread.latestAttentionAt), 0),
    };
  });
  const chatIds = new Set(chatRows.map((thread) => thread.id));
  const chats = chatRows
    .filter((thread) => !thread.parentThreadId || !chatIds.has(thread.parentThreadId))
    .sort((a, b) => Math.max(b.updatedAt, b.latestAttentionAt) - Math.max(a.updatedAt, a.latestAttentionAt) || a.id.localeCompare(b.id));
  return { rows, chats, owners };
}

export { isBusy };

/** OpenBot's sidebar time: the clock time for today, otherwise "Nov 27". */
export function sidebarTime(timestamp: number, now = new Date()): string {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
