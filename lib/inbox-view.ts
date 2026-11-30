import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import type { BoardChannel, BoardDecision } from "./swarm-board-schema";
import { conversationOwners, isWorking } from "./conversations";
import { threadStatus, type ThreadStatus } from "./bot-view";

export type InboxTab = "primary" | "later" | "archived";
export type InboxItemKind = "decision" | "thread";

export type ProjectLike = { id: string; name: string };

export type InboxItem = {
  id: string;
  kind: InboxItemKind;
  tab: InboxTab;
  title: string;
  summary: string;
  createdAt: number;
  sortAt: number;
  unread: boolean;
  archived: boolean;
  status: ThreadStatus | "decision";
  projectId: string | null;
  projectName: string | null;
  botId: string | null;
  bot: BotMetadata | null;
  thread: PluginSidebarThread | null;
  decision: BoardDecision | null;
  channel: BoardChannel | null;
};

export function decisionInboxTab(decision: Pick<BoardDecision, "status">): InboxTab {
  if (decision.status === "pending") return "primary";
  if (decision.status === "snoozed") return "later";
  return "archived";
}

function threadInboxStatus(thread: PluginSidebarThread): ThreadStatus | null {
  const status = threadStatus(thread);
  return status === "waiting" || status === "error" ? status : null;
}

function projectName(projects: readonly ProjectLike[], projectId: string | null): string | null {
  if (!projectId) return null;
  return projects.find((project) => project.id === projectId)?.name ?? null;
}

function threadActivity(thread: PluginSidebarThread): number {
  return Math.max(thread.updatedAt, thread.latestAttentionAt, thread.createdAt);
}

function threadSummary(thread: PluginSidebarThread, status: ThreadStatus): string {
  if (status === "waiting") return thread.hasPendingInteraction ? "Waiting for your input" : "A question is waiting";
  if (thread.indicator === "unread-error") return "Unread error";
  return isWorking(thread) ? "Working with an unread error" : "Needs review";
}

export function buildInboxItems(input: {
  threads: readonly PluginSidebarThread[];
  decisions: readonly BoardDecision[];
  bots: readonly BotMetadata[];
  projects?: readonly ProjectLike[];
  channels?: readonly BoardChannel[];
  threadBindings?: readonly { threadId: string; botId: string }[];
  detachedThreadIds?: ReadonlySet<string>;
  owners?: ReadonlyMap<string, string>;
}): InboxItem[] {
  const owners = input.owners ?? conversationOwners(input.threads, input.threadBindings ?? [], input.detachedThreadIds);
  const botsById = new Map(input.bots.map((bot) => [bot.id, bot]));
  const threadsById = new Map(input.threads.map((thread) => [thread.id, thread]));
  const channelsById = new Map((input.channels ?? []).map((channel) => [channel.id, channel]));
  const projects = input.projects ?? [];
  const items: InboxItem[] = [];

  for (const thread of input.threads) {
    const status = threadInboxStatus(thread);
    if (!status) continue;
    const botId = owners.get(thread.id) ?? null;
    if (!botId) continue;
    items.push({
      id: `thread:${thread.id}`,
      kind: "thread",
      tab: thread.isArchived ? "archived" : "primary",
      title: thread.displayTitle || thread.title || thread.titleFallback || "Untitled conversation",
      summary: threadSummary(thread, status),
      createdAt: thread.createdAt,
      sortAt: threadActivity(thread),
      unread: thread.isUnread,
      archived: thread.isArchived,
      status,
      projectId: thread.projectId ?? null,
      projectName: projectName(projects, thread.projectId ?? null),
      botId,
      bot: botsById.get(botId) ?? null,
      thread,
      decision: null,
      channel: null,
    });
  }

  for (const decision of input.decisions) {
    const linkedThread = decision.threadId ? threadsById.get(decision.threadId) ?? null : null;
    const channel = channelsById.get(decision.channelId) ?? null;
    const inheritedBotId = linkedThread ? owners.get(linkedThread.id) ?? null : null;
    const botId = decision.botId ?? inheritedBotId;
    const projectId = channel?.projectId ?? linkedThread?.projectId ?? null;
    items.push({
      id: `decision:${decision.id}`,
      kind: "decision",
      tab: decisionInboxTab(decision),
      title: decision.title,
      summary: decision.summary,
      createdAt: decision.createdAt,
      sortAt: decision.resolvedAt ?? decision.createdAt,
      unread: linkedThread?.isUnread ?? false,
      archived: decision.status === "approved" || decision.status === "rejected" || decision.status === "converted",
      status: "decision",
      projectId,
      projectName: projectName(projects, projectId),
      botId,
      bot: botId ? botsById.get(botId) ?? null : null,
      thread: linkedThread,
      decision,
      channel,
    });
  }

  return items.sort((a, b) => b.sortAt - a.sortAt || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export function visibleInboxItems(items: readonly InboxItem[], tab: InboxTab, unreadOnly: boolean): InboxItem[] {
  return items.filter((item) => item.tab === tab && (!unreadOnly || item.unread));
}

export function inboxCounts(items: readonly InboxItem[]) {
  const counts = { primary: 0, later: 0, archived: 0, unread: 0 };
  for (const item of items) {
    counts[item.tab] += 1;
    if (item.unread) counts.unread += 1;
  }
  return counts;
}

export function inboxStatusLabel(item: Pick<InboxItem, "kind" | "status" | "decision" | "thread">): string {
  if (item.kind === "decision") {
    const status = item.decision?.status;
    if (status === "pending") return "Decision needed";
    if (status === "snoozed") return "Snoozed decision";
    if (status === "approved") return "Approved decision";
    if (status === "rejected") return "Rejected decision";
    return "Converted decision";
  }
  if (item.status === "waiting") return "Waiting for you";
  if (item.status === "error") return "Error";
  return "Thread";
}
