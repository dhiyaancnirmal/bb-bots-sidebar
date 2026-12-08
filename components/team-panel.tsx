// The Team panel (Wave 5, app.slots.navPanel path "team"): what the bots and their workers are doing, in one calm
// list, and a shared folder of team files. The board only reads (lib/team-board.ts); a row opens its thread.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract, TeamEntry, TeamFileView, TeamItemView } from "../contract";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import "../openbot-forms.css";
import "../team-panel.css";

const STATUS: { id: TeamItemView["status"]; label: string; empty: string }[] = [
  { id: "needs-you", label: "Needs you", empty: "Nothing is waiting for you." },
  { id: "working", label: "Working", empty: "No one is working on a task right now." },
  { id: "in-review", label: "In review", empty: "Nothing is waiting for review." },
  { id: "done", label: "Done this week", empty: "Nothing landed this week yet." },
  { id: "stopped", label: "Stopped", empty: "" },
];
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
function ago(at: number) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}
/** "just now" or "5m ago": the bare ago() reads "now ago" in a sentence. */
function changedAgo(at: number) {
  const short = ago(at);
  return short === "now" ? "just now" : `${short} ago`;
}
function size(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const DISCARD = "Discard your unsaved edits to this file?";

export function TeamPanel(_props: PluginNavPanelProps) {
  const tabsId = useId();
  const [tab, setTab] = useState<"board" | "files">("board");
  /** Team files reports an unsaved draft here, so leaving the tab asks first instead of dropping it. */
  const filesDirty = useRef(false);
  const choose = (next: "board" | "files") => {
    if (next === tab) return true;
    if (tab === "files" && filesDirty.current && !window.confirm(DISCARD)) return false;
    if (tab === "files") filesDirty.current = false;
    setTab(next);
    return true;
  };
  return <div className="tp">
    <header className="tp-header">
      <h1 className="tp-title">Team</h1>
      <div role="tablist" aria-label="Team" className="tp-tabs">
        {(["board", "files"] as const).map((id) => <button key={id} id={`${tabsId}-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`${tabsId}-panel`} tabIndex={tab === id ? 0 : -1} className="tp-tab"
          onClick={() => choose(id)} onKeyDown={(event) => {
            if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "Home" ? "board" : event.key === "End" ? "files" : tab === "board" ? "files" : "board";
            if (choose(next)) document.getElementById(`${tabsId}-${next}`)?.focus();
          }}>
          {id === "board" ? "Work board" : "Team files"}
        </button>)}
      </div>
    </header>
    <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} className="tp-body">
      {tab === "board" ? <WorkBoard /> : <TeamFiles onDirtyChange={(dirty) => { filesDirty.current = dirty; }} />}
    </div>
  </div>;
}

function WorkBoard() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [items, setItems] = useState<TeamItemView[] | null>(null);
  const [hidden, setHidden] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  // Only the newest answer lands: a slow older read never replaces a newer board.
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    return rpc.call("team_board", null).then((result) => { if (mine !== seq.current) return; setItems(result.items); setHidden(result.hidden ?? {}); setError(null); }, (cause) => { if (mine === seq.current) setError(errorText(cause)); });
  }, [rpc]);
  useEffect(() => { void load(); }, [load]);
  useRealtime("project-bots-changed", load);
  useRealtime("team-board-changed", load);
  if (error) return <p role="alert" className="tp-note tp-error">{error}</p>;
  if (!items) return <p className="tp-note">Loading…</p>;
  return <div className="tp-board">
    {STATUS.map((status) => {
      const rows = items.filter((item) => item.status === status.id);
      if (!rows.length && status.id === "stopped") return null;
      return <section key={status.id} className="tp-group" aria-labelledby={`tp-${status.id}`} data-status={status.id}>
        <h2 id={`tp-${status.id}`} className="tp-group-head"><span className="tp-dot" aria-hidden="true" />{status.label}<span className="tp-count">{rows.length}</span></h2>
        {rows.length ? <ul className="tp-list">{rows.map((item) => <li key={item.id}>
          <TeamRow item={item} onOpen={() => navigate.toThread(item.threadId)}>
            <span className="tp-row-main">
              <span className="tp-row-title"><span className="tp-key">{item.taskKey}</span>{item.title ? <span className="tp-thread" dir="auto" title={item.title}>{item.title}</span> : null}</span>
              <span className="tp-row-detail" dir="auto" title={`${item.label}${item.detail ? ` · ${item.detail}` : ""}${item.prNumber ? ` · PR #${item.prNumber}` : ""}${item.available === false ? " · conversation unavailable" : ""}`}>{item.label}{item.detail ? ` · ${item.detail}` : ""}{item.prNumber ? ` · PR #${item.prNumber}` : ""}{item.available === false ? " · conversation unavailable" : ""}</span>
            </span>
            {item.botName ? <span className="tp-bot" dir="auto" title={item.botName}>{item.botName}</span> : null}
            <time className="tp-time" dateTime={new Date(item.at).toISOString()} title={new Date(item.at).toLocaleString()}>{ago(item.at)}</time>
          </TeamRow>
        </li>)}</ul> : <p className="tp-note tp-quiet">{status.empty}</p>}
        {rows.length && hidden[status.id] ? <p className="tp-note tp-quiet">…and {hidden[status.id]} more</p> : null}
      </section>;
    })}
  </div>;
}

/** A board row: a link to its thread, or plain text when BB could not read the thread. */
function TeamRow({ item, onOpen, children }: { item: TeamItemView; onOpen: () => void; children: React.ReactNode }) {
  const label = `${item.taskKey}${item.title ? `, ${item.title}` : ""}. ${item.label}${item.detail ? `: ${item.detail}` : ""}${item.botName ? `. ${item.botName}` : ""}`;
  if (item.available === false) return <div className="tp-row" data-unavailable="true" aria-label={`${label}. Conversation unavailable`}>{children}</div>;
  return <button type="button" className="tp-row" onClick={onOpen} aria-label={label}>{children}</button>;
}

function TeamFiles({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [folder, setFolder] = useState("");
  const [entries, setEntries] = useState<TeamEntry[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [file, setFile] = useState<TeamFileView | null>(null);
  const [draft, setDraft] = useState("");
  const [conflict, setConflict] = useState<TeamFileView | null | undefined>(undefined);
  const [creating, setCreating] = useState<{ kind: "file" | "folder"; name: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = file !== null && !file.binary && draft !== file.text;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  const list = useCallback((path: string) => rpc.call("team_files_list", { path }).then((result) => { setEntries(result.entries); setTruncated(result.truncated); setFolder(result.path); }, (cause) => setError(errorText(cause))), [rpc]);
  useEffect(() => { void list(""); }, [list]);
  useRealtime("team-files-changed", useCallback(() => { void list(folder); }, [list, folder]));
  const join = (name: string) => folder ? `${folder}/${name}` : name;
  async function run(task: () => Promise<void>) {
    if (pending) return;
    setPending(true); setError(null);
    try { await task(); } catch (cause) { setError(errorText(cause)); } finally { setPending(false); }
  }
  const leave = () => !dirty || window.confirm(DISCARD);
  const openFolder = (path: string) => { if (!leave()) return; setFile(null); setConflict(undefined); void list(path); };
  const openFile = (path: string) => run(async () => { if (!leave()) return; const read = await rpc.call("team_files_read", { path }); setFile(read); setDraft(read.text); setConflict(undefined); });
  const save = (expectedHash: string | null) => run(async () => {
    if (!file) return;
    const result = await rpc.call("team_files_write", { path: file.path, text: draft, expectedHash });
    if (result.status === "saved") { setFile(result.file); setDraft(result.file.text); setConflict(undefined); await list(folder); }
    else setConflict(result.file);
  });
  const create = () => run(async () => {
    if (!creating) return;
    const name = creating.name.trim();
    if (!name) return;
    if (creating.kind === "folder") { await rpc.call("team_files_mkdir", { path: join(name) }); setCreating(null); await list(folder); return; }
    const result = await rpc.call("team_files_write", { path: join(name), text: "", expectedHash: null });
    if (result.status === "conflict") throw new Error(`${name} already exists.`);
    setCreating(null); await list(folder); setFile(result.file); setDraft(result.file.text);
  });
  /** Deletes exactly what the person sees: its kind, and for a file the revision they opened (binary files too). */
  const remove = (entry: { path: string; kind: "file" | "folder" }, hash: string | null) => run(async () => {
    if (!window.confirm(`Delete ${entry.path}? This cannot be undone.`)) return;
    await rpc.call("team_files_delete", { path: entry.path, expectedKind: entry.kind, expectedHash: entry.kind === "file" ? hash : null });
    if (entry.kind === "folder") { await list(entry.path.split("/").slice(0, -1).join("/")); return; }
    if (file?.path === entry.path) setFile(null);
    await list(folder);
  });

  const crumbs = folder ? folder.split("/") : [];
  return <div className="tp-files">
    <div className="tp-files-bar">
      <nav aria-label="Folder" className="tp-crumbs">
        <button type="button" className="tp-crumb" onClick={() => openFolder("")} aria-current={!folder ? "page" : undefined}>Team files</button>
        {crumbs.map((name, index) => <span key={index} className="tp-crumb-wrap"><span aria-hidden="true" className="tp-crumb-sep">/</span>
          <button type="button" className="tp-crumb" title={name} aria-current={index === crumbs.length - 1 ? "page" : undefined} onClick={() => openFolder(crumbs.slice(0, index + 1).join("/"))}>{name}</button></span>)}
      </nav>
      <div className="tp-files-actions">
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCreating({ kind: "folder", name: "" })}>New folder</Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCreating({ kind: "file", name: "" })}>New file</Button>
      </div>
    </div>
    {error ? <p role="alert" className="tp-note tp-error">{error}</p> : null}
    {creating ? <div className="tp-create">
      <Input autoFocus aria-label={creating.kind === "folder" ? "New folder name" : "New file name"} placeholder={creating.kind === "folder" ? "research" : "notes.md"} value={creating.name} maxLength={200} disabled={pending}
        onChange={(event) => setCreating({ ...creating, name: event.target.value })}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void create(); } if (event.key === "Escape") setCreating(null); }} />
      <Button type="button" size="sm" disabled={pending || !creating.name.trim()} onClick={() => void create()}>Create</Button>
      <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCreating(null)}>Cancel</Button>
    </div> : null}
    <div className="tp-files-split">
      <ul className="tp-entries" aria-label={folder ? `Files in ${folder}` : "Team files"}>
        {entries === null ? <li className="tp-note">Loading…</li> : !entries.length ? <li className="tp-note tp-quiet">{folder ? "This folder is empty." : "No team files yet. Files here are shared by everyone on this BB server."}</li>
          : entries.map((entry) => <li key={entry.path}>
            <button type="button" className="tp-entry" aria-current={file?.path === entry.path ? "true" : undefined} onClick={() => entry.kind === "folder" ? openFolder(entry.path) : void openFile(entry.path)}>
              <span className="tp-entry-icon" aria-hidden="true">{entry.kind === "folder" ? "▸" : ""}</span>
              <span className="tp-entry-name" dir="auto" title={entry.name}>{entry.name}{entry.kind === "folder" ? "/" : ""}</span>
              <span className="tp-entry-meta">{entry.kind === "file" ? `${size(entry.bytes)} · ` : ""}{ago(entry.modifiedAt)}</span>
            </button>
          </li>)}
        {truncated ? <li className="tp-note tp-quiet">Showing the first 500.</li> : null}
        {folder && entries && !entries.length ? <li><Button type="button" size="sm" variant="ghost" className="tp-danger" disabled={pending} onClick={() => void remove({ path: folder, kind: "folder" }, null)}>Delete this folder</Button></li> : null}
      </ul>
      {file ? <section className="tp-file" aria-label={file.path}>
        <h2 className="tp-file-title" dir="auto">{file.path.split("/").at(-1)}</h2>
        {conflict !== undefined ? <div className="tp-conflict" role="alert">
          <p>{conflict ? "Not saved: someone changed this file since you opened it." : "Not saved: this file was deleted since you opened it."}</p>
          <div className="tp-conflict-actions">
            {conflict ? <Button type="button" size="sm" variant="ghost" onClick={() => { setFile(conflict); setDraft(conflict.text); setConflict(undefined); }}>Load theirs (discard mine)</Button> : null}
            <Button type="button" size="sm" onClick={() => void save(conflict ? conflict.hash : null)} disabled={pending}>Overwrite with mine</Button>
          </div>
        </div> : null}
        {file.binary ? <p className="tp-note">This file is binary or larger than 256 KB, so it is not shown here.</p>
          : <textarea aria-label={`${file.path} text`} className="tp-textarea" value={draft} disabled={pending} spellCheck={false} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => event.stopPropagation()} />}
        <div className="tp-file-foot">
          <p className="tp-note tp-quiet">{size(file.bytes)} · changed {changedAgo(file.modifiedAt)}</p>
          <div className="tp-files-actions">
            <Button type="button" size="sm" variant="ghost" className="tp-danger" disabled={pending || dirty} onClick={() => void remove({ path: file.path, kind: "file" }, file.hash)}>Delete</Button>
            {!file.binary ? <>
              <Button type="button" size="sm" variant="ghost" disabled={pending || !dirty} onClick={() => setDraft(file.text)}>Revert</Button>
              <Button type="button" size="sm" disabled={pending || !dirty || conflict !== undefined} onClick={() => void save(file.hash)}>Save</Button>
            </> : null}
          </div>
        </div>
      </section> : null}
    </div>
  </div>;
}
