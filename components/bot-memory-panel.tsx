// The Memory panel (Wave 5): a bot's MEMORY.md, topics, archive, work logs and conversation notes, with a live
// budget gauge, conflict-safe saves and the journal's undo and restore. Opened from the bot menu's
// "Memory & journal…". The server checks every save against the hash read here (lib/memory/panel.ts); when the bot
// wrote first, nothing is lost: the bot's text and the person's draft are both on screen until one is chosen.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { experimental_Diff as Diff, useRealtime, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, MemoryJournalView, MemoryOverview, MemoryPanelDoc, MemorySave, rpcContract } from "../contract";
import { unifiedDiff } from "../lib/memory/diff";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import "../memory-panel.css";

/** sha256 of the empty string: the hash a file that does not exist yet has. */
export const EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ARCHIVE = "memory/archive.md";
const TOPIC_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,196}$/u;
const lineCount = (text: string) => text ? text.replace(/\n$/, "").split("\n").length : 0;

export type GaugeTone = "calm" | "near" | "over";
/** How full a file with a load budget is: the larger of its line and character share. Amber from 80%. */
export function memoryGauge(text: string, maxLines: number, maxChars: number) {
  const lines = lineCount(text);
  const chars = text.length;
  const share = Math.max(lines / maxLines, chars / maxChars);
  const tone: GaugeTone = share > 1 ? "over" : share >= 0.8 ? "near" : "calm";
  return { lines, chars, share, tone, overLines: Math.max(0, lines - maxLines), overChars: Math.max(0, chars - maxChars) };
}

function when(at: number) {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 60) return "just now";
  const units: [Intl.RelativeTimeFormatUnit, number][] = [["minute", 60], ["hour", 3600], ["day", 86400]];
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (let index = units.length - 1; index >= 0; index--) {
    const [unit, size] = units[index]!;
    if (seconds >= size) return format.format(-Math.floor(seconds / size), unit);
  }
  return format.format(-Math.floor(seconds / 60), "minute");
}
const ACTOR: Record<MemoryJournalView["actor"], string> = { bot: "Bot", person: "You", import: "Import" };
const VIA: Record<string, string> = { memory_update: "memory_update", memory_log: "work log", editor: "editor", undo: "undo", restore: "restore", disk: "outside change", migration: "migration", bot_update_state: "bot_update_state", state_update: "state", cli: "CLI" };
function fileLabel(path: string) {
  if (path === "MEMORY.md") return "MEMORY.md";
  if (path === ARCHIVE) return "Archive";
  if (path.startsWith("memory/log/")) return `Log ${path.slice("memory/log/".length, -3)}`;
  if (path.startsWith("memory/threads/")) return "Conversation note";
  return path.slice("memory/".length);
}
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** The panel in a side drawer. */
export function BotMemoryDialog({ bot, onClose, onOpenThread }: { bot: BotMetadata; onClose: () => void; onOpenThread?: (threadId: string) => void }) {
  const dirty = useRef(false);
  const close = () => { if (!dirty.current || window.confirm("Discard your unsaved memory edits?")) onClose(); };
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent placement="end" className="bot-editor-dialog obf-editor bmp-dialog flex max-h-[calc(100dvh-48px)] flex-col gap-0 overflow-hidden p-0">
      <DialogHeader className="obf-editor-header">
        <DialogTitle>Memory & journal</DialogTitle>
        <DialogDescription>{bot.name}’s memory files, and every change to them.</DialogDescription>
      </DialogHeader>
      <BotMemoryPanel botId={bot.id} onDirtyChange={(value) => { dirty.current = value; }} onOpenThread={onOpenThread} />
    </DialogContent>
  </Dialog>;
}

type Remote = { doc: MemoryPanelDoc; reason: "saving" | "live" };

export function BotMemoryPanel({ botId, onDirtyChange, onOpenThread }: { botId: string; onDirtyChange?: (dirty: boolean) => void; onOpenThread?: (threadId: string) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const tabsId = useId();
  const [tab, setTab] = useState<"files" | "journal">("files");
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [path, setPath] = useState("MEMORY.md");
  const [doc, setDoc] = useState<MemoryPanelDoc | null>(null);
  const [draft, setDraft] = useState("");
  /** The file as the bot left it, when that differs from what the draft was based on. */
  const [remote, setRemote] = useState<Remote | null>(null);
  /** A draft kept aside after "Load the bot's version", so no keystroke is lost. */
  const [keptDraft, setKeptDraft] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [topicDraft, setTopicDraft] = useState<string | null>(null);
  const [journal, setJournal] = useState<{ entries: MemoryJournalView[]; liveHashes: Record<string, string | null> } | null>(null);
  const [journalScope, setJournalScope] = useState<"file" | "all">("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [threadTitles, setThreadTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const dirty = doc !== null && doc.editable && draft !== doc.text;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  // The latest values for the realtime handler, which outlives renders.
  const live = useRef({ path, doc, dirty, draft });
  live.current = { path, doc, dirty, draft };

  /**
   * Answers arrive out of order. Every read or save of the open file takes the next number; an answer lands only when
   * it is for the file chosen now and no newer answer has landed, so a slow read of file A never fills file B's editor
   * and an older read never replaces a newer save. The overview and the journal keep only their newest answer.
   */
  const wantPath = useRef("MEMORY.md");
  const fileSeq = useRef(0);
  const appliedSeq = useRef(0);
  const overviewSeq = useRef(0);
  const journalSeq = useRef(0);
  const begin = (forPath: string) => { const mine = ++fileSeq.current; return () => mine > appliedSeq.current && wantPath.current === forPath ? ((appliedSeq.current = mine), true) : false; };

  const loadOverview = useCallback(() => {
    const mine = ++overviewSeq.current;
    return rpc.call("memory_overview", { botId }).then((next) => { if (mine === overviewSeq.current) setOverview(next); }, (cause) => { if (mine === overviewSeq.current) setError(errorText(cause)); });
  }, [rpc, botId]);
  const loadJournal = useCallback(() => {
    const mine = ++journalSeq.current;
    return rpc.call("memory_journal_list", { botId, ...(journalScope === "file" ? { path: live.current.path } : {}), limit: 100 })
      .then((next) => { if (mine === journalSeq.current) setJournal(next); }, (cause) => { if (mine === journalSeq.current) setError(errorText(cause)); });
  }, [rpc, botId, journalScope]);
  const open = useCallback(async (next: string) => {
    wantPath.current = next;
    const current = begin(next);
    setError(null); setRemote(null); setKeptDraft(null); setComparing(false);
    // Another file: the old text leaves the editor now, so it never shows (or saves) under the new name.
    if (next !== live.current.path) { setPath(next); setDoc(null); setDraft(""); }
    try {
      const read = await rpc.call("memory_file_read", { botId, path: next });
      if (!current()) return;
      setPath(next); setDoc(read); setDraft(read.text);
    } catch (cause) { if (wantPath.current === next) setError(errorText(cause)); }
  }, [rpc, botId]);
  useEffect(() => { void loadOverview(); void open("MEMORY.md"); }, [loadOverview, open]);
  useEffect(() => { if (tab === "journal") void loadJournal(); }, [tab, loadJournal]);

  // A bot write anywhere publishes this; a changed open file reloads when untouched, or raises the banner when not.
  useRealtime("project-bots-changed", useCallback(() => {
    void loadOverview();
    if (tab === "journal") void loadJournal();
    const current = live.current;
    if (!current.doc || wantPath.current !== current.path) return;
    const landing = begin(current.path);
    rpc.call("memory_file_read", { botId, path: current.path }).then((read) => {
      const now = live.current;
      if (now.path !== current.path || !now.doc || read.hash === now.doc.hash) return;
      if (!landing()) return;
      if (!now.dirty) { setDoc(read); setDraft(read.text); return; }
      setRemote((existing) => existing?.doc.hash === read.hash ? existing : { doc: read, reason: "live" });
    }, () => { /* the next change or save reports it */ });
  }, [rpc, botId, tab, loadOverview, loadJournal]));

  // Conversation notes show their conversation's title.
  const threadIds = useMemo(() => overview?.threads.map((note) => note.threadId) ?? [], [overview]);
  useEffect(() => {
    let cancelled = false;
    void Promise.all(threadIds.map((threadId) => sdk.threads.get({ threadId }).then((thread) => [threadId, thread.title || thread.titleFallback || "Untitled conversation"] as const, () => [threadId, "Deleted conversation"] as const)))
      .then((entries) => { if (!cancelled) setThreadTitles(new Map(entries)); });
    return () => { cancelled = true; };
  }, [sdk, threadIds]);

  function choose(next: string) {
    if (next === path) return;
    if (dirty && !window.confirm("Discard your unsaved edits to this file?")) return;
    void open(next);
  }
  /** A save's answer, applied only when it is still the newest answer for the file on screen. */
  function settle(result: MemorySave, landing: () => boolean, message: Remote["reason"] = "saving") {
    if (!landing()) return result.status === "saved";
    if (result.status === "saved") {
      setDoc(result.doc); setDraft(result.doc.text); setRemote(null); setKeptDraft(null); setComparing(false);
      void loadOverview(); if (tab === "journal") void loadJournal();
      return true;
    }
    setRemote({ doc: result.doc, reason: message });
    return false;
  }
  async function run(task: () => Promise<void>) {
    if (pending) return;
    setPending(true); setError(null);
    try { await task(); } catch (cause) { setError(errorText(cause)); } finally { setPending(false); }
  }
  const save = () => run(async () => { if (doc) { const landing = begin(path); settle(await rpc.call("memory_file_write", { botId, path, text: draft, expectedHash: doc.hash }), landing); } });
  /** Overwrite with mine: the draft, saved over the bot's version the person has now seen. */
  const overwrite = () => run(async () => { if (remote) { const landing = begin(path); settle(await rpc.call("memory_file_write", { botId, path, text: draft, expectedHash: remote.doc.hash }), landing); } });
  /** Load the bot's version; the draft stays below, read-only, to copy from. */
  const loadTheirs = () => { if (!remote) return; setKeptDraft(draft); setDoc(remote.doc); setDraft(remote.doc.text); setRemote(null); setComparing(false); };
  const remove = () => run(async () => {
    if (!doc?.exists || !window.confirm(`Delete ${fileLabel(path)}? You can undo this from the journal.`)) return;
    const landing = begin(path);
    const result = await rpc.call("memory_file_delete", { botId, path, expectedHash: doc.hash });
    if (settle(result, landing) && wantPath.current === path) { await loadOverview(); await open("MEMORY.md"); }
  });
  const createTopic = () => run(async () => {
    const name = topicDraft?.trim().replace(/\.md$/i, "") ?? "";
    if (!TOPIC_NAME.test(name)) throw new Error("Use letters, numbers, spaces, dots, dashes or underscores, with no slashes.");
    const next = `memory/${name}.md`;
    if (overview?.topics.some((topic) => topic.path === next)) { setTopicDraft(null); await open(next); return; }
    const result = await rpc.call("memory_file_write", { botId, path: next, text: `---\ntitle: ${name}\n---\n`, expectedHash: EMPTY_HASH });
    if (result.status === "conflict") throw new Error(`${name} already exists.`);
    setTopicDraft(null); await loadOverview(); await open(next);
  });
  const undo = (entry: MemoryJournalView) => run(async () => {
    try { await rpc.call("memory_journal_undo", { botId, entryId: entry.id }); } finally { await loadJournal(); }
    await loadOverview();
    if (entry.path === wantPath.current && !live.current.dirty) await open(entry.path);
  });
  const restore = (entry: MemoryJournalView) => run(async () => {
    if (!window.confirm(`Put ${fileLabel(entry.path)} back to this version? The current text stays in the journal.`)) return;
    const result = await rpc.call("memory_journal_restore", { botId, entryId: entry.id, expectedHash: journal?.liveHashes[entry.path] ?? null });
    if (result.status === "conflict") {
      // Refresh first, so the message is true when it shows.
      await Promise.all([loadOverview(), loadJournal()]);
      throw new Error(`${fileLabel(entry.path)} changed meanwhile. The journal is refreshed; try again.`);
    }
    await Promise.all([loadOverview(), loadJournal()]);
    if (entry.path === wantPath.current && !live.current.dirty) await open(entry.path);
  });

  const budget = doc?.maxLines && doc.maxChars ? memoryGauge(draft, doc.maxLines, doc.maxChars) : null;
  const overBudget = budget?.tone === "over";
  const topics = overview?.topics.filter((topic) => topic.path !== ARCHIVE) ?? [];
  const archive = overview?.topics.find((topic) => topic.path === ARCHIVE) ?? null;

  const fileList = <nav className="bmp-files" aria-label="Memory files">
    <p className="bmp-group">Everywhere</p>
    <FileButton current={path} path="MEMORY.md" label="MEMORY.md" detail={overview ? `${overview.index.lines} lines` : undefined} onChoose={choose} />
    {overview?.threads.length ? <>
      <p className="bmp-group">Conversation notes</p>
      {overview.threads.map((note) => <FileButton key={note.path} current={path} path={note.path} label={threadTitles.get(note.threadId) ?? "Conversation"} detail="Loads only there" onChoose={choose} />)}
    </> : null}
    <p className="bmp-group bmp-group-row"><span>Topics</span>
      <button type="button" className="bmp-link" onClick={() => setTopicDraft("")} disabled={pending}>New</button></p>
    {topicDraft !== null ? <div className="bmp-new-topic">
      <Input autoFocus aria-label="New topic name" placeholder="clients" value={topicDraft} maxLength={197} disabled={pending}
        onChange={(event) => setTopicDraft(event.target.value)}
        onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter") { event.preventDefault(); void createTopic(); } if (event.key === "Escape") { event.preventDefault(); setTopicDraft(null); } }} />
    </div> : null}
    {topics.length ? topics.map((topic) => <FileButton key={topic.path} current={path} path={topic.path} label={topic.title ?? topic.name.slice(0, -3)} detail={topic.description ?? undefined} pills={topic.aliases} onChoose={choose} />)
      : topicDraft === null ? <p className="bmp-empty">No topics yet.</p> : null}
    <p className="bmp-group">Archive</p>
    {archive ? <FileButton current={path} path={ARCHIVE} label="archive.md" detail="Older MEMORY.md entries" onChoose={choose} /> : <p className="bmp-empty">Nothing archived yet.</p>}
    <p className="bmp-group">Daily logs</p>
    {overview?.logs.length ? overview.logs.slice(0, 30).map((log) => <FileButton key={log.path} current={path} path={log.path} label={log.name.slice(0, -3)} onChoose={choose} />) : <p className="bmp-empty">No work logs yet.</p>}
  </nav>;

  const editor = doc ? <section className="bmp-editor" aria-label={fileLabel(path)}>
    <div className="bmp-editor-head">
      <h3 className="bmp-title">{fileLabel(path)}{doc.kind === "thread" && onOpenThread ? <button type="button" className="bmp-link" onClick={() => onOpenThread(path.slice("memory/threads/".length, -3))}>Open conversation</button> : null}</h3>
      {budget && doc.maxLines && doc.maxChars ? <BudgetGauge budget={budget} maxLines={doc.maxLines} maxChars={doc.maxChars} scope={doc.kind === "thread" ? "this conversation" : "each session"} /> : null}
    </div>
    {remote ? <div className="bmp-conflict" role="alert">
      <p className="bmp-conflict-text"><strong>{remote.reason === "saving" ? "Not saved." : ""}</strong> {remote.reason === "saving" ? "The bot changed this file while you were editing." : "The bot changed this file while you were editing. Your draft is untouched."}</p>
      <div className="bmp-conflict-actions">
        <Button type="button" size="sm" variant="ghost" onClick={() => setComparing(!comparing)} aria-pressed={comparing}>{comparing ? "Hide changes" : "Compare"}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={loadTheirs} disabled={pending}>Load the bot’s version</Button>
        <Button type="button" size="sm" onClick={() => void overwrite()} disabled={pending || overBudget}>Overwrite with mine</Button>
      </div>
      {comparing ? <div className="bmp-diff"><Diff patch={unifiedDiff(remote.doc.text, draft, path).text || "No differences."} path={path} /></div> : null}
    </div> : null}
    <textarea aria-label={`${fileLabel(path)} text`} className="obf-context-textarea bmp-textarea" value={draft} readOnly={!doc.editable} disabled={pending} spellCheck={false}
      onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { event.stopPropagation(); if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); if (dirty && !remote && !overBudget) void save(); } }} onKeyUp={(event) => event.stopPropagation()}
      placeholder={doc.kind === "index" ? "Facts this bot should know in every session." : undefined} />
    {keptDraft !== null ? <details className="bmp-kept"><summary>Your earlier draft (not saved)</summary><textarea aria-label="Your earlier draft" className="obf-context-textarea bmp-textarea" readOnly value={keptDraft} /></details> : null}
    <div className="bmp-editor-foot">
      <p className="obf-hint">{doc.kind === "log" ? "Work logs are the bot's own record: read or delete a day." : doc.kind === "index" ? "Every change is journaled; undo it from the Journal tab." : "Read on demand by the bot with memory_read. Every change is journaled."}</p>
      <div className="bmp-actions">
        {doc.kind !== "index" && doc.exists ? <Button type="button" size="sm" variant="ghost" className="bmp-danger" onClick={() => void remove()} disabled={pending || dirty}>Delete</Button> : null}
        {doc.editable ? <>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(doc.text)} disabled={pending || !dirty}>Revert</Button>
          <Button type="button" size="sm" onClick={() => void save()} disabled={pending || !dirty || Boolean(remote) || overBudget}>{pending ? "Saving…" : "Save"}</Button>
        </> : null}
      </div>
    </div>
  </section> : <section className="bmp-editor"><p className="bmp-empty">Loading…</p></section>;

  const journalView = <section className="bmp-journal" aria-label="Journal">
    <div className="bmp-journal-head">
      <p className="obf-hint">Every change to this bot’s memory, newest first. Undo puts a file back as it was before one change; restore puts it back to one version.</p>
      <label className="bmp-scope"><input type="checkbox" checked={journalScope === "file"} onChange={(event) => setJournalScope(event.target.checked ? "file" : "all")} /> Only {fileLabel(path)}</label>
    </div>
    {!journal ? <p className="bmp-empty">Loading…</p> : !journal.entries.length ? <p className="bmp-empty">No changes yet.</p> : <ol className="bmp-entries">
      {journal.entries.map((entry) => {
        const undoReason = !entry.canRevert ? entry.revertUnavailableReason ?? "This change cannot be undone." : !entry.current ? "A newer change to this file comes first: undo that one, or restore this version." : null;
        return <li key={entry.id} className="bmp-entry">
          <div className="bmp-entry-row">
            <button type="button" className="bmp-entry-main" aria-expanded={expanded === entry.id} onClick={() => setExpanded(expanded === entry.id ? null : entry.id)}>
              <span className="bmp-chip" data-actor={entry.actor}>{ACTOR[entry.actor]}</span>
              <span className="bmp-entry-file" title={fileLabel(entry.path)}>{fileLabel(entry.path)}</span>
              <span className="bmp-entry-meta" title={`${entry.kind === "created" ? "created" : entry.kind === "deleted" ? "deleted" : "edited"} · ${VIA[entry.via] ?? entry.via}`}>{entry.kind === "created" ? "created" : entry.kind === "deleted" ? "deleted" : "edited"} · {VIA[entry.via] ?? entry.via}</span>
              <span className="bmp-entry-counts"><span className="bmp-added">+{entry.added}</span> <span className="bmp-removed">−{entry.removed}</span></span>
              <time className="bmp-entry-time" dateTime={new Date(entry.at).toISOString()} title={new Date(entry.at).toLocaleString()}>{when(entry.at)}</time>
            </button>
            <div className="bmp-entry-actions">
              <Button type="button" size="sm" variant="ghost" disabled={pending || undoReason !== null} onClick={() => void undo(entry)}>Undo</Button>
              {entry.restorable && !entry.current ? <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void restore(entry)}>Restore</Button> : null}
            </div>
          </div>
          {undoReason && expanded === entry.id ? <p className="bmp-entry-why">{undoReason}</p> : null}
          {expanded === entry.id ? <div className="bmp-diff">{entry.diff ? <Diff patch={entry.diff} path={entry.path} /> : <p className="bmp-empty">No text changed.</p>}</div> : null}
        </li>;
      })}
    </ol>}
  </section>;

  return <div className="bmp">
    <div className="obf-editor-tabbar">
      <div role="tablist" aria-label="Memory" className="obf-tabs bmp-tabs">
        {(["files", "journal"] as const).map((id) => <button key={id} id={`${tabsId}-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`${tabsId}-panel`} tabIndex={tab === id ? 0 : -1} className="obf-tab"
          onClick={() => setTab(id)} onKeyDown={(event) => {
            if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "Home" ? "files" : event.key === "End" ? "journal" : tab === "files" ? "journal" : "files";
            setTab(next);
            document.getElementById(`${tabsId}-${next}`)?.focus();
          }}>{id === "files" ? "Files" : "Journal"}</button>)}
      </div>
    </div>
    <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} className="bmp-body">
      {error ? <p role="alert" className="obf-error bmp-error">{error}</p> : null}
      {tab === "files" ? <div className="bmp-split">{fileList}{editor}</div> : journalView}
    </div>
  </div>;
}

function FileButton({ current, path, label, detail, pills, onChoose }: { current: string; path: string; label: string; detail?: string; pills?: string[]; onChoose: (path: string) => void }) {
  return <button type="button" className="bmp-file" aria-current={current === path ? "true" : undefined} onClick={() => onChoose(path)}>
    <span className="bmp-file-label" dir="auto" title={label}>{label}</span>
    {detail ? <span className="bmp-file-detail" dir="auto" title={detail}>{detail}</span> : null}
    {pills?.length ? <span className="bmp-pills">{pills.slice(0, 4).map((pill) => <span key={pill} className="bmp-pill">{pill}</span>)}</span> : null}
  </button>;
}

function BudgetGauge({ budget, maxLines, maxChars, scope }: { budget: ReturnType<typeof memoryGauge>; maxLines: number; maxChars: number; scope: string }) {
  const percent = Math.min(100, Math.round(budget.share * 100));
  const over = budget.tone === "over";
  return <div className="bmp-gauge" data-tone={budget.tone}>
    <div className="bmp-gauge-track" role="meter" aria-label="Loaded memory" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={`${budget.lines} of ${maxLines} lines, ${budget.chars.toLocaleString("en-US")} of ${maxChars.toLocaleString("en-US")} characters`}>
      <span className="bmp-gauge-fill" style={{ width: `${percent}%` }} />
    </div>
    <p className="bmp-gauge-text">
      <span className="bmp-gauge-numbers">{budget.lines}/{maxLines} lines · {budget.chars.toLocaleString("en-US")}/{maxChars.toLocaleString("en-US")} characters</span>
      <span>{over
        ? `Over what loads by ${[budget.overLines ? `${budget.overLines} ${budget.overLines === 1 ? "line" : "lines"}` : "", budget.overChars ? `${budget.overChars.toLocaleString("en-US")} characters` : ""].filter(Boolean).join(" and ")}. Shorten it to save.`
        : `Only the first ${maxLines} lines load into ${scope}.`}</span>
    </p>
  </div>;
}
