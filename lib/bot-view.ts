import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink, ProjectOwner } from "../contract";
import { conversationOwners, isBusy, isWorking, splitCompletedConversations } from "./conversations";
import { orderConversations } from "./conversation-order";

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
  /** The bot's one sidebar conversation: the newest live segment of the first ordered root or harness chain. */
  primary: PluginSidebarThread | null;
  /** Every visible top-level conversation, primary first. Harness predecessors never appear. */
  roots: PluginSidebarThread[];
  /** Visible children by parent id. */
  children: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  /** Top-most completed conversations, behind the "N completed" toggle. */
  completedRoots: PluginSidebarThread[];
  /** Children by parent id including completed ones, for the completed reveal. */
  completedChildren: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  /** The viewed conversation and its ancestors in this bot's tree. */
  activePath: ReadonlySet<string>;
  /** Completed conversations, including a viewed one that stays in the main list. */
  completed: ReadonlySet<string>;
  /** Rows the expanded list can show: visible conversations plus the completed ones behind the toggle. */
  rowCount: number;
  /** Every live thread owned by the bot, including descendants, for status and avatar activity. */
  all: PluginSidebarThread[];
  /** Count of live top-level conversation chains, hidden or not. */
  total: number;
  status: ThreadStatus;
  unread: number;
  lastActivityAt: number;
}

export interface BotView {
  rows: BotViewRow[];
  /** Top-level conversations that belong to no bot, newest first. */
  chats: PluginSidebarThread[];
  /** Unassigned child conversations below each unassigned parent, across projects. */
  chatChildrenByParent: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  /** The open chat and every unassigned ancestor that must stay revealed. */
  chatActivePath: ReadonlySet<string>;
  owners: Map<string, string>;
}

function harnessAdjacency(botId: string, owners: ReadonlyMap<string, string>, links: readonly HarnessLink[] | undefined) {
  const next = new Map<string, string>();
  const previous = new Map<string, string>();
  for (const link of links ?? []) {
    if (owners.get(link.sourceThreadId) !== botId || owners.get(link.threadId) !== botId) continue;
    next.set(link.sourceThreadId, link.threadId);
    previous.set(link.threadId, link.sourceThreadId);
  }
  return { next, previous };
}

function conversationChains(threads: readonly PluginSidebarThread[], previous: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): string[][] {
  const seen = new Set<string>();
  const chains: string[][] = [];
  for (const thread of threads) {
    if (seen.has(thread.id)) continue;
    let start = thread.id;
    const backward = new Set([start]);
    while (previous.has(start)) {
      const before = previous.get(start)!;
      if (backward.has(before)) break;
      start = before;
      backward.add(before);
    }
    const chain: string[] = [];
    const forward = new Set<string>();
    let current: string | undefined = start;
    while (current && !forward.has(current)) {
      forward.add(current);
      chain.push(current);
      seen.add(current);
      current = next.get(current);
    }
    chains.push(chain);
  }
  return chains;
}

interface BotTree {
  /** Visible top-level conversations, in the bot's order. The first is the primary. */
  roots: PluginSidebarThread[];
  /** Visible children by parent, ordered like roots. */
  children: Map<string, PluginSidebarThread[]>;
  /** Top-most completed conversations, reachable behind "N completed". */
  completedRoots: PluginSidebarThread[];
  /** Every child by parent, completed ones included, for the completed reveal. */
  completedChildren: Map<string, PluginSidebarThread[]>;
  /** The viewed conversation and its ancestors. */
  activePath: Set<string>;
  /** Conversations that are completed, wherever they are listed. */
  completed: Set<string>;
  /** Top-level chains, completed or not. */
  topLevel: number;
}

/**
 * One node per harness chain (its newest live segment). A chain whose parent is
 * not one of the bot's own live conversations is a root, so nothing is orphaned.
 */
function botConversationTree(
  all: readonly PluginSidebarThread[], links: readonly HarnessLink[] | undefined, owners: ReadonlyMap<string, string>,
  bot: Pick<BotMetadata, "id" | "threadOrder">, completions: ReadonlyMap<string, number>, activeThreadId: string | null,
): BotTree {
  const { next, previous } = harnessAdjacency(bot.id, owners, links);
  const byId = new Map(all.map((thread) => [thread.id, thread]));
  const repOf = new Map<string, PluginSidebarThread>();
  const chains: { rep: PluginSidebarThread; members: PluginSidebarThread[] }[] = [];
  for (const ids of conversationChains(all, previous, next)) {
    const members = ids.map((id) => byId.get(id)).filter((thread): thread is PluginSidebarThread => Boolean(thread));
    const rep = members.at(-1);
    if (!rep) continue;
    chains.push({ rep, members });
    for (const member of members) repOf.set(member.id, rep);
  }
  const parentOf = new Map<string, string>();
  for (const { rep, members } of chains) {
    for (const member of members) {
      const parent = member.parentThreadId ? repOf.get(member.parentThreadId) : undefined;
      if (parent && parent.id !== rep.id) { parentOf.set(rep.id, parent.id); break; }
    }
  }
  for (const { rep } of chains) {
    const seen = new Set([rep.id]);
    for (let id = parentOf.get(rep.id); id; id = parentOf.get(id)) {
      if (id === rep.id) { parentOf.delete(rep.id); break; }
      if (seen.has(id)) break;
      seen.add(id);
    }
  }
  const reps = chains.map(({ rep }) => rep);
  // The completion split sees the chain representatives, wired through their resolved parents.
  const nodes = reps.map((rep) => ({ ...rep, parentThreadId: parentOf.get(rep.id) ?? null }));
  const activeRep = activeThreadId ? repOf.get(activeThreadId)?.id ?? activeThreadId : null;
  const { hidden, completed } = splitCompletedConversations(nodes, completions, activeRep);
  const order = (list: PluginSidebarThread[]) => orderConversations(list, bot.threadOrder);
  const childrenOf = (include: (thread: PluginSidebarThread) => boolean) => {
    const map = new Map<string, PluginSidebarThread[]>();
    for (const rep of reps) {
      const parent = parentOf.get(rep.id);
      if (!parent || !include(rep)) continue;
      map.set(parent, [...(map.get(parent) ?? []), rep]);
    }
    for (const [id, list] of map) map.set(id, order(list));
    return map;
  };
  const isShown = (thread: PluginSidebarThread) => !hidden.has(thread.id);
  const activePath = new Set<string>();
  for (let id = activeRep ?? undefined; id && !activePath.has(id); id = parentOf.get(id)) activePath.add(id);
  return {
    roots: order(reps.filter((rep) => !parentOf.has(rep.id) && isShown(rep))),
    children: childrenOf(isShown),
    completedRoots: order(reps.filter((rep) => hidden.has(rep.id) && !(parentOf.has(rep.id) && hidden.has(parentOf.get(rep.id)!)))),
    completedChildren: childrenOf(() => true),
    activePath,
    completed,
    topLevel: reps.filter((rep) => !parentOf.has(rep.id)).length,
  };
}

function treeRows(tree: BotTree): PluginSidebarThread[] {
  const out: PluginSidebarThread[] = [];
  const seen = new Set<string>();
  const walk = (thread: PluginSidebarThread, children: ReadonlyMap<string, PluginSidebarThread[]>) => {
    if (seen.has(thread.id)) return;
    seen.add(thread.id);
    out.push(thread);
    for (const child of children.get(thread.id) ?? []) walk(child, children);
  };
  for (const root of tree.roots) walk(root, tree.children);
  for (const root of tree.completedRoots) walk(root, tree.completedChildren);
  return out;
}

function chatTree(chatRows: readonly PluginSidebarThread[], activeThreadId: string | null) {
  const ids = new Set(chatRows.map((thread) => thread.id));
  const byId = new Map(chatRows.map((thread) => [thread.id, thread]));
  const childrenByParent = new Map<string, PluginSidebarThread[]>();
  const roots: PluginSidebarThread[] = [];
  for (const thread of chatRows) {
    if (thread.parentThreadId && ids.has(thread.parentThreadId)) {
      const children = childrenByParent.get(thread.parentThreadId) ?? [];
      children.push(thread);
      childrenByParent.set(thread.parentThreadId, children);
    } else {
      roots.push(thread);
    }
  }
  const activity = (thread: PluginSidebarThread) => Math.max(thread.updatedAt, thread.latestAttentionAt);
  const byActivity = (a: PluginSidebarThread, b: PluginSidebarThread) => activity(b) - activity(a) || a.id.localeCompare(b.id);
  roots.sort(byActivity);
  for (const children of childrenByParent.values()) children.sort(byActivity);
  const activePath = new Set<string>();
  const path = new Set<string>();
  let active = activeThreadId ? byId.get(activeThreadId) : undefined;
  while (active && !path.has(active.id)) {
    path.add(active.id);
    activePath.add(active.id);
    active = active.parentThreadId ? byId.get(active.parentThreadId) : undefined;
  }
  return { roots, childrenByParent, activePath };
}

/** Bots with one primary conversation each, plus unassigned threads as a recursive chat tree. */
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
  const byBot = new Map<string, PluginSidebarThread[]>();
  const chatRows: PluginSidebarThread[] = [];
  for (const thread of live) {
    const botId = owners.get(thread.id);
    if (!botId) { chatRows.push(thread); continue; }
    const list = byBot.get(botId) ?? [];
    list.push(thread);
    byBot.set(botId, list);
  }
  const rows = input.bots.map((bot): BotViewRow => {
    const all = byBot.get(bot.id) ?? [];
    const tree = botConversationTree(all, input.harnessLinks, owners, bot, input.completions ?? new Map(), input.activeThreadId ?? null);
    const rowThreads = treeRows(tree);
    const [primary = null] = tree.roots;
    return {
      bot,
      primary,
      roots: tree.roots,
      children: tree.children,
      completedRoots: tree.completedRoots,
      completedChildren: tree.completedChildren,
      activePath: tree.activePath,
      completed: tree.completed,
      rowCount: rowThreads.length,
      all,
      total: tree.topLevel,
      status: strongestStatus(all.map(threadStatus)),
      unread: rowThreads.filter((thread) => thread.isUnread).length,
      lastActivityAt: all.reduce((latest, thread) => Math.max(latest, thread.updatedAt, thread.latestAttentionAt), 0),
    };
  });
  const chats = chatTree(chatRows, input.activeThreadId ?? null);
  return { rows, chats: chats.roots, chatChildrenByParent: chats.childrenByParent, chatActivePath: chats.activePath, owners };
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function activitySummary(threads: readonly PluginSidebarThread[]): string {
  const totals = threads.reduce((sum, thread) => ({
    workflows: sum.workflows + thread.activity.workflows,
    backgroundAgents: sum.backgroundAgents + thread.activity.backgroundAgents,
    backgroundCommands: sum.backgroundCommands + thread.activity.backgroundCommands,
    planMode: sum.planMode + thread.activity.planMode,
  }), { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 });
  if (totals.backgroundAgents) return plural(totals.backgroundAgents, "background agent");
  if (totals.backgroundCommands) return plural(totals.backgroundCommands, "background command");
  if (totals.workflows) return plural(totals.workflows, "workflow");
  if (totals.planMode) return "Planning…";
  return "Working…";
}

/** The bot row's second line. BB's generated thread titles are deliberately not a source. */
export function botSubtitle(row: Pick<BotViewRow, "all" | "status">, ownedProjects: readonly string[]): string {
  if (row.status === "waiting") return "Waiting for input";
  if (row.status === "working") return activitySummary(row.all);
  if (ownedProjects.length) return ownedProjects.join(", ");
  return row.all.length ? "" : "Ready to chat";
}

export function ownedProjectNames(
  bot: Pick<BotMetadata, "id" | "linkedProjectIds">,
  projects: readonly { id: string; name: string }[],
  owners: readonly ProjectOwner[],
): string[] {
  const ownedIds = new Set(owners.filter((owner) => owner.botId === bot.id && projects.some((project) => project.id === owner.projectId)).map((owner) => owner.projectId));
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const linked = bot.linkedProjectIds.filter((id) => ownedIds.has(id));
  const rest = projects.map((project) => project.id).filter((id) => ownedIds.has(id) && !linked.includes(id));
  return [...linked, ...rest].map((id) => projectNames.get(id)).filter((name): name is string => Boolean(name));
}

export { isBusy };

/** OpenBot's sidebar time: the clock time for today, otherwise "Nov 27". */
export function sidebarTime(timestamp: number, now = new Date()): string {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
