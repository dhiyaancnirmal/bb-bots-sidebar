import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { experimental_useSidebarThreads, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarProject, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { sidebarTime } from "../../lib/bot-view";
import { cannotRebuild, continueInNewThread, RESTORE_FAILED, unarchiveThread, type ContinueSdk, type UnarchiveStep } from "../../lib/unarchive";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { ArchiveRestore, ChevronDown, MessageCirclePlus } from "./icons";
import "../../openbot-forms.css";

/** A row's action in flight, or the one line left when nothing worked. The row stays after its thread leaves the list. */
type Run = { thread: PluginSidebarThread; state: UnarchiveStep | "continuing" | "failed" };
type BusyState = UnarchiveStep | "continuing";

/**
 * Rows whose restore failed on this page, kept beside the list until they come back archived: a sidebar that
 * remounts (or an SDK that couldn't re-archive) still offers the way forward.
 */
const failedRestores = new Map<string, { thread: PluginSidebarThread; reason: string }>();

const SHORT_STEP: Record<BusyState, string> = { unarchiving: "Unarchiving…", restoring: "Restoring…", continuing: "Starting…" };
const isBusy = (state: Run["state"] | undefined): state is BusyState => state === "unarchiving" || state === "restoring" || state === "continuing";

/**
 * The Archived section at the bottom of the sidebar. Collapsed by default; the archived threads load
 * only once it is opened, newest archived first, a page at a time. Each row has one action. Unarchive
 * unarchives, rebuilds a removed workspace and opens the thread. A row whose workspace BB can't rebuild
 * offers Continue in a new thread instead, which starts a linked thread in Personal and opens it; the old
 * thread stays archived, and pressing it again opens that same thread. A restore that fails puts the thread
 * back here with Continue and a second Unarchive. Nothing else here archives a thread.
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
  // Rows whose last restore failed, with why: from this page, and from the thread's metadata after a reload.
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(() => new Map([...failedRestores].map(([id, entry]) => [id, entry.reason])));
  const markFailed = useCallback((id: string, reason: string | null) => setFailed((current) => {
    const next = new Map(current);
    if (reason) next.set(id, reason); else next.delete(id);
    return next;
  }), []);
  const setRun = useCallback((id: string, run: Run | null) => setRuns((current) => {
    const next = new Map(current);
    if (run) next.set(id, run); else next.delete(id);
    return next;
  }), []);

  const rows = useMemo(() => {
    const listed = sidebar.threads.filter((thread) => thread.isArchived && !thread.isHidden);
    const ids = new Set(listed.map((thread) => thread.id));
    const left = [...runs.values(), ...failedRestores.values()].map((entry) => entry.thread)
      .filter((thread) => !ids.has(thread.id) && (ids.add(thread.id), true));
    return [...listed, ...left].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  }, [sidebar.threads, runs, failed]);

  // Which rows BB can't rebuild. Only a personal workspace or a gone machine qualifies, so only those rows are looked up.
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

  // A restore that failed before a reload: the thread's metadata says so.
  const read = useRef(new Set<string>());
  useEffect(() => {
    const ids = rows.map((thread) => thread.id).filter((id) => !read.current.has(id));
    if (!ids.length) return;
    ids.forEach((id) => read.current.add(id));
    const threads = sdk.threads as unknown as ContinueSdk["threads"];
    for (let at = 0; at < ids.length; at += 200) {
      void (async () => {
        const { threads: found } = await threads.experimental_listPluginMetadata({ threadIds: ids.slice(at, at + 200) });
        for (const { threadId, metadata } of found) if (typeof metadata[RESTORE_FAILED] === "string") markFailed(threadId, metadata[RESTORE_FAILED]);
      })().catch(() => { /* no metadata to go on: rows show their plain action */ });
    }
  }, [rows, sdk, markFailed]);

  const personal = useMemo(() => sidebar.projects.find((project) => project.isPersonal)?.id ?? null, [sidebar.projects]);
  const continueThread = async (thread: PluginSidebarThread) => {
    if (!personal) { setRun(thread.id, { thread, state: "failed" }); return; }
    setRun(thread.id, { thread, state: "continuing" });
    try {
      const next = await continueInNewThread(sdk as unknown as ContinueSdk, thread.id, { projectId: personal, hostId: thread.host?.id ?? null });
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
      if (result.workspace === "lost") {
        failedRestores.set(thread.id, { thread, reason: result.reason });
        markFailed(thread.id, result.reason);
        setRun(thread.id, null);
        return;
      }
      if (failed.has(thread.id)) {
        failedRestores.delete(thread.id);
        markFailed(thread.id, null);
        void sdk.threads.updatePluginMetadata({ threadId: thread.id, remove: [RESTORE_FAILED] }).catch(() => {});
      }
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
        const reason = blocked.get(thread.id) ?? failed.get(thread.id);
        // A restore that failed may work on a second try, unless BB can't rebuild this kind of workspace at all.
        const retry = failed.has(thread.id) && !blocked.has(thread.id);
        const project = projectName(sidebar.projects, thread.projectId);
        const short = run?.state === "failed" ? "Failed" : busy ? SHORT_STEP[run!.state as BusyState] : null;
        const icon = (label: string, name: string, act: () => void, glyph: ReactElement, spinning: boolean) => <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="ob-bb-icon-button ob-archived-act" disabled={busy} aria-label={name} onClick={act}>
              {spinning ? <span className="ob-archived-spinner" aria-hidden="true" /> : glyph}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" align="end">{label}</TooltipContent>
        </Tooltip>;
        // Compact variant: one line like a Chats row. The project lives in the hover title; the actions are icons.
        return <li key={thread.id} className="ob-chat-row ob-archived-line" data-busy={busy || undefined} aria-busy={busy || undefined}>
          <span className="ob-thread-title" dir="auto" title={project ? `${title} · ${project}` : title}>{title}</span>
          {short
            ? <span className="ob-thread-time ob-archived-state" role={run?.state === "failed" ? "alert" : "status"} data-kind={run?.state}>{short}</span>
            : <span className="ob-thread-time">{archivedTime(thread.archivedAt ?? 0)}<span className="ob-sr-only">, archived{project ? `, ${project}` : ""}</span></span>}
          <span className="ob-archived-acts">
            {!reason || retry ? icon(retry ? "Try again" : "Unarchive", retry ? `Try again: unarchive ${title}` : `Unarchive ${title}`, () => void unarchive(thread), <ArchiveRestore />, busy && run?.state !== "continuing") : null}
            {reason ? icon("Continue in a new thread", `Continue ${title} in a new thread`, () => void continueThread(thread), <MessageCirclePlus />, run?.state === "continuing") : null}
          </span>
        </li>;
      })}
    </ul>
    {pages?.hasNextPage || pages?.isFetchNextPageError ? <button type="button" className="ob-thread-row ob-thread-more ob-archived-more" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
      <span className="ob-thread-icon"><ChevronDown /></span>
      <span className="ob-thread-title">{pages.isFetchingNextPage ? "Loading…" : pages.isFetchNextPageError ? "Couldn’t load more. Try again" : "Show more"}</span>
    </button> : null}
  </>;
}
