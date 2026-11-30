import { describe, expect, it } from "vitest";
import type { BoardTask } from "../lib/swarm-board-schema";
import { directDispatchExecution, dispatchPrompt, groupTasks, parseQuickAddInput, taskMatchesFilters } from "../lib/yoji-task-utils";
import { bot } from "./fixtures";

const projects = [{ id: "proj-bots", name: "Bots" }, { id: "proj-grail", name: "Grailstreet" }];
const bots = [
  { ...bot, id: "bot-fixer", name: "Fixer", role: "Maintenance" },
  { ...bot, id: "bot-product", name: "Product Lead", role: "Product" },
];

function task(patch: Partial<BoardTask>): BoardTask {
  return {
    id: "board_task_abcdefghijkl", title: "Task", notes: "", status: "triage", priority: "p2", tags: [],
    projectId: null, botId: null, linkedThreadId: null, sourceDecisionId: null, createdAt: 1, updatedAt: 1,
    ...patch,
  };
}

describe("parseQuickAddInput", () => {
  it("parses priority, tags, bot, and project tokens while preserving the natural title", () => {
    const parsed = parseQuickAddInput("Ship Tasks page !p1 #ui #Tasks @Fixer in:Bots", bots, projects);
    expect(parsed).toMatchObject({
      title: "Ship Tasks page",
      priority: "p1",
      tags: ["ui", "tasks"],
      botId: "bot-fixer",
      projectId: "proj-bots",
    });
    expect(parsed.pills.map((pill) => pill.kind)).toEqual(["priority", "bot", "project", "tag", "tag"]);
  });

  it("matches compact multiword bot and project names and leaves unknown tokens in the title", () => {
    const parsed = parseQuickAddInput("review release @productlead in:grailstreet #ui", bots, projects);
    expect(parsed.title).toBe("review release");
    expect(parsed.botId).toBe("bot-product");
    expect(parsed.projectId).toBe("proj-grail");
  });

  it("keeps the latest priority and deduplicates tags", () => {
    const parsed = parseQuickAddInput("Fix crash !p3 !p0 #UI #ui", bots, projects);
    expect(parsed.priority).toBe("p0");
    expect(parsed.tags).toEqual(["ui"]);
  });
});

describe("task grouping and filters", () => {
  const rows = [
    task({ id: "triage-low", status: "triage", priority: "p3", updatedAt: 4 }),
    task({ id: "triage-high", status: "triage", priority: "p0", updatedAt: 2 }),
    task({ id: "doing", status: "in_progress", updatedAt: 3, projectId: "proj-bots", botId: "bot-fixer" }),
    task({ id: "blocked", status: "blocked", updatedAt: 1 }),
    task({ id: "done", status: "done", updatedAt: 5 }),
  ];

  it("groups in product order and sorts priority before recency inside a group", () => {
    const groups = groupTasks(rows);
    expect(groups.map((group) => [group.status, group.tasks.map((row) => row.id)])).toEqual([
      ["triage", ["triage-high", "triage-low"]],
      ["in_progress", ["doing"]],
      ["blocked", ["blocked"]],
      ["done", ["done"]],
    ]);
  });

  it("filters project, bot, priority, and explicit unassigned values", () => {
    expect(rows.filter((row) => taskMatchesFilters(row, { project: "proj-bots", bot: "bot-fixer", priority: "all" })).map((row) => row.id)).toEqual(["doing"]);
    expect(rows.filter((row) => taskMatchesFilters(row, { project: "none", bot: "none", priority: "p0" })).map((row) => row.id)).toEqual(["triage-high"]);
  });
});

describe("dispatch preparation", () => {
  it("uses the launch preset execution first and writes a task-linked work prompt", () => {
    const configured = {
      ...bots[0]!,
      launchPreset: { execution: { providerId: "acp-devin", model: "swe-2-1-medium", reasoningLevel: "high", permissionMode: "auto" as const }, workspace: "checkout" as const, initialPrompt: "" },
    };
    expect(directDispatchExecution(configured)).toMatchObject({ providerId: "acp-devin", model: "swe-2-1-medium", permissionMode: "auto" });
    const prompt = dispatchPrompt(task({ id: "board_task_123", title: "Ship it", priority: "p1", tags: ["ui"], notes: "Notes here" }));
    expect(prompt).toContain("board task board_task_123: Ship it");
    expect(prompt).toContain("Tags: #ui");
    expect(prompt).toContain("board_task_update");
  });

  it("falls back to the saved fallback harness and otherwise requires the composer", () => {
    const fallbackBot = { ...bots[0]!, launchPreset: null, fallback: { providerId: "claude-code", model: "haiku", reasoningLevel: "high" } };
    expect(directDispatchExecution(fallbackBot)).toMatchObject({ providerId: "claude-code", permissionMode: "accept-edits" });
    expect(directDispatchExecution({ ...bots[0]!, launchPreset: null, fallback: null })).toBeNull();
  });
});
