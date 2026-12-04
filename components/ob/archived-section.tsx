import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { experimental_useSidebarThreads, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarProject, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { sidebarTime } from "../../lib/bot-view";
import { cannotRebuild, continueInNewThread, unarchiveThread, type UnarchiveStep } from "../../lib/unarchive";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { ChevronDown } from "./icons";
import "../../openbot-forms.css";

/** A row's action in flight, or the one line left when nothing worked. The row stays after its thread leaves the list. */
type Run = { thread: PluginSidebarThread; state: UnarchiveStep | "continuing" | "failed" | "lost" };
type BusyState = UnarchiveStep | "continuing";

const STEP_TEXT: Record<BusyState, string> = { unarchiving: "Unarchiving…", restoring: "Restoring workspace…", continuing: "Starting a new thread…" };
const isBusy = (state: Run["state"] | undefined): state is BusyState => state === "unarchiving" || state === "restoring" || state === "continuing";

/**
 * The Archived section at the bottom of the sidebar. Collapsed by default; the archived threads load
 * only once it is opened, newest archived first, a page at a time. Each row has one action. Unarchive
 * unarchives, rebuilds a removed workspace and opens the thread. A row whose workspace BB can't rebuild
 * offers Continue in a new thread instead, which starts a linked thread in Personal and opens it; the old
 * thread stays archived, and pressing it again opens that same thread. Nothing here archives a thread,
 * except putting back one whose restore this row just tried and failed, when it is continued.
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
      {opened ? <TooltipProvider><ArchivedList onOpen={onOpen} /></TooltipProvider> : null}
    </div></div>
  </section>;
}

/** The row's project, "Personal" for the personal project, or null when the sidebar doesn't know it. */
function projectName(projects: readonly PluginSidebarProject[], id: string) {
  const project = projects.find((candidate) => candidate.id === id);
  return !project ? null : project.isPersonal ? "Personal" : project.name;
}

/** When it was archived: the time today, else the date, with the year once it isn't this year's. */
function archivedTime(timestamp: number, now = new Date()) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (date.toDateString() === now.toDateString()) return sidebarTime(timestamp, now);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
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

  // Which rows BB can't rebuild. Only a personal workspace or a gone machine qualifies, so only those rows are
  // looked up; a restore that fails after the click joins them too.
  const [blocked, setBlocked] = useState<ReadonlyMap<string, string>>(() => new Map());
  const block = useCallback((id: string, reason: string) => setBlocked((current) => new Map([...current, [id, reason]])), []);
  const looked = useRef(new Set<string>());
  useEffect(() => {
    for (const thread of rows) {
      const environment = thread.environment;
      if (!environment?.id || looked.current.has(thread.id)) continue;
      if (environment.providerId !== "personal-workspace" && thread.host) continue;
      looked.current.add(thread.id);
      void cannotRebuild(sdk, environment.id).then((reason) => { if (reason) block(thread.id, reason); }, () => {});
    }
  }, [rows, sdk, block]);

  const personal = useMemo(() => sidebar.projects.find((project) => project.isPersonal)?.id ?? null, [sidebar.projects]);
  const continueThread = async (thread: PluginSidebarThread) => {
    if (!personal) { setRun(thread.id, { thread, state: "failed" }); return; }
    // This row unarchived it for a restore that failed: continuing puts it back, so Chats doesn't show it twice.
    const rearchive = runs.get(thread.id)?.state === "lost";
    setRun(thread.id, { thread, state: "continuing" });
    try {
      const next = await continueInNewThread(sdk, thread.id, { projectId: personal, hostId: thread.host?.id ?? null }, { rearchive });
      setRun(thread.id, null);
      onOpen(next);
    } catch {
      setRun(thread.id, { thread, state: "failed" });
    }
  };
  const unarchive = async (thread: PluginSidebarThread) => {
    setRun(thread.id, { thread, state: "unarchiving" });
    try {
      const result = await unarchiveThread(sdk, thread.id, (state) => setRun(thread.id, { thread, state }));
      if (result.workspace === "lost") { block(thread.id, result.reason); setRun(thread.id, { thread, state: "lost" }); return; }
      setRun(thread.id, null);
      onOpen(thread.id);
    } catch {
      setRun(thread.id, { thread, state: "failed" });
    }
  };

  const status = pages?.status ?? sidebar.status;
  if (status === "loading" && !rows.length) return <p className="ob-note">Loading…</p>;
  if (status === "error" && !rows.length) return <p role="alert" className="ob-note">Could not load archived threads.</p>;
  if (!rows.length) return <p className="ob-note">No archived threads.</p>;
  return <>
    <ul className="ob-archived-list">
      {rows.map((thread) => {
        const run = runs.get(thread.id);
        const busy = isBusy(run?.state);
        const title = thread.displayTitle;
        const reason = blocked.get(thread.id);
        const project = projectName(sidebar.projects, thread.projectId);
        const line = run?.state === "failed" ? "Couldn’t unarchive. Try again." : busy ? STEP_TEXT[run!.state as BusyState] : null;
        return <li key={thread.id} className="ob-archived-item" aria-busy={busy || undefined}>
          <div className="ob-archived-copy">
            <span className="ob-archived-title" dir="auto" title={title}>{title}</span>
            {line
              ? <span className="ob-archived-meta" role={run?.state === "failed" ? "alert" : "status"} data-kind={run?.state}>{line}</span>
              : <span className="ob-archived-meta ob-archived-facts">
                {/* The project yields to the time, and <bdi> keeps a right-to-left name from reordering it. */}
                {project ? <><bdi className="ob-archived-project">{project}</bdi><span className="ob-archived-dot" aria-hidden="true">·</span><span className="ob-sr-only">, </span></> : null}
                <span className="ob-archived-time">{archivedTime(thread.archivedAt ?? 0)}<span className="ob-sr-only">, archived</span></span>
              </span>}
          </div>
          {reason ? <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="secondary" size="sm" className="ob-archived-button" disabled={busy} aria-label={`Continue ${title} in a new thread`} onClick={() => void continueThread(thread)}>
                <span className="ob-archived-label">Continue in a new thread</span>{busy ? <span className="ob-archived-spinner" aria-hidden="true" /> : null}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{reason}</TooltipContent>
          </Tooltip>
            : <Button type="button" variant="secondary" size="sm" className="ob-archived-button" disabled={busy} aria-label={`Unarchive ${title}`} onClick={() => void unarchive(thread)}>
                <span className="ob-archived-label">Unarchive</span>{busy ? <span className="ob-archived-spinner" aria-hidden="true" /> : null}
              </Button>}
        </li>;
      })}
    </ul>
    {pages?.hasNextPage || pages?.isFetchNextPageError ? <button type="button" className="ob-thread-row ob-thread-more ob-archived-more" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
      <span className="ob-thread-icon"><ChevronDown /></span>
      <span className="ob-thread-title">{pages.isFetchingNextPage ? "Loading…" : pages.isFetchNextPageError ? "Couldn’t load more. Try again" : "Show more"}</span>
    </button> : null}
  </>;
}
