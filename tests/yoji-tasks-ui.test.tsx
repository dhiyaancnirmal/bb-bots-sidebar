// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "./sidebar-host";
import { TasksPage } from "../components/tasks-page";
import { BOARD_TASKS_CHANGED_EVENT, openQuickAddOverlay, QuickAddOverlay } from "../components/quick-add-overlay";
import type { BoardTask } from "../lib/swarm-board-schema";
import { bot, personalProjectId } from "./fixtures";

afterEach(cleanup);

const fixer = {
  ...bot,
  id: "bot-fixer",
  name: "Fixer",
  role: "Maintenance",
  launchPreset: {
    execution: { providerId: "acp-devin", model: "swe-2-1-medium", reasoningLevel: "high", permissionMode: "auto" as const },
    workspace: "checkout" as const,
    initialPrompt: "",
  },
};
const projects = [{ id: "proj-bots", name: "Bots" }, { id: personalProjectId, name: "Personal" }];

function task(patch: Partial<BoardTask>): BoardTask {
  return {
    id: "board_task_000000000001", title: "Task", notes: "", status: "triage", priority: "p2", tags: [],
    projectId: null, botId: null, linkedThreadId: null, sourceDecisionId: null, createdAt: 1, updatedAt: 1,
    ...patch,
  };
}

const rows = [
  task({ id: "board_task_alpha", title: "Polish quick add", priority: "p0", tags: ["ui"], botId: "bot-fixer", projectId: "proj-bots", updatedAt: 5 }),
  task({ id: "board_task_beta", title: "Write board tests", priority: "p2", status: "in_progress", botId: "bot-fixer", updatedAt: 4 }),
  task({ id: "board_task_gamma", title: "Unassigned research", priority: "p3", status: "blocked", updatedAt: 3 }),
];

function rpcFor(tasks: BoardTask[], extra: Record<string, unknown> = {}) {
  return {
    bots_list: () => ({ bots: [fixer], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects, threadBindings: [], warnings: [], personalProjectId, projectOwners: [] }),
    board_task_list: () => ({ tasks, total: tasks.length, hasMore: false }),
    board_task_update: (raw: unknown) => {
      const input = raw as { taskId: string } & Partial<BoardTask>;
      const current = tasks.find((row) => row.id === input.taskId)!;
      return { task: { ...current, ...input, updatedAt: 10 } };
    },
    conversation_create: () => ({ threadId: "thread-dispatched" }),
    ...extra,
  } as never;
}

function mountTasks(tasks = rows.map((row) => ({ ...row }))) {
  return renderSlot({ component: TasksPage }, { subPath: "" }, { rpc: rpcFor(tasks) });
}

describe("TasksPage", () => {
  it("groups tasks by status with priority, tag, project, and bot chips", async () => {
    const slot = mountTasks();
    expect(await slot.findByText("Triage / Needs You")).toBeTruthy();
    expect(slot.getByText("In Progress")).toBeTruthy();
    expect(slot.getByText("Blocked")).toBeTruthy();
    expect(slot.getByText("Polish quick add")).toBeTruthy();
    expect(slot.getAllByText("P0").length).toBeGreaterThan(0);
    expect(slot.getByText("#ui")).toBeTruthy();
    expect(slot.getAllByText("Fixer").length).toBeGreaterThan(0);
    expect(slot.getAllByText("Bots").length).toBeGreaterThan(0);
  });

  it("filters by priority, project, and bot", async () => {
    const slot = mountTasks();
    await slot.findByText("Polish quick add");
    fireEvent.change(slot.getByLabelText("Priority"), { target: { value: "p0" } });
    expect(slot.queryByText("Write board tests")).toBeNull();
    expect(slot.getByText("Polish quick add")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Project"), { target: { value: "none" } });
    expect(slot.queryByText("Polish quick add")).toBeNull();
    expect(slot.getByText("No tasks match these filters")).toBeTruthy();
  });

  it("supports j/k navigation, x completion, Enter editing, and c quick-add", async () => {
    const slot = mountTasks();
    const first = await slot.findByText("Polish quick add");
    const firstRow = first.closest("[role=option]") as HTMLElement;
    await waitFor(() => expect(firstRow.getAttribute("aria-selected")).toBe("true"));
    const quickAddEvents: string[] = [];
    const listener = () => quickAddEvents.push("open");
    window.addEventListener("bots-sidebar:open-quick-add", listener);

    fireEvent.keyDown(firstRow, { key: "j" });
    const secondRow = slot.getByText("Write board tests").closest("[role=option]") as HTMLElement;
    await waitFor(() => expect(secondRow.getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(secondRow, { key: "x" });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "board_task_update" && (call.input as { status?: string }).status === "done")).toBe(true));

    fireEvent.keyDown(secondRow, { key: "Enter" });
    expect(await slot.findByLabelText("Notes")).toBeTruthy();
    fireEvent.keyDown(secondRow, { key: "c" });
    expect(quickAddEvents).toEqual(["open"]);
    window.removeEventListener("bots-sidebar:open-quick-add", listener);
  });

  it("dispatches an assigned task directly to a configured bot and links the new thread", async () => {
    const slot = mountTasks();
    fireEvent.click((await slot.findAllByRole("button", { name: "Dispatch to bot" }))[0]!);
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "conversation_create")).toBe(true));
    const create = slot.inspection.rpcCalls.find((call) => call.method === "conversation_create")!;
    expect(create.input).toMatchObject({ botId: "bot-fixer" });
    const request = (create.input as { request: { providerId: string; input: Array<{ text?: string }> } }).request;
    expect(request.providerId).toBe("acp-devin");
    expect(request.input[0]?.text).toContain("Polish quick add");
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "board_task_update" && (call.input as { linkedThreadId?: string }).linkedThreadId === "thread-dispatched")).toBe(true));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thread-dispatched" });
  });
});

describe("QuickAddOverlay", () => {
  it("shows live parsed pills and saves in one Enter keypress", async () => {
    const created: unknown[] = [];
    const slot = renderSlot({ component: QuickAddOverlay }, {}, {
      rpc: rpcFor([], { board_task_create: (raw: unknown) => { created.push(raw); return { task: task({ id: "created" }) }; } }),
    });
    act(() => openQuickAddOverlay());
    const input = await slot.findByLabelText("Task title");
    fireEvent.change(input, { target: { value: "Ship Tasks page !p1 #ui @Fixer in:Bots" } });
    expect(await slot.findByText("Priority")).toBeTruthy();
    expect(slot.getByText("#ui")).toBeTruthy();
    expect(slot.getByText("Fixer")).toBeTruthy();
    expect(slot.getByText("Bots")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ title: "Ship Tasks page", status: "triage", priority: "p1", tags: ["ui"], botId: "bot-fixer", projectId: "proj-bots" });
    await waitFor(() => expect(slot.queryByTestId("quick-add-overlay")).toBeNull());
  });

  it("explains how to recover when the title is empty", async () => {
    const slot = renderSlot({ component: QuickAddOverlay }, {}, { rpc: rpcFor([]) });
    act(() => openQuickAddOverlay());
    fireEvent.keyDown(await slot.findByLabelText("Task title"), { key: "Enter" });
    expect((await slot.findByRole("alert")).textContent).toContain("Enter a task title");
  });
});
