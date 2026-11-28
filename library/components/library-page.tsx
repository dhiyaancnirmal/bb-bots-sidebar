import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { ArrowUpDown, ChevronDown,ChevronRight, Folder, LayoutDashboard, LayoutGrid, List, ListTree, MessageSquare, Search } from "lucide-react";
import type { LibraryIndex, LibraryThread } from "@/contract";
import { Button, MenuContent, MenuItem, MenuRoot, MenuTrigger, SchemeContext } from "@/components/ui";
import { FileList, FileListStatus, FileNoMatches, FileRowMenu, FileSelectionMark, FileTypeFilters, FileVisual, isSelectClick, type FileAction, type FileSelection } from "@/components/file-list";
import { BotAvatar, FolderTree } from "@/components/folder-tree";
import { FolderTiles } from "@/components/folder-tiles";
import { SelectionPill, type PillStep } from "@/components/selection-pill";
import { fileBadge, fileTone, isImageName, type FileTypeFilter } from "@/lib/classify";
import {
  ALL_FILES, BOTS_SECTION, PROJECTS_SECTION, RECENT_FILES, botKey, buildTree, cardThreads, countFiles, projectKey, sameLocation, scopeFiles, type LibraryLocation,
} from "@/lib/locations";
import { attachMosaic } from "@/lib/mosaic";
import { createMarquee, type MarqueeBox } from "@/lib/marquee";
import { FILE_SORTS, fileTypeCounts, groupFilesByDay, queryFiles, type FileSort, type ViewFile } from "@/lib/query";
import { viewFiles } from "@/lib/view";
import { encodePath } from "@/lib/scan";

export type LibraryView = "mosaic" | "grid" | "list";

export interface LibraryActions {
  open: (file: ViewFile) => void;
  openThread: (threadId: string) => void;
  copyPath: (file: ViewFile) => Promise<void> | void;
  /** Save copies of the files. Resolves with how many failed; reports progress as it goes. */
  save: (files: readonly ViewFile[], onProgress: (done: number) => void) => Promise<number>;
  /** A temporary URL base for a thread's storage, or null when the machine is unreachable. */
  previewBase: (threadId: string) => Promise<string | null>;
}

export interface LibraryPageProps {
  index: LibraryIndex | null;
  error?: string | null;
  onRetry?: () => void;
  actions: LibraryActions;
  scheme: "dark" | "light";
  compact: boolean;
  now?: Date;
  initialLocation?: LibraryLocation;
  initialView?: LibraryView;
}

interface Selection { ids: ReadonlySet<string>; anchor: string | null }

const isPicture = (file: ViewFile) => isImageName(file.name);
const SECTIONS = new Set([BOTS_SECTION, PROJECTS_SECTION]);

function locationLabel(at: LibraryLocation, index: LibraryIndex): { title: string; parent?: { label: string; at: LibraryLocation } } {
  if (at.kind === "all") return { title: "All files" };
  if (at.kind === "recent") return { title: "Recent" };
  if (at.kind === "bot") return { title: index.bots.find((bot) => bot.id === at.botId)?.name ?? "Bot" };
  if (at.kind === "project") return { title: index.projects.find((project) => project.id === at.projectId)?.name ?? "Project" };
  const thread = index.threads.find((entry) => entry.id === at.threadId);
  const parent: LibraryLocation | null = at.via === "bot" && thread?.botId ? { kind: "bot", botId: thread.botId } : thread?.projectId ? { kind: "project", projectId: thread.projectId } : null;
  return { title: thread?.title ?? "Thread", ...(parent ? { parent: { label: locationLabel(parent, index).title, at: parent } } : {}) };
}

export function LibraryPage({ index, error, onRetry, actions, scheme, compact, now: nowProp, initialLocation, initialView }: LibraryPageProps) {
  const now = nowProp ?? new Date();
  const [search, setSearch] = useState("");
  const [type, setType] = useState<FileTypeFilter>("all");
  const [sort, setSort] = useState<FileSort>("newest");
  const [view, setView] = useState<LibraryView>(initialView ?? "mosaic");
  const [location, setLocation] = useState<LibraryLocation>(initialLocation ?? ALL_FILES);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [step, setStep] = useState<PillStep>({ kind: "actions" });
  const [box, setBox] = useState<MarqueeBox | null>(null);
  const [previews, setPreviews] = useState<Record<string, string | null>>({});
  const pageRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLUListElement | null>(null);

  const threads = index?.threads ?? [];
  const bots = index?.bots ?? [];
  const files = useMemo(() => (index ? viewFiles(index) : []), [index]);
  const tree = useMemo(() => buildTree(threads, bots, index?.projects ?? [], files), [threads, bots, index, files]);
  const counts = useMemo(() => countFiles(files, threads, now), [files, threads, now]);
  const threadById = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads]);
  const botById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const botNameOf = useCallback((file: ViewFile) => { const id = threadById.get(file.threadId)?.botId; return id ? botById.get(id)?.name ?? null : null; }, [threadById, botById]);

  // A location whose thread, bot or project has vanished falls back to All files.
  const place: LibraryLocation = useMemo(() => {
    if (!index) return ALL_FILES;
    if (location.kind === "bot" && !tree.bots.some((entry) => entry.item.id === location.botId)) return ALL_FILES;
    if (location.kind === "project" && !tree.projects.some((entry) => entry.item.id === location.projectId)) return ALL_FILES;
    if (location.kind === "thread" && !threadById.has(location.threadId)) return ALL_FILES;
    return location;
  }, [index, location, tree, threadById]);

  const scope = useMemo(() => scopeFiles(place, files, threads, now), [place, files, threads, now]);
  const searched = useMemo(() => queryFiles(scope, { search, type: "all", sort }), [scope, search, sort]);
  const shown = useMemo(() => queryFiles(scope, { search, type, sort }), [scope, search, type, sort]);
  const typeCounts = useMemo(() => fileTypeCounts(searched), [searched]);
  const filtered = search.trim() !== "" || type !== "all";

  const isCollapsed = (key: string) => !(open[key] ?? SECTIONS.has(key));
  const setBranchOpen = (key: string, next: boolean) => setOpen((current) => ({ ...current, [key]: next }));

  const selecting = selection !== null;
  const busy = step.kind === "working";
  const selected = useMemo(() => (selection ? shown.filter((file) => selection.ids.has(file.id)) : []), [selection, shown]);
  const pillOpen = selected.length > 0 || step.kind !== "actions";
  const isSelected = (file: ViewFile) => selection?.ids.has(file.id) === true;

  const clearFilters = () => { setSearch(""); setType("all"); };
  const go = useCallback((next: LibraryLocation) => {
    if (busy) return;
    if (next.kind === "bot") setOpen((current) => ({ ...current, [botKey(next.botId)]: true }));
    if (next.kind === "project") setOpen((current) => ({ ...current, [projectKey(next.projectId)]: true }));
    if (next.kind === "thread") {
      const thread = threadById.get(next.threadId);
      const key = next.via === "bot" && thread?.botId ? botKey(thread.botId) : thread?.projectId ? projectKey(thread.projectId) : null;
      if (key) setOpen((current) => ({ ...current, [key]: true }));
    }
    setLocation(next);
    setSearch("");
    setType("all");
    setStep({ kind: "actions" });
    setSelection(null);
  }, [busy, threadById]);

  const toggle = useCallback((file: ViewFile, event: MouseEvent) => {
    if (busy) return;
    const shift = event.shiftKey;
    setSelection((before) => {
      const current = before ?? { ids: new Set<string>(), anchor: null };
      const ids = new Set(current.ids);
      const from = current.anchor ? shown.findIndex((candidate) => candidate.id === current.anchor) : -1;
      const to = shown.indexOf(file);
      if (shift && from >= 0 && to >= 0) {
        for (const candidate of shown.slice(Math.min(from, to), Math.max(from, to) + 1)) ids.add(candidate.id);
        return { ids, anchor: current.anchor };
      }
      if (ids.has(file.id)) ids.delete(file.id);
      else ids.add(file.id);
      return { ids, anchor: file.id };
    });
  }, [busy, shown]);

  const allSelected = shown.length > 0 && selected.length === shown.length;
  const toggleAll = () => {
    const ids = new Set(selection?.ids);
    for (const file of shown) { if (allSelected) ids.delete(file.id); else ids.add(file.id); }
    setSelection({ ids, anchor: null });
  };
  const stopSelecting = useCallback(() => { if (busy) return; setStep({ kind: "actions" }); setSelection(null); }, [busy]);

  useEffect(() => {
    if (!selecting) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) stopSelecting(); };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selecting, stopSelecting]);

  // Marquee: the controller outlives renders and reads the latest state through a ref.
  const live = useRef({ enabled: true, before: null as Selection | null, base: new Set<string>(), selection: null as Selection | null, shownIds: new Set<string>() });
  live.current.enabled = !busy && shown.length > 0;
  live.current.selection = selection;
  live.current.shownIds = new Set(shown.map((file) => file.id));
  const marquee = useMemo(() => createMarquee({
    enabled: () => live.current.enabled,
    onStart: (additive) => { live.current.before = live.current.selection; live.current.base = additive ? new Set(live.current.selection?.ids) : new Set(); },
    onChange: (hits) => {
      const ids = new Set(live.current.base);
      for (const id of hits) if (live.current.shownIds.has(id)) ids.add(id);
      setSelection((current) => {
        if (current && current.ids.size === ids.size && [...ids].every((id) => current.ids.has(id))) return current;
        return ids.size === 0 && live.current.before === null ? null : { ids, anchor: live.current.before?.anchor ?? null };
      });
    },
    onCancel: () => setSelection(live.current.before),
    onBox: setBox,
  }), []);
  useEffect(() => () => marquee.dispose(), [marquee]);
  const attachPage = useCallback((element: HTMLDivElement | null) => { pageRef.current = element; marquee.attach(element); }, [marquee]);

  const gridView = view !== "list" && shown.length > 0;
  useEffect(() => (gridRef.current && view === "mosaic" ? attachMosaic(gridRef.current) : undefined), [view, gridView, shown.length, place]);

  // Thumbnails: ask once per thread that has a visible image.
  const wantedThreads = useMemo(() => [...new Set(shown.filter(isPicture).map((file) => file.threadId))], [shown]);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const threadId of wantedThreads) {
      if (asked.current.has(threadId)) continue;
      asked.current.add(threadId);
      void actions.previewBase(threadId).then((base) => setPreviews((current) => ({ ...current, [threadId]: base })), () => setPreviews((current) => ({ ...current, [threadId]: null })));
    }
  }, [wantedThreads, actions]);
  const pictureUrl = useCallback((file: ViewFile) => { const base = previews[file.threadId]; return base ? `${base.replace(/\/$/u, "")}/${encodePath(file.path)}` : null; }, [previews]);

  const act = (file: ViewFile, action: FileAction) => {
    if (action === "open") actions.open(file);
    else if (action === "thread") actions.openThread(file.threadId);
    else if (action === "copy-path") void actions.copyPath(file);
    else void actions.save([file], () => undefined);
  };
  const activate = (file: ViewFile, event: MouseEvent) => {
    if (selecting || isSelectClick(event)) toggle(file, event);
    else actions.open(file);
  };
  const save = async () => {
    const targets = selected;
    if (targets.length === 0) return;
    setStep({ kind: "working", done: 0, total: targets.length });
    try { await actions.save(targets, (done) => setStep({ kind: "working", done, total: targets.length })); } catch { /* the action reports its own failures */ }
    setStep({ kind: "actions" });
  };

  const listSelection: FileSelection = { active: selecting, isSelected, onToggle: toggle };
  const head = index ? locationLabel(place, index) : { title: "Library" };
  const peek = useCallback((threadId: string) => files.filter((file) => file.threadId === threadId).sort((a, b) => b.createdAt - a.createdAt).slice(0, 3), [files]);
  const cards = useMemo(() => (index ? cardThreads(place, tree, threads, files) : []), [index, place, tree, threads, files]);
  const visibleCards = useMemo(() => { const q = search.trim().toLocaleLowerCase(); return q ? cards.filter((thread) => thread.title.toLocaleLowerCase().includes(q)) : cards; }, [cards, search]);
  const summary = useMemo(() => ({ count: shown.length, bytes: shown.reduce((sum, file) => sum + (file.size ?? 0), 0), unknown: shown.filter((file) => file.size === null).length }), [shown]);
  const tileSource = (file: ViewFile) => file.threadTitle;
  const loading = index === null && !error;
  const scanningEmpty = index !== null && index.files.length === 0 && index.scanning;

  const viewButtons = (
    <fieldset className="library-views" aria-label="View" hidden={selecting}>
      {([["mosaic", "Mosaic", LayoutDashboard], ["grid", "Grid", LayoutGrid], ["list", "List", List]] as const).map(([name, label, Icon]) => (
        <Button key={name} variant="ghost" size="icon-sm" aria-label={label} aria-pressed={view === name ? "true" : "false"} onClick={() => setView(name)}><Icon aria-hidden="true" /></Button>
      ))}
    </fieldset>
  );
  const sortMenu = (
    <MenuRoot>
      <MenuTrigger asChild>
        <button type="button" className="ui-select-trigger library-sort" data-size="sm" aria-label="Sort files" hidden={selecting}>
          <ArrowUpDown className="library-sort-icon" aria-hidden="true" width={14} height={14} />
          <span className="library-sort-label">{FILE_SORTS.find((entry) => entry.value === sort)?.label}</span>
          <ChevronDown className="library-sort-chevron" aria-hidden="true" width={14} height={14} />
        </button>
      </MenuTrigger>
      <MenuContent align="end">
        {FILE_SORTS.map((entry) => <MenuItem key={entry.value} onSelect={() => setSort(entry.value)}>{entry.label}</MenuItem>)}
      </MenuContent>
    </MenuRoot>
  );
  const selectButtons = selecting ? (
    <>
      <Button variant="ghost" size="sm" disabled={shown.length === 0 || busy} onClick={toggleAll}>{allSelected ? "Deselect all" : "Select all"}</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={stopSelecting}>Done</Button>
    </>
  ) : shown.length > 0 ? (
    <Button variant="ghost" size="sm" onClick={() => setSelection({ ids: new Set(), anchor: null })}>Select</Button>
  ) : null;

  const places = (
    <MenuRoot>
      <MenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Browse the library" className="library-browse"><ListTree aria-hidden="true" /></Button>
      </MenuTrigger>
      <MenuContent align="start">
        <MenuItem onSelect={() => go(ALL_FILES)}>All files</MenuItem>
        <MenuItem onSelect={() => go(RECENT_FILES)}>Recent</MenuItem>
        {tree.bots.map(({ item: bot, count }) => <MenuItem key={bot.id} onSelect={() => go({ kind: "bot", botId: bot.id })}><BotAvatar bot={bot} className="library-row-avatar" />{bot.name}<span className="library-menu-end">{count}</span></MenuItem>)}
        {tree.projects.map(({ item: project, count }) => <MenuItem key={project.id} onSelect={() => go({ kind: "project", projectId: project.id })}><Folder aria-hidden="true" />{project.name}<span className="library-menu-end">{count}</span></MenuItem>)}
      </MenuContent>
    </MenuRoot>
  );

  const frame = (
    <div className="library-frame" data-pill={pillOpen ? "" : undefined}>
      <div className="library-page" data-library-here ref={attachPage}>
        <FileListStatus loading={loading} error={error ?? null} onRetry={onRetry} empty={index !== null && index.files.length === 0}
          emptyTitle={scanningEmpty ? "Looking through thread storage" : undefined}
          emptyDescription={scanningEmpty ? "Files your agents wrote show up here as each machine answers." : undefined}>
          <FolderTiles threads={visibleCards} peek={peek} botOf={(thread: LibraryThread) => (thread.botId ? botById.get(thread.botId) : undefined)} pictureUrl={pictureUrl} onGo={(thread) => go({ kind: "thread", threadId: thread.id, via: place.kind === "bot" ? "bot" : "project" })} />
          {scope.length > 0 ? <FileTypeFilters counts={typeCounts} value={type} onChange={setType} /> : null}
          {shown.length === 0 ? (
            visibleCards.length === 0 ? (scope.length === 0 ? <div className="file-list-message"><p className="file-list-message-title">No files here</p></div> : <FileNoMatches filtered={filtered} onClear={clearFilters} />) : null
          ) : view === "list" ? (
            <FileList label={head.title} groups={groupFilesByDay(shown, now).map((group) => (sort === "newest" ? group : { ...group, label: "" })).reduce<ReturnType<typeof groupFilesByDay>>((merged, group) => (sort === "newest" ? [...merged, group] : [{ key: "all", label: "", files: [...(merged[0]?.files ?? []), ...group.files] }]), [])}
              summary={summary} botNameOf={botNameOf} pictureUrl={pictureUrl} selection={listSelection} onPreview={(file) => actions.open(file)} onAction={act} />
          ) : (
            <ul ref={gridRef} className="library-grid" data-layout={view}>
              {shown.map((file) => (
                <li key={file.id} className="library-tile" data-kind={isPicture(file) && pictureUrl(file) ? "image" : "file"} data-selected={isSelected(file) ? "true" : undefined} data-file-id={file.id}>
                  {view === "grid" ? (
                    <Button variant="ghost" className="library-folder-tile-main" aria-pressed={selecting ? (isSelected(file) ? "true" : "false") : undefined} onClick={(event) => activate(file, event)}>
                      <span className="library-folder-tile-thumb">
                        {isPicture(file) && pictureUrl(file) ? <img src={pictureUrl(file) ?? ""} alt="" loading="lazy" draggable={false} /> : <span className="files-file-visual" data-file-tone={fileTone(file.name)} aria-hidden="true">{fileBadge(file.name)}</span>}
                      </span>
                      <span className="library-folder-tile-name library-truncate">{file.name}</span>
                      <span className="library-folder-tile-source"><span className="library-truncate">{tileSource(file)}</span></span>
                    </Button>
                  ) : isPicture(file) && pictureUrl(file) ? (
                    <Button variant="ghost" className="library-picture" aria-label={file.name} aria-pressed={selecting ? (isSelected(file) ? "true" : "false") : undefined} onClick={(event) => activate(file, event)}>
                      <img src={pictureUrl(file) ?? ""} alt="" loading="lazy" draggable={false} />
                    </Button>
                  ) : (
                    <Button variant="ghost" className="library-file-card" aria-pressed={selecting ? (isSelected(file) ? "true" : "false") : undefined} onClick={(event) => activate(file, event)}>
                      <span className="library-file-name">
                        <FileVisual file={file} pictureUrl={() => null} />
                        <span className="library-truncate">{file.name}</span>
                      </span>
                      <span className="library-file-source"><span className="library-truncate">{tileSource(file)}</span></span>
                    </Button>
                  )}
                  {selecting ? <FileSelectionMark selected={isSelected(file)} className="library-tile-mark" /> : <FileRowMenu file={file} className="library-tile-menu" onAction={(action) => act(file, action)} />}
                </li>
              ))}
            </ul>
          )}
          {index && (index.pendingDetails > 0 || index.scanning) ? <p className="file-list-summary" role="status">{index.scanning ? "Looking for new files…" : `Reading details of ${index.pendingDetails} files…`}</p> : null}
          {index && index.warnings.length > 0 ? <ul className="library-notes" aria-label="Notes">{index.warnings.map((warning) => <li key={warning} className="file-list-summary">{warning}</li>)}</ul> : null}
        </FileListStatus>
        {box ? <div className="library-marquee" style={{ left: box.left, top: box.top, width: box.width, height: box.height }} aria-hidden="true" /> : null}
      </div>
      <SelectionPill open={pillOpen} step={step} count={selected.length} saveCount={selected.length} onSave={() => void save()} />
    </div>
  );

  return (
    <SchemeContext.Provider value={scheme}>
      <div className="library-root" data-scheme={scheme} data-compact={compact ? "" : undefined} data-bb-plugin-root="" data-bb-plugin="library">
        <div className="library-shell">
          <header className="library-path-head">
            <div className="library-path">
              {compact ? places : null}
              {"parent" in head && head.parent ? (
                <>
                  <Button variant="ghost" size="sm" className="library-crumb" onClick={() => go(head.parent!.at)}><span className="library-truncate" dir="auto">{head.parent.label}</span></Button>
                  <ChevronRight className="library-path-rule" aria-hidden="true" />
                </>
              ) : null}
              <h2 className="library-path-current">
                {place.kind === "bot" ? <BotAvatar bot={botById.get(place.botId) ?? { name: "?", color: "#888888" }} className="library-path-avatar" /> : null}
                {place.kind === "project" ? <Folder aria-hidden="true" /> : null}
                {place.kind === "thread" ? <MessageSquare aria-hidden="true" /> : null}
                <span className="library-truncate" dir="auto">{head.title}</span>
              </h2>
            </div>
            <div className="library-path-tools">{sortMenu}{viewButtons}{selectButtons}</div>
          </header>
          {compact ? (
            <div className="library-compact-search">
              <label className="library-side-field"><Search aria-hidden="true" /><input type="search" className="ui-input" aria-label="Search library" placeholder="Search library" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            </div>
          ) : (
            <FolderTree tree={tree} counts={counts} place={place} search={search} isCollapsed={isCollapsed} onSearch={setSearch} onGo={go} onOpenChange={setBranchOpen} />
          )}
          {frame}
        </div>
      </div>
    </SchemeContext.Provider>
  );
}

export { sameLocation };
