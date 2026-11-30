import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBbNavigate, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import type { NewThreadRequest, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import type { BoardTask, BoardTaskPriority, BoardTaskStatus } from "../lib/swarm-board-schema";
import { useBotData } from "../hooks/use-bot-data";
import {
  TASK_PRIORITY_LABELS,
  TASK_PRIORITY_ORDER,
  TASK_STATUS_LABELS,
  TASK_STATUS_ORDER,
  compareTasks,
  directDispatchExecution,
  dispatchPrompt,
  emptyTaskFilters,
  groupTasks,
  isEditableKeyboardTarget,
  nextTaskIndex,
  taskMatchesFilters,
  type TaskFilters,
} from "../lib/yoji-task-utils";
import { projectLaunchEnvironment, worktreeLaunchEnvironment } from "../lib/worktree-launch";
import { ConversationDialog, type ConversationTarget } from "./conversation-dialog";
import { BOARD_TASKS_CHANGED_EVENT, notifyBoardTasksChanged, openQuickAddOverlay } from "./quick-add-overlay";
import { Button } from "./ui/button";
import "./yoji-tasks.css";

type UpdateFields = Partial<Pick<BoardTask, "title" | "notes" | "status" | "priority" | "tags" | "projectId" | "botId" | "linkedThreadId">>;

type ComposerDispatch = {
  task: BoardTask;
  target: ConversationTarget;
};

function compactId(id: string) {
  return id.replace(/^board_task_/u, "").slice(0, 6);
}

function parseTagsInput(value: string) {
  return Array.from(new Set(value.split(/[\s,]+/u).map((tag) => tag.trim().replace(/^#+/u, "").toLowerCase()).filter(Boolean))).slice(0, 20);
}

function isShortcutTarget(target: EventTarget | null) {
  return isEditableKeyboardTarget(target) || (target instanceof HTMLElement && Boolean(target.closest("button, a, [role=menu], [role=dialog]")));
}

function TaskEditor({ task, bots, projects, personalProjectId, pending, onSave, onClose }: {
  task: BoardTask;
  bots: readonly BotMetadata[];
  projects: readonly { id: string; name: string }[];
  personalProjectId: string | null;
  pending: boolean;
  onSave: (fields: UpdateFields) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [status, setStatus] = useState<BoardTaskStatus>(task.status);
  const [priority, setPriority] = useState<BoardTaskPriority>(task.priority);
  const [tags, setTags] = useState(task.tags.map((tag) => `#${tag}`).join(" "));
  const [projectId, setProjectId] = useState(task.projectId ?? "");
  const [botId, setBotId] = useState(task.botId ?? "");
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!title.trim()) {
      setError("Enter a task title.");
      return;
    }
    setError(null);
    try {
      await onSave({
        title: title.trim(),
        notes: notes.trim(),
        status,
        priority,
        tags: parseTagsInput(tags),
        projectId: projectId || null,
        botId: botId || null,
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <div className="yoji-task-editor" onKeyDown={(event) => event.stopPropagation()}>
    <div className="yoji-task-editor-grid">
      <label>
        <span>Title</span>
        <input value={title} disabled={pending} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label>
        <span>Status</span>
        <select value={status} disabled={pending} onChange={(event) => setStatus(event.target.value as BoardTaskStatus)}>
          {TASK_STATUS_ORDER.map((value) => <option value={value} key={value}>{TASK_STATUS_LABELS[value]}</option>)}
        </select>
      </label>
      <label>
        <span>Priority</span>
        <select value={priority} disabled={pending} onChange={(event) => setPriority(event.target.value as BoardTaskPriority)}>
          {TASK_PRIORITY_ORDER.map((value) => <option value={value} key={value}>{TASK_PRIORITY_LABELS[value]}</option>)}
        </select>
      </label>
      <label>
        <span>Tags</span>
        <input value={tags} disabled={pending} placeholder="#ui #tasks" onChange={(event) => setTags(event.target.value)} />
      </label>
      <label>
        <span>Project</span>
        <select value={projectId} disabled={pending} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">No project</option>
          {projects.map((project) => <option value={project.id} key={project.id}>{project.id === personalProjectId ? "Personal" : project.name}</option>)}
        </select>
      </label>
      <label>
        <span>Bot</span>
        <select value={botId} disabled={pending} onChange={(event) => setBotId(event.target.value)} aria-label="Task bot">
          <option value="">No bot</option>
          {bots.map((bot) => <option value={bot.id} key={bot.id}>{bot.name}{bot.role ? ` — ${bot.role}` : ""}</option>)}
        </select>
      </label>
    </div>
    <label className="yoji-task-notes">
      <span>Notes</span>
      <textarea value={notes} disabled={pending} rows={4} onChange={(event) => setNotes(event.target.value)} />
    </label>
    {error ? <p role="alert" className="yoji-error">{error}</p> : null}
    <div className="yoji-task-editor-actions">
      <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
      <Button type="button" size="sm" disabled={pending} onClick={() => void save()}>{pending ? "Saving…" : "Save task"}</Button>
    </div>
  </div>;
}

/** Keyboard-first swarm Tasks page. The coordinator wires this export into a navPanel. */
export function TasksPage(_props: PluginNavPanelProps) {
  const data = useBotData();
  const { rpc, bots, projects, personalProjectId } = data;
  const navigate = useBbNavigate();
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filters, setFilters] = useState<TaskFilters>(emptyTaskFilters);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [composerDispatch, setComposerDispatch] = useState<ComposerDispatch | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const refreshSequence = useRef(0);
  const connectionState = useRealtimeConnectionState();
  const previousConnection = useRef(connectionState);

  const refreshTasks = useCallback(() => {
    const sequence = ++refreshSequence.current;
    return rpc.call("board_task_list", { limit: 100 }).then((result) => {
      if (sequence !== refreshSequence.current) return result;
      setTasks(result.tasks);
      setTasksLoaded(true);
      setLoadError(null);
      return result;
    }, (cause) => {
      if (sequence !== refreshSequence.current) return;
      setTasksLoaded(true);
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [rpc]);

  useEffect(() => {
    void refreshTasks();
    return () => { refreshSequence.current++; };
  }, [refreshTasks]);

  useEffect(() => {
    const listener = () => { void refreshTasks(); };
    window.addEventListener(BOARD_TASKS_CHANGED_EVENT, listener);
    return () => window.removeEventListener(BOARD_TASKS_CHANGED_EVENT, listener);
  }, [refreshTasks]);

  useEffect(() => {
    if (connectionState === "connected" && previousConnection.current !== "connected") void refreshTasks();
    previousConnection.current = connectionState;
  }, [connectionState, refreshTasks]);

  const visibleTasks = useMemo(() => tasks.filter((task) => taskMatchesFilters(task, filters)).sort(compareTasks), [filters, tasks]);
  const groups = useMemo(() => groupTasks(visibleTasks), [visibleTasks]);
  const selectedIndex = selectedId ? visibleTasks.findIndex((task) => task.id === selectedId) : -1;

  useEffect(() => {
    if (!visibleTasks.length) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (selectedIndex === -1) setSelectedId(visibleTasks[0]!.id);
  }, [selectedId, selectedIndex, visibleTasks]);

  const focusTask = useCallback((taskId: string) => {
    window.requestAnimationFrame(() => rowRefs.current.get(taskId)?.focus());
  }, []);

  const moveSelection = useCallback((delta: number) => {
    const current = selectedId ? visibleTasks.findIndex((task) => task.id === selectedId) : -1;
    const next = nextTaskIndex(current === -1 && delta < 0 ? visibleTasks.length : current, delta, visibleTasks.length);
    const task = visibleTasks[next];
    if (!task) return;
    setSelectedId(task.id);
    focusTask(task.id);
  }, [focusTask, selectedId, visibleTasks]);

  const updateTask = useCallback(async (taskId: string, fields: UpdateFields) => {
    setPendingTaskId(taskId);
    setActionError(null);
    try {
      const result = await rpc.call("board_task_update", { taskId, ...fields });
      setTasks((current) => current.map((task) => task.id === taskId ? result.task : task));
      notifyBoardTasksChanged();
      return result.task;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setActionError(message);
      throw cause;
    } finally {
      setPendingTaskId(null);
    }
  }, [rpc]);

  const toggleComplete = useCallback((task: BoardTask) => {
    void updateTask(task.id, { status: task.status === "done" ? "triage" : "done" }).catch(() => {});
  }, [updateTask]);

  const dispatchTarget = useCallback((task: BoardTask, bot: BotMetadata): ConversationTarget => {
    const projectId = task.projectId ?? personalProjectId;
    if (!projectId) throw new Error("BB’s personal project is not available. Refresh and try again.");
    const personal = projectId === personalProjectId;
    const worktree = !personal && bot.launchPreset?.workspace === "worktree";
    return {
      bot,
      kind: personal ? "bot" : worktree ? "worktree" : "project",
      projectId,
      environment: personal
        ? { type: "host", hostId: bot.hostId, workspace: { type: "personal" } }
        : worktree ? worktreeLaunchEnvironment(bot.hostId) : projectLaunchEnvironment(bot.hostId),
      makeMain: false,
    };
  }, [personalProjectId]);

  const linkDispatchedThread = useCallback(async (task: BoardTask, botId: string, threadId: string) => {
    const updated = await updateTask(task.id, { botId, linkedThreadId: threadId, status: "in_progress" });
    notifyBoardTasksChanged();
    navigate.toThread(threadId);
    return updated;
  }, [navigate, updateTask]);

  const dispatchTask = useCallback(async (task: BoardTask) => {
    const bot = bots.find((entry) => entry.id === task.botId) ?? null;
    if (!bot) {
      setSelectedId(task.id);
      setEditingId(task.id);
      setActionError("Choose a bot before dispatching this task.");
      return;
    }
    setPendingTaskId(task.id);
    setActionError(null);
    try {
      const execution = directDispatchExecution(bot);
      if (!execution) {
        setComposerDispatch({ task, target: dispatchTarget(task, bot) });
        return;
      }
      const target = dispatchTarget(task, bot);
      const request: NewThreadRequest = {
        projectId: target.projectId,
        providerId: execution.providerId,
        model: execution.model,
        reasoningLevel: execution.reasoningLevel,
        permissionMode: execution.permissionMode ?? "accept-edits",
        ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}),
        executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit", ...(execution.serviceTier ? { serviceTier: "explicit" as const } : {}) },
        environment: target.environment,
        input: [{ type: "text", text: dispatchPrompt(task), mentions: [] }],
      };
      const result = await rpc.call("conversation_create", { botId: bot.id, request, makeMain: false });
      await linkDispatchedThread(task, bot.id, result.threadId);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPendingTaskId(null);
    }
  }, [bots, dispatchTarget, linkDispatchedThread, rpc]);

  const onPageKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (isShortcutTarget(event.target)) return;
    if (event.key === "j" || event.key === "k") {
      event.preventDefault();
      moveSelection(event.key === "j" ? 1 : -1);
    } else if (event.key === "x" && selectedId) {
      event.preventDefault();
      const task = visibleTasks.find((entry) => entry.id === selectedId);
      if (task) toggleComplete(task);
    } else if (event.key === "c") {
      event.preventDefault();
      openQuickAddOverlay();
    } else if (event.key === "Enter" && selectedId) {
      event.preventDefault();
      setEditingId((current) => current === selectedId ? null : selectedId);
    }
  }, [moveSelection, selectedId, toggleComplete, visibleTasks]);

  const loading = !data.loaded || !tasksLoaded;
  const error = actionError ?? loadError ?? data.error;
  const activeEditingTask = editingId ? tasks.find((task) => task.id === editingId) ?? null : null;

  return <div className="yoji-tasks" tabIndex={-1} onKeyDown={onPageKeyDown}>
    <header className="yoji-tasks-header">
      <div className="yoji-tasks-title-block">
        <h1>Tasks</h1>
        <p>{visibleTasks.length} of {tasks.length} tasks</p>
      </div>
      <div className="yoji-task-filters" aria-label="Task filters">
        <label>
          <span>Project</span>
          <select value={filters.project} onChange={(event) => { setFilters((current) => ({ ...current, project: event.target.value })); setSelectedId(null); }}>
            <option value="all">All projects</option>
            <option value="none">No project</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.id === personalProjectId ? "Personal" : project.name}</option>)}
          </select>
        </label>
        <label>
          <span>Bot</span>
          <select value={filters.bot} onChange={(event) => { setFilters((current) => ({ ...current, bot: event.target.value })); setSelectedId(null); }}>
            <option value="all">All bots</option>
            <option value="none">No bot</option>
            {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
        </label>
        <label>
          <span>Priority</span>
          <select value={filters.priority} onChange={(event) => { setFilters((current) => ({ ...current, priority: event.target.value as TaskFilters["priority"] })); setSelectedId(null); }}>
            <option value="all">All priorities</option>
            {TASK_PRIORITY_ORDER.map((priority) => <option key={priority} value={priority}>{TASK_PRIORITY_LABELS[priority]}</option>)}
          </select>
        </label>
        <Button type="button" size="sm" onClick={openQuickAddOverlay}>Quick add <kbd>C</kbd></Button>
      </div>
    </header>
    {error ? <p role="alert" className="yoji-error">{error}</p> : null}
    {loading ? <div className="yoji-empty"><div className="yoji-empty-icon" aria-hidden="true">…</div><h2>Loading tasks</h2><p>Reading the swarm board.</p></div> :
      !tasks.length ? <div className="yoji-empty"><div className="yoji-empty-icon" aria-hidden="true">+</div><h2>No tasks yet</h2><p>Capture work with Quick add, then dispatch it to a bot.</p><Button type="button" size="sm" onClick={openQuickAddOverlay}>Add a task</Button></div> :
      !visibleTasks.length ? <div className="yoji-empty"><div className="yoji-empty-icon" aria-hidden="true">◇</div><h2>No tasks match these filters</h2><p>Clear a filter or add a task for this view.</p><Button type="button" size="sm" variant="ghost" onClick={() => setFilters(emptyTaskFilters)}>Clear filters</Button></div> :
      <div className="yoji-task-list" role="listbox" aria-label="Swarm tasks" aria-activedescendant={selectedId ? `yoji-task-${selectedId}` : undefined}>
        {groups.map((group) => group.tasks.length ? <section className="yoji-task-group" key={group.status} aria-label={group.label}>
          <header className="yoji-task-group-header"><span>{group.label}</span><span className="yoji-count">{group.tasks.length}</span></header>
          {group.tasks.map((task) => {
            const selected = task.id === selectedId;
            const bot = task.botId ? bots.find((entry) => entry.id === task.botId) ?? null : null;
            const project = task.projectId ? projects.find((entry) => entry.id === task.projectId) ?? null : null;
            const pending = pendingTaskId === task.id;
            return <div className="yoji-task-item" key={task.id} data-status={task.status}>
              <div
                id={`yoji-task-${task.id}`}
                role="option"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                ref={(element) => {
                  if (element) rowRefs.current.set(task.id, element);
                  else rowRefs.current.delete(task.id);
                }}
                className="yoji-task-row"
                data-done={task.status === "done" || undefined}
                onClick={() => setSelectedId(task.id)}
                onDoubleClick={() => setEditingId(task.id)}
              >
                <button
                  type="button"
                  className="yoji-task-check"
                  aria-label={task.status === "done" ? `Reopen ${task.title}` : `Complete ${task.title}`}
                  disabled={pending}
                  onClick={(event) => { event.stopPropagation(); toggleComplete(task); }}
                >{task.status === "done" ? "✓" : ""}</button>
                <span className="yoji-priority" data-priority={task.priority}>{TASK_PRIORITY_LABELS[task.priority]}</span>
                <span className="yoji-task-id">{compactId(task.id)}</span>
                <span className="yoji-task-title" title={task.title}>{task.title}</span>
                <span className="yoji-task-meta">
                  {task.tags.map((tag) => <span className="yoji-chip" data-kind="tag" key={tag}>#{tag}</span>)}
                  {bot ? <span className="yoji-chip" data-kind="bot">{bot.name}</span> : null}
                  {project ? <span className="yoji-chip" data-kind="project">{project.id === personalProjectId ? "Personal" : project.name}</span> : null}
                  {task.linkedThreadId ? <button type="button" className="yoji-row-action" disabled={pending} onClick={(event) => { event.stopPropagation(); navigate.toThread(task.linkedThreadId!); }}>Open thread</button> :
                    <button type="button" className="yoji-row-action yoji-dispatch" disabled={pending} onClick={(event) => { event.stopPropagation(); void dispatchTask(task); }}>{pending ? "Dispatching…" : "Dispatch to bot"}</button>}
                </span>
              </div>
              {activeEditingTask?.id === task.id ? <TaskEditor
                task={task}
                bots={bots}
                projects={projects}
                personalProjectId={personalProjectId}
                pending={pending}
                onClose={() => setEditingId(null)}
                onSave={(fields) => updateTask(task.id, fields).then(() => undefined)}
              /> : null}
            </div>;
          })}
        </section> : null)}
      </div>}
    <footer className="yoji-task-keys" aria-label="Keyboard shortcuts"><span><kbd>j</kbd>/<kbd>k</kbd> move</span><span><kbd>x</kbd> complete</span><span><kbd>c</kbd> quick add</span><span><kbd>Enter</kbd> inspect/edit</span></footer>
    {composerDispatch ? <ConversationDialog
      target={composerDispatch.target}
      onClose={() => setComposerDispatch(null)}
      onCreate={async (request) => {
        const result = await rpc.call("conversation_create", { botId: composerDispatch.target.bot.id, request, makeMain: false });
        await linkDispatchedThread(composerDispatch.task, composerDispatch.target.bot.id, result.threadId);
        setComposerDispatch(null);
      }}
    /> : null}
  </div>;
}
