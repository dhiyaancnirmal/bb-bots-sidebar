import type { BotMetadata, HarnessSelection } from "../contract";
import type { BoardTask, BoardTaskPriority, BoardTaskStatus } from "./swarm-board-schema";

export type TaskProject = { id: string; name: string };
export type TaskBot = Pick<BotMetadata, "id" | "name" | "role" | "hostId" | "linkedProjectIds" | "launchPreset" | "fallback">;

export const TASK_STATUS_ORDER = ["triage", "in_progress", "blocked", "done"] as const satisfies readonly BoardTaskStatus[];
export const TASK_STATUS_LABELS: Record<BoardTaskStatus, string> = {
  triage: "Triage / Needs You",
  in_progress: "In Progress",
  blocked: "Blocked",
  done: "Done",
};
export const TASK_PRIORITY_ORDER = ["p0", "p1", "p2", "p3"] as const satisfies readonly BoardTaskPriority[];
export const TASK_PRIORITY_LABELS: Record<BoardTaskPriority, string> = {
  p0: "P0",
  p1: "P1",
  p2: "P2",
  p3: "P3",
};

export type QuickAddPill =
  | { kind: "priority"; label: string; value: BoardTaskPriority }
  | { kind: "tag"; label: string; value: string }
  | { kind: "bot"; label: string; value: string }
  | { kind: "project"; label: string; value: string };

export type QuickAddParse = {
  title: string;
  priority: BoardTaskPriority | null;
  tags: string[];
  botId: string | null;
  projectId: string | null;
  pills: QuickAddPill[];
};

const lookupKey = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, "");
const tokenKey = (value: string) => lookupKey(value.replace(/[,.;:!?]+$/u, ""));

function matchesName(token: string, id: string, name: string) {
  const wanted = tokenKey(token);
  if (!wanted) return false;
  if (wanted === lookupKey(id) || wanted === lookupKey(name)) return true;
  const first = name.trim().split(/\s+/u)[0] ?? "";
  return Boolean(first && wanted === lookupKey(first));
}

function uniqueTags(tags: string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    const clean = tag.trim().replace(/^#+/u, "").toLowerCase();
    if (!clean || clean.length > 40 || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
    if (result.length === 20) break;
  }
  return result;
}

/** Parse Quick Add's inline tokens without hiding them from the text being typed. */
export function parseQuickAddInput(input: string, bots: readonly TaskBot[], projects: readonly TaskProject[]): QuickAddParse {
  const titleParts: string[] = [];
  const tags: string[] = [];
  const pills: QuickAddPill[] = [];
  let priority: BoardTaskPriority | null = null;
  let botId: string | null = null;
  let projectId: string | null = null;

  for (const rawToken of input.split(/\s+/u)) {
    if (!rawToken) continue;
    const priorityMatch = rawToken.match(/^!p([0-3])$/iu);
    if (priorityMatch) {
      priority = `p${priorityMatch[1]}` as BoardTaskPriority;
      pills.push({ kind: "priority", label: `P${priorityMatch[1]}`, value: priority });
      continue;
    }
    const projectMatch = rawToken.match(/^in:(\S+)$/iu);
    if (projectMatch) {
      const token = projectMatch[1]!;
      const project = projects.find((entry) => matchesName(token, entry.id, entry.name));
      if (project) {
        projectId = project.id;
        pills.push({ kind: "project", label: project.name, value: project.id });
        continue;
      }
    }
    const botMatch = rawToken.match(/^@(\S+)$/u);
    if (botMatch) {
      const token = botMatch[1]!;
      const bot = bots.find((entry) => matchesName(token, entry.id, entry.name));
      if (bot) {
        botId = bot.id;
        pills.push({ kind: "bot", label: bot.name, value: bot.id });
        continue;
      }
    }
    const tagMatch = rawToken.match(/^#([\p{L}\p{N}_-]+)$/u);
    if (tagMatch) {
      tags.push(tagMatch[1]!);
      continue;
    }
    titleParts.push(rawToken);
  }

  for (const tag of uniqueTags(tags)) pills.push({ kind: "tag", label: `#${tag}`, value: tag });
  return {
    title: titleParts.join(" ").replace(/\s+/gu, " ").trim(),
    priority,
    tags: uniqueTags(tags),
    botId,
    projectId,
    pills,
  };
}

export type TaskFilters = {
  project: "all" | "none" | string;
  bot: "all" | "none" | string;
  priority: "all" | BoardTaskPriority;
};

export const emptyTaskFilters: TaskFilters = { project: "all", bot: "all", priority: "all" };

export function taskMatchesFilters(task: BoardTask, filters: TaskFilters) {
  if (filters.priority !== "all" && task.priority !== filters.priority) return false;
  if (filters.project === "none" && task.projectId !== null) return false;
  if (filters.project !== "all" && filters.project !== "none" && task.projectId !== filters.project) return false;
  if (filters.bot === "none" && task.botId !== null) return false;
  if (filters.bot !== "all" && filters.bot !== "none" && task.botId !== filters.bot) return false;
  return true;
}

const priorityRank = new Map(TASK_PRIORITY_ORDER.map((priority, index) => [priority, index]));

export function compareTasks(a: BoardTask, b: BoardTask) {
  const priority = (priorityRank.get(a.priority) ?? 99) - (priorityRank.get(b.priority) ?? 99);
  if (priority !== 0) return priority;
  return b.updatedAt - a.updatedAt || a.title.localeCompare(b.title);
}

export function groupTasks(tasks: readonly BoardTask[]) {
  return TASK_STATUS_ORDER.map((status) => ({
    status,
    label: TASK_STATUS_LABELS[status],
    tasks: tasks.filter((task) => task.status === status).sort(compareTasks),
  }));
}

export function isEditableKeyboardTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable=true], [role=textbox]"));
}

export function nextTaskIndex(current: number, delta: number, count: number) {
  if (count <= 0) return -1;
  return Math.min(count - 1, Math.max(0, current + delta));
}

export function dispatchPrompt(task: BoardTask) {
  const lines = [
    `Work on swarm board task ${task.id}: ${task.title}`,
    `Priority: ${task.priority.toUpperCase()}`,
  ];
  if (task.tags.length) lines.push(`Tags: ${task.tags.map((tag) => `#${tag}`).join(" ")}`);
  if (task.notes.trim()) lines.push("", "Notes:", task.notes.trim());
  lines.push("", "This thread is linked to the task. Keep the task status and notes current with board_task_update as work progresses.");
  return lines.join("\n");
}

export function directDispatchExecution(bot: TaskBot): HarnessSelection | null {
  const execution = bot.launchPreset?.execution ?? bot.fallback ?? null;
  if (!execution?.providerId || !execution.model || !execution.reasoningLevel) return null;
  return {
    providerId: execution.providerId,
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}),
    permissionMode: execution.permissionMode ?? "accept-edits",
  };
}
