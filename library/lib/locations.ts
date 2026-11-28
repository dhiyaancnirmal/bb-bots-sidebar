import type { LibraryBot, LibraryProject, LibraryThread } from "../contract";
import { isRecentFile, type ViewFile } from "./query";

/** Where the page is looking. Threads are reached through a bot or a project; `via` keeps the breadcrumb honest. */
export type LibraryLocation =
  | { kind: "all" }
  | { kind: "recent" }
  | { kind: "bot"; botId: string }
  | { kind: "project"; projectId: string }
  | { kind: "thread"; threadId: string; via: "bot" | "project" };

export const ALL_FILES: LibraryLocation = { kind: "all" };
export const RECENT_FILES: LibraryLocation = { kind: "recent" };
export const BOTS_SECTION = "section:bots";
export const PROJECTS_SECTION = "section:projects";
export const botKey = (botId: string) => `bot:${botId}`;
export const projectKey = (projectId: string) => `project:${projectId}`;

export function sameLocation(a: LibraryLocation, b: LibraryLocation): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "bot" && b.kind === "bot") return a.botId === b.botId;
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  if (a.kind === "thread" && b.kind === "thread") return a.threadId === b.threadId && a.via === b.via;
  return true;
}

export interface TreeThread { thread: LibraryThread; count: number }
export interface TreeBranch<T> { item: T; count: number; threads: TreeThread[] }
export interface LibraryTree {
  bots: TreeBranch<LibraryBot>[];
  projects: TreeBranch<LibraryProject>[];
}

export interface LibraryCounts { all: number; recent: number; bot: Map<string, number>; project: Map<string, number>; thread: Map<string, number> }

export function buildTree(threads: readonly LibraryThread[], bots: readonly LibraryBot[], projects: readonly LibraryProject[], files: readonly ViewFile[]): LibraryTree {
  const latestOfThread = new Map<string, number>();
  const countOfThread = new Map<string, number>();
  for (const file of files) {
    countOfThread.set(file.threadId, (countOfThread.get(file.threadId) ?? 0) + 1);
    if (file.createdAt > (latestOfThread.get(file.threadId) ?? 0)) latestOfThread.set(file.threadId, file.createdAt);
  }
  const live = threads.filter((thread) => countOfThread.has(thread.id));
  const newestFirst = (a: LibraryThread, b: LibraryThread) => (latestOfThread.get(b.id) ?? 0) - (latestOfThread.get(a.id) ?? 0) || a.title.localeCompare(b.title);
  const branch = <T,>(item: T, own: LibraryThread[]): TreeBranch<T> => {
    const sorted = [...own].sort(newestFirst);
    return { item, count: sorted.reduce((sum, thread) => sum + (countOfThread.get(thread.id) ?? 0), 0), threads: sorted.map((thread) => ({ thread, count: countOfThread.get(thread.id) ?? 0 })) };
  };
  const latestOf = (own: TreeBranch<unknown>) => Math.max(0, ...own.threads.map((entry) => latestOfThread.get(entry.thread.id) ?? 0));
  const byLatest = <T,>(a: TreeBranch<T>, b: TreeBranch<T>) => latestOf(b) - latestOf(a);
  return {
    bots: bots.map((bot) => branch(bot, live.filter((thread) => thread.botId === bot.id))).filter((entry) => entry.threads.length > 0).sort(byLatest),
    projects: projects.map((project) => branch(project, live.filter((thread) => thread.projectId === project.id))).filter((entry) => entry.threads.length > 0).sort(byLatest),
  };
}

export function countFiles(files: readonly ViewFile[], threads: readonly LibraryThread[], now: Date): LibraryCounts {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const counts: LibraryCounts = { all: files.length, recent: 0, bot: new Map(), project: new Map(), thread: new Map() };
  for (const file of files) {
    if (isRecentFile(file.createdAt, now)) counts.recent += 1;
    counts.thread.set(file.threadId, (counts.thread.get(file.threadId) ?? 0) + 1);
    const thread = byId.get(file.threadId);
    if (thread?.botId) counts.bot.set(thread.botId, (counts.bot.get(thread.botId) ?? 0) + 1);
    if (thread?.projectId) counts.project.set(thread.projectId, (counts.project.get(thread.projectId) ?? 0) + 1);
  }
  return counts;
}

/** Files visible at a location. */
export function scopeFiles(location: LibraryLocation, files: readonly ViewFile[], threads: readonly LibraryThread[], now: Date): ViewFile[] {
  if (location.kind === "all") return [...files];
  if (location.kind === "recent") return files.filter((file) => isRecentFile(file.createdAt, now));
  if (location.kind === "thread") return files.filter((file) => file.threadId === location.threadId);
  const ids = new Set(threads.filter((thread) => (location.kind === "bot" ? thread.botId === location.botId : thread.projectId === location.projectId)).map((thread) => thread.id));
  return files.filter((file) => ids.has(file.threadId));
}

/** Threads shown as folder cards at a location. */
export function cardThreads(location: LibraryLocation, tree: LibraryTree, threads: readonly LibraryThread[], files: readonly ViewFile[]): LibraryThread[] {
  if (location.kind === "bot") return tree.bots.find((entry) => entry.item.id === location.botId)?.threads.map((entry) => entry.thread) ?? [];
  if (location.kind === "project") return tree.projects.find((entry) => entry.item.id === location.projectId)?.threads.map((entry) => entry.thread) ?? [];
  if (location.kind !== "all") return [];
  const latest = new Map<string, number>();
  for (const file of files) if (file.createdAt > (latest.get(file.threadId) ?? 0)) latest.set(file.threadId, file.createdAt);
  return threads.filter((thread) => latest.has(thread.id)).sort((a, b) => (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0)).slice(0, 12);
}
