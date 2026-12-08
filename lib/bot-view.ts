import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink, ProjectOwner, RaiseCount } from "../contract";
import { conversationOwners, isBusy, isWorking, sidebarCompletionThread, splitCompletedConversations, subagentAnchors, type SubagentAnchor } from "./conversations";
import { orderConversations } from "./conversation-order";
import { conversationSegments, type SegmentRule } from "./segments";
import { isCompleted } from "./completion";

export type ThreadStatus = "idle" | "working" | "waiting" | "unread" | "error";

/**
 * When a thread last did something worth surfacing: finished, failed or asked.
 * Never `updatedAt`: BB also moves it when someone merely views the thread, which
 * would lift a row because it was read. A thread that has not settled yet counts from its creation.
 */
export function threadActivity(thread: Pick<PluginSidebarThread, "latestAttentionAt" | "createdAt">): number {
  return thread.latestAttentionAt || thread.createdAt;
}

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

/**
 * What a bot's row counts (BOT-48): finished tasks, open questions, stuck tasks or a failed conversation,
 * and product decisions waiting on Dhiyaan (`bot_raise` decide; red, like stuck).
 */
export interface BotCounts { done: number; questions: number; stuck: number; decide?: number }
export const NO_COUNTS: BotCounts = { done: 0, questions: 0, stuck: 0 };
export const hasCounts = (counts: BotCounts) => counts.done + counts.questions + counts.stuck + (counts.decide ?? 0) > 0;
/** Red on the row: a stuck task, a failed conversation or a decision waiting on Dhiyaan. */
export const hasRed = (counts: BotCounts) => counts.stuck + (counts.decide ?? 0) > 0;

/** Reads the three counts as words, for accessible names: "2 done, 1 question, 1 stuck". */
export function countsLabel(counts: BotCounts): string {
  return [
    counts.done ? `${counts.done} done` : null,
    counts.questions ? `${counts.questions} ${counts.questions === 1 ? "question" : "questions"}` : null,
    counts.stuck ? `${counts.stuck} stuck` : null,
    counts.decide ? `${counts.decide} ${counts.decide === 1 ? "decision" : "decisions"} needed` : null,
  ].filter(Boolean).join(", ");
}

export interface BotViewRow {
  bot: BotMetadata;
  /** Green, orange and red on the row. Questions cover the bot's own threads, its subagents and the agents it leads on the worker board. */
  counts: BotCounts;
  /** Open questions in the bot's threads and its agents', newest first: the strip opens the first. */
  asking: PluginSidebarThread[];
  /** When the newest counted raise happened, so a fresh green or red lifts the bot. */
  raisedAt: number;
  /** Greens or stuck reds that "Mark seen" can clear (a failed conversation clears when read). */
  markable: boolean;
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
  /** Every live thread owned by the bot, including descendants. Subagents are not here. */
  all: PluginSidebarThread[];
  /**
   * The bot's subagents: threads spawned or adopted under its conversations that are not
   * its own. Working first, then newest. They feed the row's status, avatar and subtitle,
   * and list in the hover card and expanded list; only the visible ones also nest in the tree.
   */
  background: PluginSidebarThread[];
  /** Subagent ids, hidden or shown, so rows can offer "Show in sidebar" / "Hide from sidebar". */
  subagentIds: ReadonlySet<string>;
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
  /** Each subagent's bot and the bot conversation it sits under. */
  anchors: ReadonlyMap<string, SubagentAnchor>;
}

/** The bot's segments as one chain, oldest to newest, so the tree folds them into the newest. */
function segmentAdjacency(botId: string, owners: ReadonlyMap<string, string>, threads: readonly PluginSidebarThread[], rule: SegmentRule) {
  const next = new Map<string, string>();
  const previous = new Map<string, string>();
  const segments = conversationSegments(threads.filter((thread) => owners.get(thread.id) === botId), (id) => owners.get(id), botId, rule);
  for (let index = 1; index < segments.length; index++) {
    next.set(segments[index - 1]!.id, segments[index]!.id);
    previous.set(segments[index]!.id, segments[index - 1]!.id);
  }
  return { next, previous, newest: segments.at(-1)?.id ?? null };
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
  /** The newest segment: the conversation. */
  newest: string | null;
  /** Top-level chains, completed or not. */
  topLevel: number;
}

/**
 * The bot's segments fold into one node, its newest segment (see lib/segments.ts).
 * Its own child threads and shown subagents hang below that node.
 */
function botConversationTree(
  all: readonly PluginSidebarThread[], owners: ReadonlyMap<string, string>,
  bot: Pick<BotMetadata, "id" | "threadOrder">, completions: ReadonlyMap<string, number>, activeThreadId: string | null, rule: SegmentRule,
): BotTree {
  const { next, previous, newest } = segmentAdjacency(bot.id, owners, all, rule);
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
    newest,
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
  /** See SegmentRule.since; omitted treats every bot thread as conversation history. */
  segmentsSince?: number;
  /** Threads that joined their bot after segmentsSince (SegmentRule.lateJoins). */
  lateJoins?: readonly string[];
  activeThreadId?: string | null;
  /** Subagents the user chose to show in the sidebar ("Show in sidebar"). */
  visibleSubagents?: ReadonlySet<string>;
  /** Each bot's unreviewed greens and open reds. */
  raiseCounts?: ReadonlyMap<string, RaiseCount>;
  /** Agents on the worker board by thread id, mapped to the bot that leads them. */
  agentLeads?: ReadonlyMap<string, string>;
}): BotView {
  const live = input.threads.filter((thread) => !thread.isArchived && !thread.isHidden);
  const owners = conversationOwners(live, input.bindings, input.detached);
  const anchors = subagentAnchors(live, owners, input.detached);
  const visible = input.visibleSubagents ?? new Set<string>();
  const liveById = new Map(live.map((thread) => [thread.id, thread]));
  const byBot = new Map<string, PluginSidebarThread[]>();
  const backgroundByBot = new Map<string, PluginSidebarThread[]>();
  const chatRows: PluginSidebarThread[] = [];
  const push = (map: Map<string, PluginSidebarThread[]>, key: string, thread: PluginSidebarThread) => map.set(key, [...(map.get(key) ?? []), thread]);
  for (const thread of live) {
    const botId = owners.get(thread.id);
    if (botId) { push(byBot, botId, thread); continue; }
    const anchor = anchors.get(thread.id);
    if (anchor) { push(backgroundByBot, anchor.botId, thread); continue; }
    chatRows.push(thread);
  }
  // A visible subagent nests under its nearest ancestor that the tree shows; hidden ones in between are skipped.
  const shownParent = (thread: PluginSidebarThread) => {
    let parent = thread.parentThreadId;
    while (parent && anchors.has(parent) && !visible.has(parent)) parent = liveById.get(parent)?.parentThreadId ?? null;
    return parent;
  };
  const activeAnchor = input.activeThreadId ? anchors.get(input.activeThreadId) : undefined;
  const completions = input.completions ?? new Map<string, number>();
  const completionRecords = new Map([...completions].map(([threadId, completedAt]) => [threadId, { threadId, completedAt, reopenedAt: null }]));
  const rows = input.bots.map((bot): BotViewRow => {
    const all = byBot.get(bot.id) ?? [];
    // Opening a hidden subagent reveals the conversation it runs under.
    const activeId = activeAnchor && activeAnchor.botId === bot.id && !visible.has(input.activeThreadId!) ? activeAnchor.conversationId : input.activeThreadId ?? null;
    const subagents = backgroundByBot.get(bot.id) ?? [];
    // Shown subagents join the tree, so completion folds them like any child row.
    const shown = subagents.filter((thread) => visible.has(thread.id)).map((thread) => ({ ...thread, parentThreadId: shownParent(thread) }));
    // A completed subagent, or one under a completed conversation, leaves the background list unless it is busy or open.
    const hiddenOwn = splitCompletedConversations(all, completions, activeId).hidden;
    const settled = (thread: PluginSidebarThread) => thread.id !== input.activeThreadId && !isBusy(thread)
      && (isCompleted(completionRecords.get(thread.id), sidebarCompletionThread(thread)) || hiddenOwn.has(anchors.get(thread.id)!.conversationId));
    const background = subagents.filter((thread) => !settled(thread)).sort((a, b) => Number(isBusy(b)) - Number(isBusy(a)) || threadActivity(b) - threadActivity(a) || a.id.localeCompare(b.id));
    const tree = botConversationTree([...all, ...shown], owners, bot, input.completions ?? new Map(), activeId, { links: input.harnessLinks, since: input.segmentsSince, lateJoins: input.lateJoins });
    const rowThreads = treeRows(tree);
    // The one conversation: its newest segment, completed or not.
    const listedRoots = [...tree.roots, ...tree.completedRoots];
    const primary = listedRoots.find((thread) => thread.id === tree.newest) ?? listedRoots.find((thread) => owners.get(thread.id) === bot.id) ?? null;
    const backgroundStatus = background.map((thread) => { const status = threadStatus(thread); return status === "unread" ? "idle" : status; });
    const listedIds = new Set(rowThreads.map((thread) => thread.id));
    const own = new Set([...all, ...subagents].map((thread) => thread.id));
    const agents = input.agentLeads ? live.filter((thread) => input.agentLeads!.get(thread.id) === bot.id && !own.has(thread.id)) : [];
    const asking = [...all, ...subagents, ...agents].filter((thread) => threadStatus(thread) === "waiting").sort((a, b) => threadActivity(b) - threadActivity(a) || a.id.localeCompare(b.id));
    const raised = input.raiseCounts?.get(bot.id);
    // The bot itself in error is red too: nobody is left to escalate to.
    const failed = all.some((thread) => threadStatus(thread) === "error");
    return {
      bot,
      counts: { done: raised?.done ?? 0, questions: asking.length, stuck: (raised?.stuck ?? 0) + (failed ? 1 : 0), ...(raised?.decide ? { decide: raised.decide } : {}) },
      asking,
      raisedAt: Math.max(raised?.done ? raised.doneAt : 0, raised?.stuck ? raised.stuckAt : 0, raised?.decide ? raised.decideAt ?? 0 : 0),
      markable: Boolean(raised && raised.done + raised.stuck + (raised.decide ?? 0) > 0),
      primary,
      roots: tree.roots,
      children: tree.children,
      completedRoots: tree.completedRoots,
      completedChildren: tree.completedChildren,
      activePath: tree.activePath,
      completed: tree.completed,
      rowCount: rowThreads.length + background.filter((thread) => !visible.has(thread.id)).length,
      all,
      background,
      subagentIds: new Set(subagents.map((thread) => thread.id)),
      total: tree.topLevel,
      // A subagent's or an earlier segment's work, question or failure shows on its bot; its unread state does not,
      // so the unread badge always matches the rows it counts.
      status: strongestStatus([...all.map((thread) => { const status = threadStatus(thread); return status === "unread" && !listedIds.has(thread.id) ? "idle" : status; }), ...backgroundStatus]),
      unread: rowThreads.filter((thread) => thread.isUnread && owners.has(thread.id)).length,
      lastActivityAt: [...all, ...background].reduce((latest, thread) => Math.max(latest, thread.updatedAt, thread.latestAttentionAt), 0),
    };
  });
  const chats = chatTree(chatRows, input.activeThreadId ?? null);
  return { rows, chats: chats.roots, chatChildrenByParent: chats.childrenByParent, chatActivePath: chats.activePath, owners, anchors };
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function activitySummary(threads: readonly PluginSidebarThread[], background: readonly PluginSidebarThread[]): string {
  const totals = threads.reduce((sum, thread) => ({
    workflows: sum.workflows + thread.activity.workflows,
    backgroundAgents: sum.backgroundAgents + thread.activity.backgroundAgents,
    backgroundCommands: sum.backgroundCommands + thread.activity.backgroundCommands,
    planMode: sum.planMode + thread.activity.planMode,
  }), { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 });
  // The bot's own strongest activity, in full alone and short after the background threads.
  const own = totals.backgroundAgents ? [totals.backgroundAgents, "background agent", "agent"] as const
    : totals.backgroundCommands ? [totals.backgroundCommands, "background command", "command"] as const
    : totals.workflows ? [totals.workflows, "workflow", "workflow"] as const : null;
  const runningThreads = background.filter(isWorking).length;
  // Counts only the running ones, so it says so; the expanded toggle counts them all ("3 background threads").
  if (runningThreads) return [`${runningThreads} running in background`, ...(own ? [plural(own[0], own[2])] : [])].join(" · ");
  if (own) return plural(own[0], own[1]);
  if (totals.planMode) return "Planning…";
  return "Working…";
}

/**
 * The bot row's second line: what the bot is doing, else its last message. BB's
 * generated thread titles are deliberately not a source.
 */
export function botSubtitle(row: Pick<BotViewRow, "all" | "status"> & Partial<Pick<BotViewRow, "background">>, ownedProjects: readonly string[], lastMessage?: string | null): string {
  if (row.status === "waiting") return "Waiting for input";
  if (row.status === "working") return activitySummary(row.all, row.background ?? []);
  if (lastMessage) return lastMessage;
  if (ownedProjects.length) return ownedProjects.join(", ");
  return row.all.length ? "" : "Ready to chat";
}

/** A bot row inside a project or machine group: the group already names the place. */
export function scopedBotSubtitle(row: Pick<BotViewRow, "all" | "status"> & Partial<Pick<BotViewRow, "background">>, lastMessage?: string | null): string {
  return botSubtitle(row, [], lastMessage);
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
