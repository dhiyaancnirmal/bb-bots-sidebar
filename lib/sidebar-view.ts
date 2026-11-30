import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink, ProjectOwner } from "../contract";
import { strongestStatus, threadStatus, type ThreadStatus } from "./bot-view";
import { isWorking, splitCompletedConversations } from "./conversations";

export type SidebarFilter = "all" | "needs-you" | "running";
export type SidebarGrouping = "bots-chats" | "project" | "machine";
export type SidebarSort = "manual" | "recent" | "active-first";
export type SidebarRowStatus = ThreadStatus;

export interface SidebarViewPreferences {
  filter: SidebarFilter;
  group: SidebarGrouping;
  sort: SidebarSort;
}

export const SIDEBAR_VIEW_PREFERENCES_KEY = "bots:sidebar-view";
export const DEFAULT_SIDEBAR_VIEW_PREFERENCES: SidebarViewPreferences = Object.freeze({
  filter: "all",
  group: "bots-chats",
  sort: "manual",
});

const FILTERS = new Set<SidebarFilter>(["all", "needs-you", "running"]);
const GROUPINGS = new Set<SidebarGrouping>(["bots-chats", "project", "machine"]);
const SORTS = new Set<SidebarSort>(["manual", "recent", "active-first"]);

function valid<T extends string>(value: unknown, values: ReadonlySet<T>, fallback: T): T {
  return typeof value === "string" && values.has(value as T) ? value as T : fallback;
}

export function parseSidebarViewPreferences(raw: unknown): SidebarViewPreferences {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return { ...DEFAULT_SIDEBAR_VIEW_PREFERENCES }; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_SIDEBAR_VIEW_PREFERENCES };
  const record = value as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) return { ...DEFAULT_SIDEBAR_VIEW_PREFERENCES };
  return {
    filter: valid(record.filter, FILTERS, DEFAULT_SIDEBAR_VIEW_PREFERENCES.filter),
    group: valid(record.group, GROUPINGS, DEFAULT_SIDEBAR_VIEW_PREFERENCES.group),
    sort: valid(record.sort, SORTS, DEFAULT_SIDEBAR_VIEW_PREFERENCES.sort),
  };
}

export function serializeSidebarViewPreferences(preferences: Partial<SidebarViewPreferences> = {}): string {
  const normalized = parseSidebarViewPreferences({ ...DEFAULT_SIDEBAR_VIEW_PREFERENCES, ...preferences });
  return JSON.stringify({ version: 1, ...normalized });
}

export interface SidebarPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readSidebarViewPreferences(storage: SidebarPreferenceStorage | null | undefined): SidebarViewPreferences {
  if (!storage) return { ...DEFAULT_SIDEBAR_VIEW_PREFERENCES };
  try { return parseSidebarViewPreferences(storage.getItem(SIDEBAR_VIEW_PREFERENCES_KEY)); }
  catch { return { ...DEFAULT_SIDEBAR_VIEW_PREFERENCES }; }
}

export function writeSidebarViewPreferences(storage: SidebarPreferenceStorage | null | undefined, preferences: Partial<SidebarViewPreferences>): SidebarViewPreferences {
  const merged = { ...readSidebarViewPreferences(storage), ...preferences };
  const serialized = serializeSidebarViewPreferences(merged);
  if (storage) try { storage.setItem(SIDEBAR_VIEW_PREFERENCES_KEY, serialized); } catch { }
  return parseSidebarViewPreferences(serialized);
}

export interface SidebarProjectInput {
  id: string;
  name: string;
  isPersonal?: boolean;
}

export interface SidebarHostInput {
  id: string;
  name: string;
  connected?: boolean;
}

export interface SidebarViewInput {
  bots: readonly BotMetadata[];
  threads: readonly PluginSidebarThread[];
  bindings: readonly { threadId: string; botId: string }[];
  detached?: ReadonlySet<string> | readonly string[];
  completions?: ReadonlyMap<string, number> | readonly { threadId: string; completedAt: number }[];
  harnessLinks?: readonly HarnessLink[];
  activeThreadId?: string | null;
  projects?: readonly SidebarProjectInput[];
  hosts?: readonly SidebarHostInput[];
  projectOwners?: readonly ProjectOwner[];
  personalProjectId?: string | null;
  pendingDecisionCount?: number;
  filter?: SidebarFilter;
  group?: SidebarGrouping;
  sort?: SidebarSort;
}

export interface SidebarCrewCounts {
  running: number;
  waiting: number;
  error: number;
  idle: number;
  total: number;
}

export interface SidebarConversationNode {
  id: string;
  threadIds: string[];
  title: string;
  href: string;
  projectId: string;
  projectName: string | null;
  hostId: string | null;
  hostName: string | null;
  providerId: string;
  parentRelation: "parent" | "fork" | null;
  status: SidebarRowStatus;
  subtreeStatus: SidebarRowStatus;
  indicator: PluginSidebarThread["indicator"];
  indicatorLabel: string | null;
  queuedWork: PluginSidebarThread["queuedWork"];
  isUnread: boolean;
  isPinned: boolean;
  isWorking: boolean;
  hasPendingInteraction: boolean;
  completed: boolean;
  active: boolean;
  activeAncestor: boolean;
  matchesFilter: boolean;
  createdAt: number;
  updatedAt: number;
  latestAttentionAt: number;
  activityAt: number;
  subtreeActivityAt: number;
  descendantCounts: SidebarCrewCounts;
  crewSummary: string | null;
  children: SidebarConversationNode[];
}

export interface SidebarProjectBadge {
  primaryOwnedProjectId: string | null;
  label: string | null;
  ownedProjectCount: number;
  linkedProjectCount: number;
  linkedProjectIds: string[];
  tooltip: string;
}

export interface SidebarBotItem {
  type: "bot";
  botId: string;
  name: string;
  role: string;
  avatar: BotMetadata["avatar"];
  sectionId: string | null;
  order: number;
  hostId: string;
  hostName: string | null;
  status: SidebarRowStatus;
  unreadCount: number;
  lastActivityAt: number;
  primaryConversationId: string | null;
  conversationCount: number;
  threadCount: number;
  crewCounts: SidebarCrewCounts;
  crewSummary: string | null;
  projectBadge: SidebarProjectBadge;
  groupProjectId: string | null;
  conversations: SidebarConversationNode[];
  matchesFilter: boolean;
}

export interface SidebarChatItem {
  type: "chat";
  conversation: SidebarConversationNode;
  recencyBucket: "recent" | "other";
  matchesFilter: boolean;
}

export type SidebarItem = SidebarBotItem | SidebarChatItem;

export interface SidebarGroupView {
  key: string;
  kind: SidebarGrouping;
  label: string;
  projectId: string | null;
  hostId: string | null;
  items: SidebarItem[];
  itemCount: number;
  botCount: number;
  chatCount: number;
  status: SidebarRowStatus;
  lastActivityAt: number;
}

export interface SidebarFilterCounts {
  all: number;
  needsYou: number;
  running: number;
  pendingDecisions: number;
}

export interface SidebarViewModel {
  filter: SidebarFilter;
  group: SidebarGrouping;
  sort: SidebarSort;
  counts: SidebarFilterCounts;
  groups: SidebarGroupView[];
  activeThreadId: string | null;
  activeBotId: string | null;
  activePath: string[];
}

interface LogicalUnit {
  key: string;
  chainIds: string[];
  representative: PluginSidebarThread;
  ownerBotId: string | null;
}

interface Forest {
  roots: LogicalUnit[];
  children: Map<string, LogicalUnit[]>;
  parentRelation: Map<string, "parent" | "fork">;
}

const ZERO_COUNTS: SidebarCrewCounts = Object.freeze({ running: 0, waiting: 0, error: 0, idle: 0, total: 0 });
const STATUS_RANK: Record<SidebarRowStatus, number> = { idle: 0, unread: 1, working: 2, error: 3, waiting: 4 };
const RECENT_CHAT_LIMIT = 4;

function emptyCounts(): SidebarCrewCounts {
  return { ...ZERO_COUNTS };
}

function addCounts(target: SidebarCrewCounts, source: SidebarCrewCounts) {
  target.running += source.running;
  target.waiting += source.waiting;
  target.error += source.error;
  target.idle += source.idle;
  target.total += source.total;
}

function countCategory(status: SidebarRowStatus): keyof Omit<SidebarCrewCounts, "total"> {
  if (status === "waiting") return "waiting";
  if (status === "error") return "error";
  if (status === "working") return "running";
  return "idle";
}

export function sidebarCrewSummary(counts: SidebarCrewCounts): string | null {
  if (!counts.total) return null;
  const parts: string[] = [];
  if (counts.running) parts.push(`${counts.running} running`);
  if (counts.waiting) parts.push(`${counts.waiting} needs you`);
  if (counts.error) parts.push(`${counts.error} ${counts.error === 1 ? "error" : "errors"}`);
  if (!parts.length && counts.idle) parts.push(`${counts.idle} idle`);
  return parts.join(" · ");
}

function asIdSet(input: SidebarViewInput["detached"]): ReadonlySet<string> {
  if (!input) return new Set();
  return input instanceof Set ? input : new Set(input);
}

function asCompletionMap(input: SidebarViewInput["completions"]): ReadonlyMap<string, number> {
  if (!input) return new Map();
  if (typeof (input as ReadonlyMap<string, number>).get === "function") return input as ReadonlyMap<string, number>;
  return new Map((input as readonly { threadId: string; completedAt: number }[]).map(({ threadId, completedAt }) => [threadId, completedAt]));
}

function inferConversationOwners(
  threads: readonly PluginSidebarThread[],
  bindings: readonly { threadId: string; botId: string }[],
  detached: ReadonlySet<string>,
  renderableBotIds: ReadonlySet<string>,
): Map<string, string> {
  const direct = new Map(bindings.map(({ threadId, botId }) => [threadId, botId]));
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const memo = new Map<string, string | null>();
  const resolve = (id: string, trail: Set<string>): string | null => {
    const explicit = direct.get(id);
    if (explicit) return explicit;
    if (detached.has(id)) return null;
    if (memo.has(id)) return memo.get(id)!;
    if (trail.has(id)) return null;
    const thread = byId.get(id);
    if (!thread) return null;
    trail.add(id);
    let owner: string | null = null;
    for (const ancestor of [thread.parentThreadId, thread.sourceThreadId]) {
      if (!ancestor) continue;
      owner = resolve(ancestor, trail);
      if (owner) break;
    }
    trail.delete(id);
    memo.set(id, owner);
    return owner;
  };
  const owners = new Map<string, string>();
  for (const thread of threads) {
    const owner = resolve(thread.id, new Set());
    if (owner && renderableBotIds.has(owner)) owners.set(thread.id, owner);
  }
  return owners;
}

function hiddenCompletedThreadIds(
  live: readonly PluginSidebarThread[],
  owners: ReadonlyMap<string, string>,
  bots: readonly BotMetadata[],
  completions: ReadonlyMap<string, number>,
  activeThreadId: string | null,
): Set<string> {
  const byBot = new Map<string, PluginSidebarThread[]>();
  for (const thread of live) {
    const botId = owners.get(thread.id);
    if (!botId) continue;
    const rows = byBot.get(botId) ?? [];
    rows.push(thread);
    byBot.set(botId, rows);
  }
  const hidden = new Set<string>();
  for (const bot of bots) {
    const rows = byBot.get(bot.id) ?? [];
    if (!rows.length) continue;
    for (const id of splitCompletedConversations(rows, completions, activeThreadId).hidden) hidden.add(id);
  }
  return hidden;
}

function harnessChains(
  threads: readonly PluginSidebarThread[],
  owners: ReadonlyMap<string, string>,
  links: readonly HarnessLink[] | undefined,
): Map<string, string[]> {
  const ownedIds = new Set(threads.filter((thread) => owners.has(thread.id)).map((thread) => thread.id));
  const next = new Map<string, string>();
  const previous = new Map<string, string>();
  for (const link of links ?? []) {
    if (!ownedIds.has(link.sourceThreadId) || !ownedIds.has(link.threadId)) continue;
    if (owners.get(link.sourceThreadId) !== owners.get(link.threadId)) continue;
    next.set(link.sourceThreadId, link.threadId);
    previous.set(link.threadId, link.sourceThreadId);
  }
  const unseen = new Set(ownedIds);
  const chains = new Map<string, string[]>();
  for (const thread of threads) {
    if (!unseen.has(thread.id)) continue;
    let start = thread.id;
    const backward = new Set([start]);
    while (previous.has(start) && unseen.has(previous.get(start)!)) {
      const before = previous.get(start)!;
      if (backward.has(before)) break;
      start = before;
      backward.add(before);
    }
    const chain: string[] = [];
    const forward = new Set<string>();
    let current: string | undefined = start;
    while (current && !forward.has(current) && unseen.has(current)) {
      forward.add(current);
      chain.push(current);
      unseen.delete(current);
      current = next.get(current);
    }
    if (!chain.length) continue;
    for (const id of chain) chains.set(id, chain);
  }
  return chains;
}

function logicalUnits(
  threads: readonly PluginSidebarThread[],
  owners: ReadonlyMap<string, string>,
  links: readonly HarnessLink[] | undefined,
  hidden: ReadonlySet<string>,
): LogicalUnit[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const chains = harnessChains(threads, owners, links);
  const processed = new Set<string>();
  const units: LogicalUnit[] = [];
  for (const thread of threads) {
    if (processed.has(thread.id)) continue;
    const chain = chains.get(thread.id) ?? [thread.id];
    for (const id of chain) processed.add(id);
    const visible = chain.filter((id) => !hidden.has(id));
    if (!visible.length) continue;
    const representativeId = visible[visible.length - 1]!;
    const representative = byId.get(representativeId);
    if (!representative) continue;
    units.push({
      key: representativeId,
      chainIds: [...chain],
      representative,
      ownerBotId: owners.get(representativeId) ?? null,
    });
  }
  return units;
}

function buildForest(units: readonly LogicalUnit[], threads: readonly PluginSidebarThread[]): Forest {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const byKey = new Map(units.map((unit) => [unit.key, unit]));
  const unitByThread = new Map<string, LogicalUnit>();
  for (const unit of units) for (const id of unit.chainIds) unitByThread.set(id, unit);
  const parent = new Map<string, string>();
  const parentRelation = new Map<string, "parent" | "fork">();
  for (const unit of units) {
    let found: { key: string; relation: "parent" | "fork" } | null = null;
    for (const id of unit.chainIds) {
      const thread = byId.get(id);
      if (!thread) continue;
      for (const [relation, ancestor] of [["parent", thread.parentThreadId], ["fork", thread.sourceThreadId]] as const) {
        if (!ancestor) continue;
        const parentUnit = unitByThread.get(ancestor);
        if (!parentUnit || parentUnit.key === unit.key || parentUnit.ownerBotId !== unit.ownerBotId) continue;
        found = { key: parentUnit.key, relation };
        break;
      }
      if (found) break;
    }
    if (found && byKey.has(found.key)) {
      parent.set(unit.key, found.key);
      parentRelation.set(unit.key, found.relation);
    }
  }
  for (const child of [...parent.keys()]) {
    const seen = new Set([child]);
    let cursor = parent.get(child);
    while (cursor) {
      if (seen.has(cursor)) {
        parent.delete(child);
        parentRelation.delete(child);
        break;
      }
      seen.add(cursor);
      cursor = parent.get(cursor);
    }
  }
  const children = new Map<string, LogicalUnit[]>();
  const roots: LogicalUnit[] = [];
  for (const unit of units) {
    const parentKey = parent.get(unit.key);
    if (!parentKey) { roots.push(unit); continue; }
    const list = children.get(parentKey) ?? [];
    list.push(unit);
    children.set(parentKey, list);
  }
  return { roots, children, parentRelation };
}

function nodeAggregates(node: Omit<SidebarConversationNode, "children" | "subtreeStatus" | "activeAncestor" | "subtreeActivityAt" | "descendantCounts" | "crewSummary">, children: SidebarConversationNode[]): SidebarConversationNode {
  const descendantCounts = emptyCounts();
  for (const child of children) {
    descendantCounts[countCategory(child.status)] += 1;
    descendantCounts.total += 1;
    addCounts(descendantCounts, child.descendantCounts);
  }
  return {
    ...node,
    children,
    descendantCounts,
    crewSummary: sidebarCrewSummary(descendantCounts),
    subtreeStatus: strongestStatus([node.status, ...children.map((child) => child.subtreeStatus)]),
    activeAncestor: children.some((child) => child.active || child.activeAncestor),
    subtreeActivityAt: Math.max(node.activityAt, ...children.map((child) => child.subtreeActivityAt), 0),
  };
}

function projectName(id: string, projects: ReadonlyMap<string, SidebarProjectInput>, personalProjectId: string | null): string | null {
  return projects.get(id)?.name ?? (id === personalProjectId ? "Personal" : null);
}

function makeNodeBuilder(input: {
  forest: Forest;
  projects: ReadonlyMap<string, SidebarProjectInput>;
  hosts: ReadonlyMap<string, string>;
  personalProjectId: string | null;
  activeThreadId: string | null;
  completions: ReadonlyMap<string, number>;
}) {
  const cache = new Map<string, SidebarConversationNode>();
  const build = (unit: LogicalUnit): SidebarConversationNode => {
    const cached = cache.get(unit.key);
    if (cached) return cached;
    const thread = unit.representative;
    const children = (input.forest.children.get(unit.key) ?? []).map(build);
    const activityAt = Math.max(thread.updatedAt, thread.latestAttentionAt);
    const hostId = thread.host?.id ?? null;
    const node = nodeAggregates({
      id: thread.id,
      threadIds: [...unit.chainIds],
      title: thread.displayTitle,
      href: thread.href,
      projectId: thread.projectId,
      projectName: projectName(thread.projectId, input.projects, input.personalProjectId),
      hostId,
      hostName: (hostId ? input.hosts.get(hostId) : null) ?? thread.host?.name ?? null,
      providerId: thread.providerId,
      parentRelation: input.forest.parentRelation.get(unit.key) ?? null,
      status: threadStatus(thread),
      indicator: thread.indicator,
      indicatorLabel: thread.indicatorLabel,
      queuedWork: thread.queuedWork,
      isUnread: thread.isUnread,
      isPinned: thread.isPinned,
      isWorking: isWorking(thread),
      hasPendingInteraction: thread.hasPendingInteraction,
      completed: input.completions.has(thread.id),
      active: input.activeThreadId !== null && unit.chainIds.includes(input.activeThreadId),
      matchesFilter: true,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      latestAttentionAt: thread.latestAttentionAt,
      activityAt,
    }, children);
    cache.set(unit.key, node);
    return node;
  };
  return build;
}

function compareNodes(sort: SidebarSort, order: readonly string[], manualFallback: "created" | "activity") {
  const ranks = new Map(order.map((id, index) => [id, index]));
  const manualRank = (node: SidebarConversationNode) => node.threadIds.reduce((best, id) => Math.min(best, ranks.get(id) ?? Infinity), Infinity);
  return (a: SidebarConversationNode, b: SidebarConversationNode): number => {
    const manualA = manualRank(a);
    const manualB = manualRank(b);
    if (manualA !== manualB) return manualA - manualB;
    if (sort === "active-first") {
      const status = STATUS_RANK[b.subtreeStatus] - STATUS_RANK[a.subtreeStatus];
      if (status) return status;
    }
    if (sort === "recent" || sort === "active-first" || manualFallback === "activity") {
      const activity = b.subtreeActivityAt - a.subtreeActivityAt;
      if (activity) return activity;
    }
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  };
}

function sortConversationTree(
  nodes: readonly SidebarConversationNode[],
  sort: SidebarSort,
  order: readonly string[],
  manualFallback: "created" | "activity",
): SidebarConversationNode[] {
  const compare = compareNodes(sort, order, manualFallback);
  return nodes.map((node) => ({ ...node, children: sortConversationTree(node.children, sort, order, manualFallback) })).sort(compare);
}

function flattenNodes(nodes: readonly SidebarConversationNode[]): SidebarConversationNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}

function summarizeConversations(nodes: readonly SidebarConversationNode[]) {
  const flat = flattenNodes(nodes);
  const crewCounts = emptyCounts();
  for (const root of nodes) addCounts(crewCounts, root.descendantCounts);
  return {
    status: strongestStatus(nodes.map((node) => node.subtreeStatus)),
    unreadCount: flat.filter((node) => node.isUnread).length,
    lastActivityAt: nodes.reduce((latest, node) => Math.max(latest, node.subtreeActivityAt), 0),
    primaryConversationId: nodes[0]?.id ?? null,
    conversationCount: nodes.length,
    threadCount: flat.length,
    crewCounts,
    crewSummary: sidebarCrewSummary(crewCounts),
  };
}

function ownedProjects(bot: Pick<BotMetadata, "id" | "linkedProjectIds">, projects: readonly SidebarProjectInput[], owners: readonly ProjectOwner[], personalProjectId: string | null = null) {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const ownedIds = new Set(owners.filter((owner) => {
    const project = projectById.get(owner.projectId);
    return owner.botId === bot.id && owner.projectId !== personalProjectId && project !== undefined && !project.isPersonal;
  }).map((owner) => owner.projectId));
  const linkedOwned = bot.linkedProjectIds.filter((id) => ownedIds.has(id));
  const restOwned = projects.map((project) => project.id).filter((id) => ownedIds.has(id) && !linkedOwned.includes(id));
  return [...linkedOwned, ...restOwned].map((id) => ({ id, name: projectById.get(id)!.name }));
}

export function sidebarProjectBadge(
  bot: Pick<BotMetadata, "id" | "linkedProjectIds">,
  projects: readonly SidebarProjectInput[],
  owners: readonly ProjectOwner[],
  personalProjectId: string | null = null,
): SidebarProjectBadge {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const owned = ownedProjects(bot, projects, owners, personalProjectId);
  const ownedIds = new Set(owned.map((project) => project.id));
  const linkedNames = bot.linkedProjectIds.map((id) => projectById.get(id)?.name ?? "Unavailable project");
  const memberNames = bot.linkedProjectIds.filter((id) => !ownedIds.has(id)).map((id) => projectById.get(id)?.name ?? "Unavailable project");
  const lines = [
    owned.length ? `Owner: ${owned.map((project) => project.name).join(", ")}` : null,
    memberNames.length ? `Member: ${memberNames.join(", ")}` : null,
  ].filter((line): line is string => Boolean(line));
  return {
    primaryOwnedProjectId: owned[0]?.id ?? null,
    label: owned[0]?.name ?? null,
    ownedProjectCount: owned.length,
    linkedProjectCount: linkedNames.length,
    linkedProjectIds: [...bot.linkedProjectIds],
    tooltip: lines.join("\n") || "No linked projects",
  };
}

function pruneNode(node: SidebarConversationNode, predicate: (node: SidebarConversationNode) => boolean): SidebarConversationNode | null {
  const children = node.children.map((child) => pruneNode(child, predicate)).filter((child): child is SidebarConversationNode => Boolean(child));
  const matches = predicate(node);
  if (!matches && !children.length) return null;
  const pruned = nodeAggregates(node, children);
  return { ...pruned, matchesFilter: matches };
}

function pruneNodes(nodes: readonly SidebarConversationNode[], predicate: (node: SidebarConversationNode) => boolean): SidebarConversationNode[] {
  return nodes.map((node) => pruneNode(node, predicate)).filter((node): node is SidebarConversationNode => Boolean(node));
}

function subtreeMatches(node: SidebarConversationNode): boolean {
  return node.matchesFilter || node.children.some(subtreeMatches);
}

function needsYou(node: SidebarConversationNode): boolean {
  return node.status === "waiting" || node.status === "error";
}

function running(node: SidebarConversationNode): boolean {
  return node.isWorking;
}

function predicateFor(filter: SidebarFilter): (node: SidebarConversationNode) => boolean {
  if (filter === "needs-you") return needsYou;
  if (filter === "running") return running;
  return () => true;
}

function chatKeepVisible(node: SidebarConversationNode): boolean {
  return node.active || node.isUnread || node.isPinned || node.status === "waiting" || node.status === "working" || node.children.some(chatKeepVisible);
}

function classifyChatRecency(roots: readonly SidebarConversationNode[]) {
  const ordered = [...roots].sort((a, b) => b.subtreeActivityAt - a.subtreeActivityAt || a.id.localeCompare(b.id));
  const buckets = new Map<string, "recent" | "other">();
  const order = new Map<string, number>();
  ordered.forEach((node, index) => {
    order.set(node.id, index);
    buckets.set(node.id, index < RECENT_CHAT_LIMIT || chatKeepVisible(node) ? "recent" : "other");
  });
  return { buckets, order };
}

function itemStatus(item: SidebarItem): SidebarRowStatus {
  return item.type === "bot" ? item.status : item.conversation.subtreeStatus;
}

function itemActivity(item: SidebarItem): number {
  return item.type === "bot" ? item.lastActivityAt : item.conversation.subtreeActivityAt;
}

function compareItems(sort: SidebarSort, botIndexes: ReadonlyMap<string, number>, chatIndexes: ReadonlyMap<string, number>) {
  const manual = (a: SidebarItem, b: SidebarItem): number => {
    if (a.type !== b.type) return a.type === "bot" ? -1 : 1;
    if (a.type === "bot" && b.type === "bot") return (botIndexes.get(a.botId) ?? Infinity) - (botIndexes.get(b.botId) ?? Infinity) || a.botId.localeCompare(b.botId);
    if (a.type === "chat" && b.type === "chat") return (chatIndexes.get(a.conversation.id) ?? Infinity) - (chatIndexes.get(b.conversation.id) ?? Infinity) || a.conversation.id.localeCompare(b.conversation.id);
    return 0;
  };
  return (a: SidebarItem, b: SidebarItem): number => {
    if (sort === "active-first") {
      const status = STATUS_RANK[itemStatus(b)] - STATUS_RANK[itemStatus(a)];
      if (status) return status;
    }
    if (sort !== "manual") {
      const activity = itemActivity(b) - itemActivity(a);
      if (activity) return activity;
    }
    return manual(a, b);
  };
}

function groupKeyFor(item: SidebarItem, grouping: SidebarGrouping, personalProjectId: string | null): { key: string; id: string | null; label: string } {
  if (item.type === "chat") {
    if (grouping === "project") {
      const id = item.conversation.projectId;
      return { key: `project:${id}`, id, label: item.conversation.projectName ?? (id === personalProjectId ? "Personal" : id) };
    }
    if (grouping === "machine") {
      const id = item.conversation.hostId;
      return { key: `machine:${id ?? "none"}`, id, label: item.conversation.hostName ?? id ?? "No machine" };
    }
    return { key: "bots-chats", id: null, label: "Bots & Chats" };
  }
  if (grouping === "project") {
    const id = item.groupProjectId;
    const name = id ? item.conversations.find((node) => node.projectId === id)?.projectName ?? null : null;
    return { key: `project:${id ?? "none"}`, id, label: name ?? (id !== null && id === personalProjectId ? "Personal" : id ?? "No project") };
  }
  if (grouping === "machine") {
    const id = item.hostId || item.conversations[0]?.hostId || null;
    const configured = id === item.hostId ? item.hostName ?? id : item.conversations[0]?.hostName ?? id;
    return { key: `machine:${id ?? "none"}`, id, label: configured ?? "No machine" };
  }
  return { key: "bots-chats", id: null, label: "Bots & Chats" };
}

function makeGroups(
  items: readonly SidebarItem[],
  grouping: SidebarGrouping,
  projects: readonly SidebarProjectInput[],
  hosts: readonly SidebarHostInput[],
  personalProjectId: string | null,
): SidebarGroupView[] {
  if (grouping === "bots-chats") {
    return [{
      key: "bots-chats", kind: grouping, label: "Bots & Chats", projectId: null, hostId: null,
      items: [...items], itemCount: items.length, botCount: items.filter((item) => item.type === "bot").length,
      chatCount: items.filter((item) => item.type === "chat").length,
      status: strongestStatus(items.map(itemStatus)), lastActivityAt: items.reduce((latest, item) => Math.max(latest, itemActivity(item)), 0),
    }];
  }
  const groups = new Map<string, SidebarGroupView & { orderId: string | null }>();
  const projectLabels = new Map(projects.map((project) => [project.id, project.name]));
  const hostLabels = new Map(hosts.map((host) => [host.id, host.name]));
  for (const item of items) {
    const target = groupKeyFor(item, grouping, personalProjectId);
    const label = grouping === "project" && target.id
      ? projectLabels.get(target.id) ?? target.label
      : grouping === "machine" && target.id
        ? hostLabels.get(target.id) ?? target.label
        : target.label;
    let group = groups.get(target.key);
    if (!group) {
      group = {
        key: target.key, kind: grouping, label, projectId: grouping === "project" ? target.id : null,
        hostId: grouping === "machine" ? target.id : null, items: [], itemCount: 0, botCount: 0, chatCount: 0,
        status: "idle", lastActivityAt: 0, orderId: target.id,
      };
      groups.set(target.key, group);
    }
    group.items.push(item);
    group.itemCount += 1;
    if (item.type === "bot") group.botCount += 1; else group.chatCount += 1;
    group.status = strongestStatus([group.status, itemStatus(item)]);
    group.lastActivityAt = Math.max(group.lastActivityAt, itemActivity(item));
  }
  const order = new Map<string, number>();
  const source = grouping === "project" ? projects.map((project) => project.id) : hosts.map((host) => host.id);
  source.forEach((id, index) => order.set(id, index));
  return [...groups.values()].map(({ orderId: _orderId, ...group }) => group).sort((a, b) => {
    const idA = a.projectId ?? a.hostId;
    const idB = b.projectId ?? b.hostId;
    const rankA = idA ? order.get(idA) ?? Infinity : Infinity;
    const rankB = idB ? order.get(idB) ?? Infinity : Infinity;
    if (rankA !== rankB) return rankA - rankB;
    return a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
  });
}

function activePathIn(nodes: readonly SidebarConversationNode[]): string[] | null {
  for (const node of nodes) {
    if (node.active) return [node.id];
    const child = activePathIn(node.children);
    if (child) return [node.id, ...child];
  }
  return null;
}

function normalizedCount(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value ?? 0)) : 0;
}

export function buildSidebarView(input: SidebarViewInput): SidebarViewModel {
  const preferences = parseSidebarViewPreferences({
    filter: input.filter ?? DEFAULT_SIDEBAR_VIEW_PREFERENCES.filter,
    group: input.group ?? DEFAULT_SIDEBAR_VIEW_PREFERENCES.group,
    sort: input.sort ?? DEFAULT_SIDEBAR_VIEW_PREFERENCES.sort,
  });
  const activeThreadId = input.activeThreadId ?? null;
  const detached = asIdSet(input.detached);
  const completions = asCompletionMap(input.completions);
  const live = input.threads.filter((thread) => !thread.isArchived && !thread.isHidden);
  const botIds = new Set(input.bots.map((bot) => bot.id));
  const owners = inferConversationOwners(live, input.bindings, detached, botIds);
  const hidden = hiddenCompletedThreadIds(live, owners, input.bots, completions, activeThreadId);
  const units = logicalUnits(live, owners, input.harnessLinks, hidden);
  const forest = buildForest(units, live);
  const projects = new Map((input.projects ?? []).map((project) => [project.id, project]));
  const hosts = new Map((input.hosts ?? []).map((host) => [host.id, host.name]));
  for (const thread of live) if (thread.host && !hosts.has(thread.host.id)) hosts.set(thread.host.id, thread.host.name);
  const buildNode = makeNodeBuilder({
    forest,
    projects,
    hosts,
    personalProjectId: input.personalProjectId ?? null,
    activeThreadId,
    completions,
  });

  const botDrafts = input.bots.map((bot) => {
    const projectBadge = sidebarProjectBadge(bot, input.projects ?? [], input.projectOwners ?? [], input.personalProjectId ?? null);
    const conversations = forest.roots.filter((unit) => unit.ownerBotId === bot.id).map(buildNode);
    const canonicalPrimaryProjectId = sortConversationTree(conversations, "manual", bot.threadOrder ?? [], "created")[0]?.projectId ?? null;
    return {
      bot,
      projectBadge,
      conversations,
      groupProjectId: projectBadge.primaryOwnedProjectId ?? canonicalPrimaryProjectId,
    };
  });
  const chatDrafts = forest.roots.filter((unit) => unit.ownerBotId === null).map(buildNode);
  const recency = classifyChatRecency(chatDrafts);
  const pendingDecisions = normalizedCount(input.pendingDecisionCount);
  const countMatching = (predicate: (node: SidebarConversationNode) => boolean) =>
    botDrafts.reduce((count, draft) => count + flattenNodes(draft.conversations).filter(predicate).length, 0)
    + chatDrafts.reduce((count, node) => count + flattenNodes([node]).filter(predicate).length, 0);
  const counts: SidebarFilterCounts = {
    all: botDrafts.length + chatDrafts.length,
    needsYou: countMatching(needsYou) + pendingDecisions,
    running: countMatching(running),
    pendingDecisions,
  };

  const predicate = predicateFor(preferences.filter);
  const filteredBotDrafts = botDrafts.map((draft) => {
    if (preferences.filter === "all") return { ...draft, matchesFilter: true };
    const conversations = pruneNodes(draft.conversations, predicate);
    return { ...draft, conversations, matchesFilter: conversations.some(subtreeMatches) };
  }).filter((draft) => draft.matchesFilter);
  const filteredChatDrafts = chatDrafts.map((node) => {
    if (preferences.filter === "all") return { node, matchesFilter: true };
    const pruned = pruneNode(node, predicate);
    return pruned ? { node: pruned, matchesFilter: subtreeMatches(pruned) } : null;
  }).filter((draft): draft is { node: SidebarConversationNode; matchesFilter: boolean } => Boolean(draft && draft.matchesFilter));

  const botItems: SidebarBotItem[] = filteredBotDrafts.map((draft) => {
    const conversations = sortConversationTree(draft.conversations ?? [], preferences.sort, draft.bot.threadOrder ?? [], "created");
    const summary = summarizeConversations(conversations);
    return {
      type: "bot",
      botId: draft.bot.id,
      name: draft.bot.name,
      role: draft.bot.role,
      avatar: draft.bot.avatar,
      sectionId: draft.bot.sectionId,
      order: draft.bot.order,
      hostId: draft.bot.hostId,
      hostName: hosts.get(draft.bot.hostId) ?? null,
      ...summary,
      projectBadge: draft.projectBadge,
      groupProjectId: draft.groupProjectId,
      conversations,
      matchesFilter: draft.matchesFilter,
    };
  });
  const chatItems: SidebarChatItem[] = filteredChatDrafts.map((draft) => {
    const conversation = sortConversationTree([draft.node], preferences.sort, [], "activity")[0]!;
    return {
      type: "chat",
      conversation,
      recencyBucket: recency.buckets.get(conversation.id) ?? "recent",
      matchesFilter: draft.matchesFilter,
    };
  });

  const botIndexes = new Map(input.bots.map((bot, index) => [bot.id, index]));
  const items = [...botItems, ...chatItems] as SidebarItem[];
  items.sort(compareItems(preferences.sort, botIndexes, recency.order));
  const groups = makeGroups(items, preferences.group, input.projects ?? [], input.hosts ?? [], input.personalProjectId ?? null);
  const activePath = items.reduce<string[] | null>((found, item) => {
    if (found) return found;
    return activePathIn(item.type === "bot" ? item.conversations : [item.conversation]);
  }, null);

  return {
    filter: preferences.filter,
    group: preferences.group,
    sort: preferences.sort,
    counts,
    groups,
    activeThreadId,
    activeBotId: activeThreadId ? owners.get(activeThreadId) ?? null : null,
    activePath: activePath ?? [],
  };
}
