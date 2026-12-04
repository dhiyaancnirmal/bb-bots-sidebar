import { useCallback, useMemo, useState } from "react";
import { experimental_useSidebarThreads, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarProject, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { sidebarTime } from "../../lib/bot-view";
import { unarchiveThread, type UnarchiveStep } from "../../lib/unarchive";
import { ChevronDown } from "./icons";

/** A row's Unarchive in flight or finished. The row stays after its thread leaves the archived list. */
type Run = { thread: PluginSidebarThread; state: UnarchiveStep | "lost" | "failed"; reason?: string };

const STEP_TEXT: Record<UnarchiveStep, string> = { unarchiving: "Unarchiving…", restoring: "Restoring workspace…" };

/**
 * The Archived section at the bottom of the sidebar. Collapsed by default; the archived threads load
 * only once it is opened, newest archived first, a page at a time. Each row's one action is Unarchive,
 * which also rebuilds a removed workspace BB can restore, then opens the thread. Nothing here archives.
 */
export function ArchivedSection({ onOpen }: { onOpen: (threadId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const toggle = () => { setOpen(!open); setOpened(true); };
  return <section className="ob-group ob-archived" aria-label="Archived">
    <div className="ob-section-head">
      <button type="button" className="ob-section-toggle" aria-expanded={open} onClick={toggle}>
        <span className="ob-section-name">Archived</span>
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={open ? undefined : ""} /></span>
      </button>
    </div>
    <div className="ob-collapse" data-collapsed={open ? undefined : ""} inert={!open}><div>
      {opened ? <ArchivedList onOpen={onOpen} /> : null}
    </div></div>
  </section>;
}

function projectName(projects: readonly PluginSidebarProject[], id: string) {
  const project = projects.find((candidate) => candidate.id === id);
  return !project || project.isPersonal ? "Personal" : project.name;
}

function ArchivedList({ onOpen }: { onOpen: (threadId: string) => void }) {
  const sdk = useSdk();
  const sidebar = experimental_useSidebarThreads({ experimental_lifecycles: ["archived"] });
  const pages = sidebar.experimental_archived;
  const [runs, setRuns] = useState<ReadonlyMap<string, Run>>(() => new Map());
  const setRun = useCallback((id: string, run: Run | null) => setRuns((current) => {
    const next = new Map(current);
    if (run) next.set(id, run); else next.delete(id);
    return next;
  }), []);

  const rows = useMemo(() => {
    const listed = sidebar.threads.filter((thread) => thread.isArchived && !thread.isHidden);
    const ids = new Set(listed.map((thread) => thread.id));
    const left = [...runs.values()].filter((run) => !ids.has(run.thread.id)).map((run) => run.thread);
    return [...listed, ...left].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  }, [sidebar.threads, runs]);

  const unarchive = async (thread: PluginSidebarThread) => {
    setRun(thread.id, { thread, state: "unarchiving" });
    try {
      const result = await unarchiveThread(sdk, thread.id, (state) => setRun(thread.id, { thread, state }));
      if (result.workspace === "lost") { setRun(thread.id, { thread, state: "lost", reason: result.reason }); return; }
      setRun(thread.id, null);
      onOpen(thread.id);
    } catch (cause) {
      const message = (cause instanceof Error ? cause.message : String(cause)).replace(/^(?:Error: )?HTTP \d+:\s*/, "");
      setRun(thread.id, { thread, state: "failed", reason: `Could not unarchive it: ${message}` });
    }
  };
  const openLost = (thread: PluginSidebarThread) => { setRun(thread.id, null); onOpen(thread.id); };

  const status = pages?.status ?? sidebar.status;
  if (status === "loading" && !rows.length) return <p className="ob-note">Loading…</p>;
  if (status === "error" && !rows.length) return <p role="alert" className="ob-note">Could not load archived threads.</p>;
  if (!rows.length) return <p className="ob-note">No archived threads.</p>;
  return <>
    <ul className="ob-archived-list">
      {rows.map((thread) => {
        const run = runs.get(thread.id);
        const busy = run?.state === "unarchiving" || run?.state === "restoring";
        const archived = sidebarTime(thread.archivedAt ?? 0);
        const meta = `${projectName(sidebar.projects, thread.projectId)} · ${archived}`;
        return <li key={thread.id} className="ob-archived-item" aria-busy={busy || undefined}>
          <div className="ob-archived-copy">
            <span className="ob-archived-title" dir="auto" title={thread.displayTitle}>{thread.displayTitle}</span>
            {run && run.state !== "unarchiving" && run.state !== "restoring"
              ? <span className="ob-archived-reason" role="alert" data-kind={run.state}>{run.reason}</span>
              : <span className="ob-archived-meta" role={busy ? "status" : undefined}>{busy ? STEP_TEXT[run.state as UnarchiveStep] : <>{meta}<span className="ob-sr-only">, archived</span></>}</span>}
          </div>
          {run?.state === "lost"
            ? <button type="button" className="ob-small-button" aria-label={`Open ${thread.displayTitle}`} onClick={() => openLost(thread)}>Open</button>
            : <button type="button" className="ob-small-button" disabled={busy} aria-label={`Unarchive ${thread.displayTitle}`} onClick={() => void unarchive(thread)}>
              <span className="ob-archived-label">Unarchive</span>{busy ? <span className="ob-archived-spinner" aria-hidden="true" /> : null}
            </button>}
        </li>;
      })}
    </ul>
    {pages?.hasNextPage || pages?.isFetchNextPageError ? <button type="button" className="ob-thread-row ob-thread-more ob-archived-more" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
      <span className="ob-thread-icon"><ChevronDown /></span>
      <span className="ob-thread-title">{pages.isFetchingNextPage ? "Loading…" : pages.isFetchNextPageError ? "Couldn’t load more. Try again" : "Show more"}</span>
    </button> : null}
  </>;
}
