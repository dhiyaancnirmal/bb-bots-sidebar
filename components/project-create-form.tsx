import { useEffect, useRef, useState } from "react";
import type { ProjectCreateInput } from "../contract";
import { failure, useAction } from "../hooks/use-action";
import { Button } from "./ui/button";
import { MachineSelect } from "./machine-select";
import { Input } from "./ui/input";

export type ProjectChoice = { id: string; name: string };
export type ProjectHost = { id: string; name: string; connected: boolean };
export type ProjectDirectory = { directory: string; parent: string | null; entries: { name: string; path: string }[]; truncated: boolean };
export type ProjectCreationActions = {
  onCreateProject: (input: ProjectCreateInput) => Promise<ProjectChoice>;
  onBrowseProjects: (input: { hostId: string; path?: string }) => Promise<ProjectDirectory>;
};

/** The folder browser: closed (the form shows), reading a folder, or showing the last folder read. */
type Browser = "closed" | "loading" | "ready";

/** A new work project: name, machine and folder, with a folder browser on that machine. `forBot` words it for the bot editor. */
export function ProjectCreateForm({ hosts, defaultHostId, defaultName = "", onCreateProject, onBrowseProjects, onCreated, onCancel, onBusyChange, forBot = false }: ProjectCreationActions & {
  hosts: ProjectHost[]; defaultHostId?: string; defaultName?: string; onCreated: (project: ProjectChoice) => void; onCancel: () => void; onBusyChange: (busy: boolean) => void; forBot?: boolean;
}) {
  const preferredHost = hosts.find((host) => host.id === defaultHostId && host.connected) ?? hosts.find((host) => host.connected);
  const [hostId, setHostId] = useState(preferredHost?.id ?? "");
  const [name, setName] = useState(defaultName);
  const [path, setPath] = useState("");
  const [browser, setBrowser] = useState<Browser>("closed");
  const [directory, setDirectory] = useState<ProjectDirectory | null>(null);
  const create = useAction();
  const { setError } = create;
  // A new request id whenever the input changes, so a retry of the same input is idempotent on the server.
  const requestId = useRef(crypto.randomUUID());
  const browseSequence = useRef(0);
  const online = hosts.some((host) => host.id === hostId && host.connected);
  const loading = browser === "loading";
  useEffect(() => () => { browseSequence.current++; }, []);
  useEffect(() => { if (hostId === "" && preferredHost !== undefined) { setHostId(preferredHost.id); requestId.current = crypto.randomUUID(); } }, [hostId, preferredHost]);
  function changed() { requestId.current = crypto.randomUUID(); setError(null); }
  async function browse(nextPath?: string) {
    const sequence = ++browseSequence.current;
    setBrowser("loading"); setError(null);
    try {
      const value = await onBrowseProjects({ hostId, ...(nextPath !== undefined && nextPath !== "" ? { path: nextPath } : {}) });
      if (browseSequence.current === sequence) setDirectory(value);
    } catch (cause) { if (browseSequence.current === sequence) setError(failure(cause)); }
    finally { if (browseSequence.current === sequence) setBrowser("ready"); }
  }
  function closeBrowser() { browseSequence.current++; setBrowser("closed"); setError(null); }
  const ready = name.trim() !== "" && path.trim() !== "" && online;
  return <div className="project-create-form obf-project-form" onKeyDown={(event) => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); event.stopPropagation(); } }}>
    {browser !== "closed" ? <>
      <div className="obf-browser-bar"><span className="obf-label">Choose a folder</span><Button type="button" size="sm" variant="ghost" onClick={closeBrowser}>Back to project</Button></div>
      <div className="obf-browser-nav"><Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void browse()}>Home</Button><Button type="button" size="sm" variant="ghost" disabled={loading || (directory?.parent ?? "") === ""} onClick={() => void browse(directory?.parent ?? undefined)}>Up</Button><span className="obf-browser-path" title={directory?.directory}>{directory?.directory ?? "Select a folder"}</span></div>
      <div className="obf-folder-list" aria-label="Folders">
        {loading ? <p role="status" className="p-2 text-sm text-muted-foreground">Loading folders…</p> : directory?.entries.map((entry) => <button key={entry.path} type="button" className="obf-folder-row" title={entry.path} onClick={() => void browse(entry.path)}>{entry.name}</button>)}
        {!loading && directory?.entries.length === 0 ? <p className="p-2 text-sm text-muted-foreground">No subfolders</p> : null}
      </div>
      {directory?.truncated === true ? <p className="obf-hint">First 200 folders shown. You can also enter a path directly.</p> : null}
      <div className="obf-inline-row obf-project-actions justify-end"><Button type="button" disabled={loading || !directory || create.error !== null} onClick={() => { if (directory) { changed(); setPath(directory.directory); closeBrowser(); } }}>Use this folder</Button></div>
    </> : <>
      <div className="obf-two-column">
        <label className="obf-field"><span className="obf-label">Project name</span><Input autoFocus value={name} maxLength={120} disabled={create.pending} onChange={(event) => { changed(); setName(event.target.value); }} placeholder="My project" /></label>
        <MachineSelect label="Project machine" hosts={hosts} value={hostId} connectedOnly disabled={create.pending} onValueChange={(value) => { changed(); browseSequence.current++; setDirectory(null); setPath(""); setHostId(value); }} />
      </div>
      <div className="obf-field">
        <span className="obf-label">Project folder</span>
        <div className="obf-path-row"><Input aria-label="Project folder" maxLength={4096} value={path} disabled={create.pending} onChange={(event) => { changed(); setPath(event.target.value); }} placeholder="~/projects/my-project" /><Button type="button" size="sm" variant="outline" disabled={create.pending || !online} onClick={() => void browse(path.trim() === "" ? undefined : path.trim())}>Browse…</Button></div>
      </div>
      <p className="obf-hint">Missing folders are created; existing files stay untouched.{forBot ? " Creates the project now; save the bot to make it owner. The project remains if you cancel the bot." : ""}</p>
      {!online ? <p role="status" className="obf-hint">Connect a machine to create a project.</p> : null}
      <div className="obf-inline-row obf-project-actions justify-end"><Button type="button" variant="ghost" disabled={create.pending} onClick={onCancel}>{forBot ? "Cancel project" : "Cancel"}</Button><Button type="button" disabled={create.pending || !ready} onClick={() => {
        if (ready) void create.run(async () => {
          onBusyChange(true);
          try { onCreated(await onCreateProject({ requestId: requestId.current, name: name.trim(), hostId, path: path.trim() })); }
          finally { onBusyChange(false); }
        });
      }}>{create.pending ? "Creating…" : "Create project"}</Button></div>
    </>}
    {create.error !== null ? <p role="alert" className="obf-error">{create.error}</p> : null}
  </div>;
}
