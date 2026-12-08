// Pure view-grouping, ordering, preference parsing, and FLIP delta helpers for the sidebar View menu.
// Nothing here writes, and no stored data changes shape.
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink, ProjectOwner, RaiseCount } from "../contract";
import { isRecord } from "./boundary";
import { buildBotView, hasCounts, hasRed, strongestStatus, threadActivity, threadStatus, type BotView, type BotViewRow, type ThreadStatus } from "./bot-view";
import { conversationOwners, subagentAnchors } from "./conversations";

export { threadActivity };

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
  const value = isRecord(raw) ? raw : {};
  const groupBy = VIEW_GROUP_OPTIONS.find((option) => option.id === value.groupBy)?.id ?? DEFAULT_VIEW_PREFS.groupBy;
  const flag = (key: "showNeedsYou" | "showCompleted" | "showHidden") => {
    const entry = value[key];
    return typeof entry === "boolean" ? entry : DEFAULT_VIEW_PREFS[key];
  };
  return { groupBy, sort: value.sort === "manual" ? "manual" : "recent", showNeedsYou: flag("showNeedsYou"), showCompleted: flag("showCompleted"), showHidden: flag("showHidden") };
}

/** A bot rises when its own conversation or one of its background threads settles, or it marks a task done or stuck. */
const rowActivity = (row: Pick<BotViewRow, "all"> & Partial<Pick<BotViewRow, "background" | "raisedAt">>) =>
  [...row.all, ...(row.background ?? [])].reduce((latest, thread) => Math.max(latest, threadActivity(thread)), row.raisedAt ?? 0);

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
        : byActivity);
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
