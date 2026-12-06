import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink, ProjectOwner, RaiseCount } from "../contract";
import { conversationOwners, isBusy, isWorking, sidebarCompletionThread, splitCompletedConversations, subagentAnchors, type SubagentAnchor } from "./conversations";
import { orderConversations } from "./conversation-order";
import { conversationSegments, type SegmentRule } from "./segments";
import { isCompleted } from "./completion";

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

/* ---------------------------------------------------------------------------
 * The sidebar View menu: how the same threads are grouped and ordered.
 * Pure view code. Nothing here writes, and no stored data changes shape.
 * ------------------------------------------------------------------------- */

export type ViewGroupBy = "agent" | "project" | "machine" | "status" | "none";
export type ViewSort = "recent" | "manual";

export interface ViewPrefs {
  groupBy: ViewGroupBy;
  sort: ViewSort;
  /** The "Needs you" strip above any grouping, while something waits or failed. */
  showNeedsYou: boolean;
  /** The "N completed" reveals. */
  showCompleted: boolean;
  /** Project and machine groups BB hides (`sidebar.hiddenGroups`). */
  showHidden: boolean;
}

export const DEFAULT_VIEW_PREFS: ViewPrefs = { groupBy: "agent", sort: "recent", showNeedsYou: true, showCompleted: true, showHidden: false };
export const VIEW_GROUP_OPTIONS: readonly { id: ViewGroupBy; label: string }[] = [
  { id: "agent", label: "Agent" }, { id: "project", label: "Project" }, { id: "machine", label: "Machine" }, { id: "status", label: "Status" }, { id: "none", label: "None" },
];

/** Tolerant: a stored value from an older or hand-edited client falls back to the defaults field by field. */
export function parseViewPrefs(raw: unknown): ViewPrefs {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const groupBy = VIEW_GROUP_OPTIONS.find((option) => option.id === value.groupBy)?.id ?? DEFAULT_VIEW_PREFS.groupBy;
  const flag = (key: "showNeedsYou" | "showCompleted" | "showHidden") => typeof value[key] === "boolean" ? value[key] as boolean : DEFAULT_VIEW_PREFS[key];
  return { groupBy, sort: value.sort === "manual" ? "manual" : "recent", showNeedsYou: flag("showNeedsYou"), showCompleted: flag("showCompleted"), showHidden: flag("showHidden") };
}

/**
 * When a thread last did something worth surfacing: finished, failed or asked.
 * Never `updatedAt`: BB also moves it when someone merely views the thread, which
 * would lift a row because it was read. A thread that has not settled yet counts from its creation.
 */
export function threadActivity(thread: Pick<PluginSidebarThread, "latestAttentionAt" | "createdAt">): number {
  return thread.latestAttentionAt || thread.createdAt;
}

/** A bot rises when its own conversation or one of its background threads settles, or it marks a task done or stuck. */
const rowActivity = (row: Pick<BotViewRow, "all"> & Partial<Pick<BotViewRow, "background" | "raisedAt">>) => [...row.all, ...(row.background ?? [])].reduce((latest, thread) => Math.max(latest, threadActivity(thread)), row.raisedAt ?? 0);

export type FlatItem = { type: "thread"; key: string; thread: PluginSidebarThread; bot: BotMetadata | null; status: ThreadStatus; completed: boolean; activity: number };
export type GroupItem =
  | { type: "bot"; key: string; row: BotViewRow; activity: number }
  | { type: "chat"; key: string; thread: PluginSidebarThread; activity: number }
  | FlatItem;

export interface ViewGroup {
  /** Stable across renders: `project:<id>`, `machine:<id>`, `status:waiting`, `all`. */
  key: string;
  kind: "project" | "machine" | "status" | "all";
  label: string;
  /** The project or machine id; null for Personal, "No machine" and the status groups. */
  id: string | null;
  /** BB hides this group (`sidebar.hiddenGroups`). */
  hidden: boolean;
  items: GroupItem[];
  /** This group's own bot/chat view (project and machine groups), for chat children and open paths. */
  view: BotView | null;
  activity: number;
  status: ThreadStatus;
  count: number;
}

/** A bot in the Needs you strip, carrying every non-zero count. */
export type NeedsBotItem = { type: "bot"; key: string; row: BotViewRow; activity: number };
export type NeedsItem = FlatItem | NeedsBotItem;

export interface GroupedView {
  groupBy: ViewGroupBy;
  /** Today's whole view: owners, bot rows and chats across every project. Agent grouping renders it directly. */
  agent: BotView;
  /** Bots with a count, then conversations no bot answers for: red, then orange, then green. */
  needsYou: NeedsItem[];
  pinned: FlatItem[];
  groups: ViewGroup[];
  /** Groups BB hides, listed only when `showHidden` is on. */
  hiddenGroups: ViewGroup[];
  /** Completed conversations behind the "N completed" toggle in the flat groupings. */
  completed: FlatItem[];
}

export interface GroupedViewInput {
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
  /** BB's projects in BB's own order. */
  projects: readonly { id: string; name: string; isPersonal?: boolean }[];
  hosts: readonly { id: string; name: string }[];
  projectOwners?: readonly ProjectOwner[];
  personalProjectId?: string | null;
  /** `sidebar.hiddenGroups`: `project:<id>` and `machine:<id>` entries. */
  hiddenGroups?: readonly string[];
  /** Subagents the user chose to show in the sidebar. */
  visibleSubagents?: ReadonlySet<string>;
  raiseCounts?: ReadonlyMap<string, RaiseCount>;
  agentLeads?: ReadonlyMap<string, string>;
  prefs: ViewPrefs;
}

function walk(roots: readonly PluginSidebarThread[], children: ReadonlyMap<string, readonly PluginSidebarThread[]>): PluginSidebarThread[] {
  const out: PluginSidebarThread[] = [];
  const seen = new Set<string>();
  const visit = (thread: PluginSidebarThread) => {
    if (seen.has(thread.id)) return;
    seen.add(thread.id);
    out.push(thread);
    for (const child of children.get(thread.id) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  return out;
}

function flatItem(thread: PluginSidebarThread, bot: BotMetadata | null, completed: boolean): FlatItem {
  return { type: "thread", key: `thread:${thread.id}`, thread, bot, status: threadStatus(thread), completed, activity: threadActivity(thread) };
}

/** Every thread a view shows once: harness predecessors are folded into their chain, completed ones are flagged. */
function flatThreads(view: BotView): FlatItem[] {
  const items: FlatItem[] = [];
  for (const row of view.rows) {
    // A shown subagent lists as a plain thread: it is not the bot.
    const botOf = (thread: PluginSidebarThread) => row.subagentIds.has(thread.id) ? null : row.bot;
    for (const thread of walk(row.roots, row.children)) items.push(flatItem(thread, botOf(thread), false));
    for (const thread of walk(row.completedRoots, row.completedChildren)) items.push(flatItem(thread, botOf(thread), true));
  }
  for (const thread of walk(view.chats, view.chatChildrenByParent)) items.push(flatItem(thread, null, false));
  return items;
}

/** Status grouping's Needs you group keeps its order: questions, then failures. */
const statusWaitingRank = (item: FlatItem) => item.status === "waiting" ? 0 : 1;
/** Red first, then orange, then green: a stuck task or failure, a question, a finished task. */
const needsYouRank = (item: NeedsItem) => item.type === "bot"
  ? (hasRed(item.row.counts) ? 0 : item.row.counts.questions ? 1 : 2)
  : item.status === "error" ? 0 : 1;
const byActivity = (a: { activity: number; key: string }, b: { activity: number; key: string }) => b.activity - a.activity || a.key.localeCompare(b.key);

function pinnedOrder(a: FlatItem, b: FlatItem) {
  const [x, y] = [a.thread, b.thread];
  if (x.pinSortKey && y.pinSortKey) return x.pinSortKey.localeCompare(y.pinSortKey);
  if (x.pinSortKey || y.pinSortKey) return x.pinSortKey ? -1 : 1;
  return (y.pinnedAt ?? 0) - (x.pinnedAt ?? 0) || a.key.localeCompare(b.key);
}

const GROUP_STATUS_LABEL: Record<"waiting" | "working" | "idle", string> = { waiting: "Needs you", working: "Working", idle: "Idle" };

function groupStatus(view: BotView): ThreadStatus {
  return strongestStatus([...view.rows.map((row) => row.status), ...[...view.chats, ...[...view.chatChildrenByParent.values()].flat()].map(threadStatus)]);
}

/**
 * One list of conversations for the chosen grouping. Agent grouping keeps `agent`
 * as the whole view; the others split the same threads by project, machine or
 * status, or list them flat. A bot appears in every project where it has
 * conversations, each time with only that project's conversations.
 */
export function buildGroupedView(viewInput: GroupedViewInput): GroupedView {
  // A hidden bot stays out of every grouping until it has a live conversation again, unless the view shows hidden items.
  const active = new Set(conversationOwners(viewInput.threads.filter((thread) => !thread.isArchived && !thread.isHidden), viewInput.bindings, viewInput.detached).values());
  const input = viewInput.prefs.showHidden ? viewInput : { ...viewInput, bots: viewInput.bots.filter((bot) => !bot.hiddenUntilActivity || active.has(bot.id)) };
  const { prefs } = input;
  const base = { bots: input.bots, bindings: input.bindings, detached: input.detached, completions: input.completions, harnessLinks: input.harnessLinks, segmentsSince: input.segmentsSince, lateJoins: input.lateJoins, activeThreadId: input.activeThreadId, visibleSubagents: input.visibleSubagents, raiseCounts: input.raiseCounts, agentLeads: input.agentLeads };
  const agent = buildBotView({ ...base, threads: input.threads });
  const flat = flatThreads(agent);
  const live = flat.filter((item) => !item.completed);
  // A hidden subagent or an earlier segment stays out of every list, but a question or failure still reaches Needs you.
  const listed = new Set(live.map((item) => item.thread.id));
  const hiddenAsking = agent.rows.flatMap((row) => [
    ...row.all.filter((thread) => !listed.has(thread.id) && !row.completed.has(thread.id)).map((thread) => flatItem(thread, row.bot, false)),
    ...row.background.filter((thread) => !listed.has(thread.id)).map((thread) => flatItem(thread, null, false)),
  ]);
  // A bot with a count stands in the strip for its own threads' questions and failures and its agents' questions.
  // Anything no bot answers for (a chat, an agent's failure) stays a conversation of its own.
  const counted = agent.rows.filter((row) => hasCounts(row.counts));
  const folded = new Set(counted.flatMap((row) => [...row.asking.map((thread) => thread.id), ...row.all.map((thread) => thread.id)]));
  const needsYou: NeedsItem[] = prefs.showNeedsYou && prefs.groupBy !== "status"
    ? [
      ...counted.map((row): NeedsBotItem => ({ type: "bot", key: `bot:${row.bot.id}`, row, activity: rowActivity(row) })),
      ...[...live, ...hiddenAsking].filter((item) => (item.status === "waiting" || item.status === "error") && !folded.has(item.thread.id)),
    ].sort((a, b) => needsYouRank(a) - needsYouRank(b) || byActivity(a, b))
    : [];
  const pinned = prefs.groupBy === "agent" ? [] : live.filter((item) => item.thread.isPinned).sort(pinnedOrder);
  const result: GroupedView = { groupBy: prefs.groupBy, agent, needsYou, pinned, groups: [], hiddenGroups: [], completed: [] };
  if (prefs.groupBy === "agent") return result;
  // Flat lists show a pinned conversation once, in Pinned. Project and machine groups keep it inside its bot's tree.
  const unpinned = live.filter((item) => !item.thread.isPinned);

  if (prefs.groupBy === "none") {
    const items = unpinned.slice().sort(byActivity);
    result.groups = [{ key: "all", kind: "all", label: "All", id: null, hidden: false, items, view: null, activity: items[0]?.activity ?? 0, status: strongestStatus(items.map((item) => item.status)), count: items.length }];
    result.completed = flat.filter((item) => item.completed);
    return result;
  }
  if (prefs.groupBy === "status") {
    const bucket = (status: ThreadStatus): "waiting" | "working" | "idle" => status === "waiting" || status === "error" ? "waiting" : status === "working" ? "working" : "idle";
    result.groups = (["waiting", "working", "idle"] as const).map((name) => {
      // Status has no strip: its Needs you group is where a hidden subagent's question surfaces.
      const pool = name === "waiting" ? [...unpinned, ...hiddenAsking.filter((item) => item.status === "waiting" || item.status === "error")] : unpinned;
      const items = pool.filter((item) => bucket(item.status) === name).sort((a, b) => name === "waiting" ? statusWaitingRank(a) - statusWaitingRank(b) || byActivity(a, b) : byActivity(a, b));
      return { key: `status:${name}`, kind: "status" as const, label: GROUP_STATUS_LABEL[name], id: null, hidden: false, items, view: null, activity: items[0]?.activity ?? 0, status: name === "waiting" ? "waiting" as const : name === "working" ? "working" as const : "idle" as const, count: items.length };
    });
    result.completed = flat.filter((item) => item.completed);
    return result;
  }

  // Project and machine: the same per-group build, so trees, completion and chains behave as in Agent grouping.
  const liveThreads = input.threads.filter((thread) => !thread.isArchived && !thread.isHidden);
  const owners = conversationOwners(liveThreads, input.bindings, input.detached);
  const effective = [...owners].map(([threadId, botId]) => ({ threadId, botId }));
  const anchors = subagentAnchors(liveThreads, owners, input.detached);
  const liveById = new Map(liveThreads.map((thread) => [thread.id, thread]));
  const personalIds = new Set<string>([...input.projects.filter((project) => project.isPersonal).map((project) => project.id), ...(input.personalProjectId ? [input.personalProjectId] : [])]);
  const byProject = prefs.groupBy === "project";
  // A bot's threads all sit with its one conversation (its newest segment), and a subagent
  // with the bot it runs under, never in their own project or machine.
  const primaryByBot = new Map(agent.rows.flatMap((row) => row.primary ? [[row.bot.id, row.primary] as const] : []));
  const keyOf = (thread: PluginSidebarThread): string => {
    const anchor = anchors.get(thread.id);
    const botId = owners.get(thread.id) ?? anchor?.botId;
    const seat = (botId && primaryByBot.get(botId)) || (anchor ? liveById.get(anchor.conversationId) ?? thread : thread);
    return byProject ? (personalIds.has(seat.projectId) ? "personal" : seat.projectId) : seat.host?.id ?? "none";
  };
  const buckets = new Map<string, PluginSidebarThread[]>();
  for (const thread of liveThreads) buckets.set(keyOf(thread), [...(buckets.get(keyOf(thread)) ?? []), thread]);
  // A bot with no conversation at all still needs one seat: its owned project, else a linked one, else Personal; or its machine.
  const homeOf = (bot: BotMetadata): string => {
    if (!byProject) return bot.hostId || "none";
    const known = new Set(input.projects.filter((project) => !personalIds.has(project.id)).map((project) => project.id));
    const owned = (input.projectOwners ?? []).filter((owner) => owner.botId === bot.id).map((owner) => owner.projectId);
    return [...owned, ...bot.linkedProjectIds].find((id) => known.has(id)) ?? "personal";
  };
  const hasThreads = new Set([...owners.values()]);
  const homeless = input.bots.filter((bot) => !hasThreads.has(bot.id));
  for (const bot of homeless) if (!buckets.has(homeOf(bot))) buckets.set(homeOf(bot), []);

  const names = new Map<string, string>();
  const order: string[] = [];
  if (byProject) {
    for (const project of input.projects) if (!personalIds.has(project.id)) { names.set(project.id, project.name); order.push(project.id); }
    names.set("personal", "Personal");
    order.push("personal");
  } else {
    for (const host of input.hosts) { names.set(host.id, host.name); order.push(host.id); }
    names.set("none", "No machine");
    order.push("none");
  }
  for (const key of buckets.keys()) if (!names.has(key)) { names.set(key, byProject ? "Unknown project" : (liveThreads.find((thread) => thread.host?.id === key)?.host?.name ?? "Unknown machine")); order.push(key); }
  const hiddenIds = new Set(input.hiddenGroups ?? []);
  const prefix = byProject ? "project" : "machine";
  const isHidden = (key: string) => key === "personal" ? Boolean(input.personalProjectId && hiddenIds.has(`project:${input.personalProjectId}`)) : hiddenIds.has(`${prefix}:${key}`);

  for (const key of order) {
    const threads = buckets.get(key);
    if (!threads) continue;
    const view = buildBotView({ ...base, bindings: effective, threads });
    const seated = new Set(homeless.filter((bot) => homeOf(bot) === key).map((bot) => bot.id));
    const rows = view.rows.filter((row) => row.all.length > 0 || seated.has(row.bot.id));
    const items: GroupItem[] = [
      ...rows.map((row): GroupItem => ({ type: "bot", key: `bot:${row.bot.id}`, row, activity: rowActivity(row) })),
      ...view.chats.map((thread): GroupItem => ({ type: "chat", key: `chat:${thread.id}`, thread, activity: threadActivity(thread) })),
    ];
    if (!items.length) continue;
    const group: ViewGroup = {
      key: `${byProject ? "project" : "machine"}:${key}`, kind: byProject ? "project" : "machine", label: names.get(key)!,
      id: key === "personal" || key === "none" ? null : key, hidden: isHidden(key), items, view,
      activity: items.reduce((latest, item) => Math.max(latest, item.activity), 0), status: groupStatus({ ...view, rows }),
      count: rows.length + view.chats.length,
    };
    (group.hidden ? result.hiddenGroups : result.groups).push(group);
  }
  return result;
}

/* ---- Ordering: Recent activity or Manual, with the order held while the pointer is over the list ---- */

export type OrderSnapshot = ReadonlyMap<string, readonly string[]>;

/** The previous order wins for the keys it knows; new keys go first, in their live order. */
export function applyOrder<T>(items: readonly T[], keyOf: (item: T) => string, held: readonly string[] | undefined): T[] {
  if (!held) return [...items];
  const index = new Map(held.map((key, position) => [key, position]));
  const known = items.filter((item) => index.has(keyOf(item))).sort((a, b) => index.get(keyOf(a))! - index.get(keyOf(b))!);
  return [...items.filter((item) => !index.has(keyOf(item))), ...known];
}

/**
 * Sorts every list of a grouped view. `held` is the order captured before the
 * pointer entered the list; while it is given only that order applies (status
 * and content stay live). The returned snapshot is the order just produced.
 */
export function orderGroupedView(view: GroupedView, sort: ViewSort, held: OrderSnapshot | null): { view: GroupedView; snapshot: Map<string, string[]> } {
  const snapshot = new Map<string, string[]>();
  const place = <T>(scope: string, items: readonly T[], keyOf: (item: T) => string, live: (a: T, b: T) => number): T[] => {
    const sorted = held?.has(scope) ? applyOrder(items, keyOf, held.get(scope)) : (sort === "recent" ? [...items].sort(live) : [...items]);
    snapshot.set(scope, sorted.map(keyOf));
    return sorted;
  };
  const recent = sort === "recent";
  // Agent grouping: bots rise by their newest activity inside each bot list; chats already come newest first.
  const rows = place("agent:bots", view.agent.rows, (row) => row.bot.id, (a, b) => rowActivity(b) - rowActivity(a));
  const agent: BotView = {
    ...view.agent,
    rows: rows.map((row) => ({ ...row, roots: orderRoots(row, recent, held, snapshot, "agent") })),
    chats: place("agent:chats", view.agent.chats, (thread) => thread.id, (a, b) => threadActivity(b) - threadActivity(a)),
  };
  const sortGroup = (group: ViewGroup): ViewGroup => {
    const items = place(`items:${group.key}`, group.items, (item) => item.key,
      group.kind === "project" || group.kind === "machine"
        ? (a, b) => b.activity - a.activity
        : (a, b) => byActivity(a as FlatItem, b as FlatItem));
    return {
      ...group,
      items: items.map((item) => item.type === "bot" ? { ...item, row: { ...item.row, roots: orderRoots(item.row, recent, held, snapshot, group.key) } } : item),
    };
  };
  const spread = (groups: readonly ViewGroup[], scope: string) => {
    const ordered = groups[0]?.kind === "status" ? [...groups] : place(scope, groups, (group) => group.key, (a, b) => b.activity - a.activity);
    return ordered.map(sortGroup);
  };
  return {
    view: {
      ...view, agent,
      needsYou: place("needs", view.needsYou, (item) => item.key, (a, b) => needsYouRank(a) - needsYouRank(b) || byActivity(a, b)),
      groups: spread(view.groups, "groups"),
      hiddenGroups: spread(view.hiddenGroups, "hidden-groups"),
    },
    snapshot,
  };
}

/** Display order of a bot's conversations. `primary` (the click target) stays on the stored order's first root. */
function orderRoots(row: BotViewRow, recent: boolean, held: OrderSnapshot | null, snapshot: Map<string, string[]>, scope: string): PluginSidebarThread[] {
  const key = `roots:${scope}:${row.bot.id}`;
  const sorted = held?.has(key) ? applyOrder(row.roots, (thread) => thread.id, held.get(key))
    : recent ? [...row.roots].sort((a, b) => threadActivity(b) - threadActivity(a) || a.id.localeCompare(b.id)) : [...row.roots];
  snapshot.set(key, sorted.map((thread) => thread.id));
  return sorted;
}

/** Offsets between two layouts, for the reorder animation. Only rows that moved appear. */
export function flipDeltas(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>, threshold = 1): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, top] of after) {
    const previous = before.get(key);
    if (previous !== undefined && Math.abs(previous - top) > threshold) out.set(key, previous - top);
  }
  return out;
}
