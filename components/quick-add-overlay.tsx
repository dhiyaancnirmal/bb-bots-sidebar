import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import type { BotMetadata } from "../contract";
import { parseQuickAddInput, type TaskProject } from "../lib/yoji-task-utils";
import { Button } from "./ui/button";
import "./yoji-tasks.css";

export const QUICK_ADD_OPEN_EVENT = "bots-sidebar:open-quick-add";
export const BOARD_TASKS_CHANGED_EVENT = "bots-sidebar:board-tasks-changed";

export function openQuickAddOverlay() {
  window.dispatchEvent(new CustomEvent(QUICK_ADD_OPEN_EVENT));
}

export function notifyBoardTasksChanged() {
  window.dispatchEvent(new CustomEvent(BOARD_TASKS_CHANGED_EVENT));
}

function focusableIn(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex='-1'])"))
    .filter((element) => !element.hidden && element.offsetParent !== null);
}

/** Global keyboard-first task capture. The app overlay owns all chrome and focus restoration. */
export function QuickAddOverlay() {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [bots, setBots] = useState<BotMetadata[]>([]);
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const saving = useRef(false);

  const close = useCallback(() => {
    if (saving.current) return;
    setOpen(false);
    setError(null);
  }, []);

  useEffect(() => {
    const listener = () => {
      restoreFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setError(null);
      setOpen(true);
    };
    window.addEventListener(QUICK_ADD_OPEN_EVENT, listener);
    return () => window.removeEventListener(QUICK_ADD_OPEN_EVENT, listener);
  }, []);

  const load = useCallback(() => {
    return rpc.call("bots_list").then((result) => {
      setBots(result.bots.filter((bot) => !bot.hiddenUntilActivity));
      setProjects(result.projects);
    }).catch(() => {
      setBots([]);
      setProjects([]);
    });
  }, [rpc]);

  useEffect(() => { if (open) void load(); }, [load, open]);
  useRealtime("project-bots-changed", () => { if (open) void load(); });

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (open) return;
    restoreFocus.current?.focus?.();
    restoreFocus.current = null;
  }, [open]);

  const parsed = useMemo(() => parseQuickAddInput(input, bots, projects), [bots, input, projects]);

  async function save() {
    if (saving.current) return;
    if (!parsed.title) {
      setError("Enter a task title. Inline tokens can set priority, tags, bot, and project.");
      inputRef.current?.focus();
      return;
    }
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      await rpc.call("board_task_create", {
        title: parsed.title,
        status: "triage",
        ...(parsed.priority ? { priority: parsed.priority } : {}),
        ...(parsed.tags.length ? { tags: parsed.tags } : {}),
        ...(parsed.botId ? { botId: parsed.botId } : {}),
        ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
      });
      setInput("");
      setOpen(false);
      notifyBoardTasksChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  if (!open) return null;

  const pillLabel = (kind: string) => kind === "priority" ? "Priority" : kind === "bot" ? "Bot" : kind === "project" ? "Project" : "Tag";
  return <div className="yoji-quick-add-shell" data-testid="quick-add-overlay">
    <button type="button" tabIndex={-1} aria-label="Close quick add" className="yoji-quick-add-backdrop" onClick={close} />
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="yoji-quick-add-title"
      className="yoji-quick-add"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
          return;
        }
        if (event.key !== "Tab" || !panelRef.current) return;
        const items = focusableIn(panelRef.current);
        if (!items.length) return;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <div className="yoji-quick-add-heading">
        <div>
          <h2 id="yoji-quick-add-title">Quick add</h2>
          <p>Capture a task without leaving your keyboard.</p>
        </div>
        <kbd>esc</kbd>
      </div>
      <label className="yoji-quick-add-input-label" htmlFor="yoji-quick-add-input">Task title</label>
      <input
        id="yoji-quick-add-input"
        ref={inputRef}
        value={input}
        disabled={pending}
        placeholder="Ship Tasks page !p1 #ui @Fixer in:Bots"
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void save();
          }
        }}
      />
      <div className="yoji-quick-add-pills" aria-live="polite" aria-label="Parsed task fields">
        {parsed.pills.length ? parsed.pills.map((pill, index) => (
          <span className="yoji-chip" data-kind={pill.kind} key={`${pill.kind}-${pill.value}-${index}`}>
            <span className="yoji-chip-kind">{pillLabel(pill.kind)}</span>{pill.label}
          </span>
        )) : <span className="yoji-quick-add-hint">Use !p0–!p3, #tag, @bot, and in:project as you type.</span>}
      </div>
      {error ? <p role="alert" className="yoji-error">{error}</p> : null}
      <div className="yoji-quick-add-footer">
        <span><kbd>Enter</kbd> save</span>
        <span><kbd>esc</kbd> cancel</span>
        <Button type="button" size="sm" disabled={pending} onClick={() => void save()}>{pending ? "Saving…" : "Save task"}</Button>
      </div>
    </div>
  </div>;
}
