import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { z } from "zod";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePortalScopeProps } from "../lib/portal-scope";
import type { BotAvatar, BotMetadata, BotSection, HarnessSelection, PauseState, ProjectOwner } from "../contract";
import { RoutinesPanel } from "./routines-panel";
import { botPauseActions, pauseReason, type PauseAction } from "../lib/pause-view";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MachineSelect } from "./machine-select";
import { BotProjectsPanel } from "./bot-projects-panel";
import type { ProjectCreationActions } from "./project-create-form";
import { randomAvatar } from "../lib/appearance";
import { AvatarAppearance } from "./avatar-appearance";
import { BotIcon } from "./bot-icon";
import { MEMORY_MAX_CHARS, SOUL_MAX_CHARS } from "../lib/memory-limit";
import { emptyLaunchPreset, launchPresetSchema, type LaunchPreset } from "../lib/launch-preset";
import { LaunchPresetEditor, type ConversationMode } from "./launch-preset-editor";
import { BotSkillsEditor } from "./bot-skills-editor";
import { failure } from "../hooks/use-action";

export type EditorTab = "setup" | "skills" | "context" | "projects" | "routines";
export type EditorTarget = { kind: "create" } | { kind: "edit"; metadata: BotMetadata; projectOwners: ProjectOwner[]; tab: EditorTab };

type Draft = {
  name: string; role: string; hostId: string; sectionId: string | null; avatar: BotAvatar; soul: string; memory: string; settingsText: string;
  launchPreset: LaunchPreset; fallback: HarnessSelection | null; skillIds: string[]; linkedProjectIds: string[]; ownedProjectIds: string[]; mode: ConversationMode;
};
type BotEditFields = Omit<Draft, "settingsText" | "fallback" | "skillIds" | "mode" | "memory" | "launchPreset"> & Pick<BotMetadata, "settings" | "launchPreset">
  & { memory?: string; fallback?: HarnessSelection | null; skillIds?: string[]; preferSwitchableProvider?: boolean };
/** Which async work holds the form: saving the bot or creating a section (the Save button reads "Saving..." for both). */
type Busy = "save" | "section" | null;

const SETTINGS_MAX = 16384;
const CREATE_SECTION = "__create_section__";
const settingsSchema = z.record(z.string(), z.json());
/** The three context documents: where each lives in the draft and how long it may be (MEMORY.md is checked on save). */
const DOCUMENTS = {
  "SOUL.md": { field: "soul", label: "Instructions · SOUL.md", max: SOUL_MAX_CHARS, maxLength: SOUL_MAX_CHARS },
  "MEMORY.md": { field: "memory", label: "Memory · MEMORY.md", max: MEMORY_MAX_CHARS, maxLength: undefined },
  "settings.json": { field: "settingsText", label: "Settings · settings.json", max: SETTINGS_MAX, maxLength: SETTINGS_MAX },
} as const;
type DocumentName = keyof typeof DOCUMENTS;
const DOCUMENT_NAMES = z.enum(["SOUL.md", "MEMORY.md", "settings.json"]);

/** Settings text compared by meaning, so reformatting alone is not a change. */
function canonicalSettingsText(text: string) {
  try { return JSON.stringify(JSON.parse(text)); } catch { return `invalid:${text}`; }
}
const comparable = (draft: Draft) => JSON.stringify({ ...draft, settingsText: canonicalSettingsText(draft.settingsText) });

function initialDraft(target: EditorTarget, hosts: readonly { id: string; connected: boolean }[], owners: readonly ProjectOwner[]): Draft {
  if (target.kind === "create") {
    return {
      name: "", role: "", hostId: hosts.find((host) => host.connected)?.id ?? hosts.at(0)?.id ?? "", sectionId: null, avatar: randomAvatar(), soul: "", memory: "",
      settingsText: `${JSON.stringify({}, null, 2)}\n`, launchPreset: emptyLaunchPreset(), fallback: null, skillIds: [], linkedProjectIds: [], ownedProjectIds: [], mode: "native",
    };
  }
  const bot = target.metadata;
  const owned = owners.filter((owner) => owner.botId === bot.id).map((owner) => owner.projectId);
  return {
    name: bot.name, role: bot.role, hostId: bot.hostId, sectionId: bot.sectionId, avatar: bot.avatar, soul: bot.soul, memory: bot.memory,
    settingsText: `${JSON.stringify(bot.settings, null, 2)}\n`, launchPreset: bot.launchPreset ?? emptyLaunchPreset(), fallback: bot.fallback ?? null,
    skillIds: bot.skillIds ?? [], linkedProjectIds: [...new Set([...bot.linkedProjectIds, ...owned])], ownedProjectIds: owned,
    // Existing bots keep their provider; Switchable is an explicit choice (Wave 1 zero-regression default).
    mode: bot.preferSwitchableProvider === true ? "switchable" : "native",
  };
}

/** The bot's create and edit dialog: identity, then Bot, Skills, Context, Projects and (editing) Routines tabs. Saves everything at once. */
export function BotEditor({ target, hosts, sections, projects, bots, projectOwners, pause, onPause, onClose, onSave, onCreateSection, onCreateProject, onBrowseProjects }: ProjectCreationActions & {
  target: EditorTarget; hosts: { id: string; name: string; connected: boolean }[]; sections: BotSection[]; projects: { id: string; name: string }[]; bots: BotMetadata[]; projectOwners: ProjectOwner[];
  /** Wave 3 pause holds; the header's Pause / Resume control writes them at once, outside Save. */
  pause: PauseState; onPause: (action: PauseAction) => Promise<void>;
  onCreateSection: (name: string) => Promise<BotSection>;
  onSave: (value: BotEditFields) => Promise<void>;
  onClose: () => void;
}) {
  const editing = target.kind === "edit" ? target.metadata : null;
  const botId = editing?.id ?? null;
  // The project roles and bot names the draft started from; later list refreshes don't move them.
  const [owners] = useState(() => target.kind === "edit" ? target.projectOwners : projectOwners);
  const [botNames] = useState(() => new Map(bots.map((bot) => [bot.id, bot.name])));
  const [initial] = useState(() => initialDraft(target, hosts, owners));
  const [draft, setDraft] = useState(initial);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const [stateFile, setStateFile] = useState<DocumentName>("SOUL.md");
  const [projectPending, setProjectPending] = useState(false);
  const [projectDraft, setProjectDraft] = useState(false);
  const [sectionDraft, setSectionDraft] = useState<string | null>(null);
  const [createdSections, setCreatedSections] = useState<BotSection[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const busyRef = useRef<Busy>(null);
  const [pausing, setPausing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<EditorTab>(target.kind === "edit" ? target.tab : "setup");
  const [skillsMounted, setSkillsMounted] = useState(tab === "skills");
  const portalScope = usePortalScopeProps();
  const tabsId = useId();
  const sectionLabelId = useId();
  const contextDocumentLabelId = useId();
  const pending = busy !== null;
  const sectionOptions = [...sections, ...createdSections.filter((created) => !sections.some((section) => section.id === created.id))];
  const tabs: { id: EditorTab; label: string }[] = [
    { id: "setup", label: "Bot" }, { id: "skills", label: "Skills" }, { id: "context", label: "Context" },
    { id: "projects", label: `Projects${draft.linkedProjectIds.length > 0 ? ` · ${draft.linkedProjectIds.length}` : ""}` },
    ...(editing ? [{ id: "routines" as const, label: "Routines" }] : []),
  ];
  const pausedBy = editing ? pauseReason(pause, editing.id, editing.sectionId) : null;
  const routinesPaused = pausedBy !== null ? "bot" as const : editing !== null && pause.holds.some((hold) => hold.kind === "routines" && hold.targetId === editing.id) ? "routines" as const : null;
  const pauseAction = editing ? botPauseActions(pause, editing.id, editing.sectionId).at(0) : undefined;
  const dirty = comparable(draft) !== comparable(initial);
  const doc = DOCUMENTS[stateFile];

  async function runPause(action: PauseAction) {
    if (action.disabled === true || pausing) return;
    setPausing(true); setError(null);
    try { await onPause(action); } catch (cause) { setError(failure(cause)); } finally { setPausing(false); }
  }
  async function run(kind: NonNullable<Busy>, work: () => Promise<void>) {
    if (busyRef.current !== null) return;
    busyRef.current = kind; setBusy(kind); setError(null);
    try { await work(); } catch (cause) { setError(failure(cause)); } finally { busyRef.current = null; setBusy(null); }
  }

  const tabListRef = useRef<HTMLDivElement>(null);
  const [tabPill, setTabPill] = useState({ left: 0, width: 0 });
  useEffect(() => { if (tab === "skills") setSkillsMounted(true); }, [tab]);
  useLayoutEffect(() => {
    const list = tabListRef.current;
    if (!list) return;
    const update = () => {
      const active = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!active) return;
      const next = { left: active.offsetLeft, width: active.offsetWidth };
      setTabPill((current) => current.left === next.left && current.width === next.width ? current : next);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(list);
    for (const button of Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'))) observer?.observe(button);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [tab, draft.linkedProjectIds.length]);

  function setProjectRole(projectId: string, next: "none" | "member" | "owner") {
    if (next === "owner" && owners.some((owner) => owner.projectId === projectId && owner.botId !== botId)) return;
    setDraft((current) => ({
      ...current,
      linkedProjectIds: next === "none" ? current.linkedProjectIds.filter((id) => id !== projectId) : current.linkedProjectIds.includes(projectId) ? current.linkedProjectIds : [...current.linkedProjectIds, projectId],
      ownedProjectIds: next === "owner" ? (current.ownedProjectIds.includes(projectId) ? current.ownedProjectIds : [...current.ownedProjectIds, projectId]) : current.ownedProjectIds.filter((id) => id !== projectId),
    }));
  }
  function closeEditor() {
    if (busyRef.current !== null || pending || projectPending) return;
    if (!dirty || window.confirm("Discard unsaved bot state changes?")) onClose();
  }
  /** A draft problem: show its tab (and document) and say what to fix. */
  function invalid(where: EditorTab | DocumentName, message: string): never {
    if (where in DOCUMENTS) { setTab("context"); setStateFile(DOCUMENT_NAMES.parse(where)); } else setTab("setup");
    throw new Error(message);
  }
  const submit = () => run("save", async () => {
    const preset = launchPresetSchema.safeParse(draft.launchPreset);
    if (!preset.success) invalid("setup", preset.error.issues[0]?.message ?? "Check the new conversation defaults.");
    const { fallback } = draft;
    if (fallback !== null && (fallback.providerId === "" || fallback.model === "" || fallback.providerId === preset.data.execution?.providerId)) invalid("setup", "Choose a fallback model in a different harness.");
    let parsed: unknown;
    try { parsed = JSON.parse(draft.settingsText, (_key, value: unknown) => { if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Settings numbers must be finite"); return value; }); }
    catch { invalid("settings.json", "settings.json must contain valid JSON. Your draft is kept."); }
    const settings = settingsSchema.safeParse(parsed);
    if (!settings.success) invalid("settings.json", "settings.json must contain a JSON object. Your draft is kept.");
    if (`${JSON.stringify(settings.data, null, 2)}\n`.length > SETTINGS_MAX) invalid("settings.json", "settings.json is too large (maximum 16384 characters). Your draft is kept.");
    const memoryChanged = !editing || draft.memory !== initial.memory;
    if (memoryChanged && draft.memory.length > MEMORY_MAX_CHARS) invalid("MEMORY.md", `MEMORY.md must be at most ${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters. Shorten your draft before saving; it has been kept.`);
    await onSave({
      hostId: draft.hostId, name: draft.name.trim(), role: draft.role.trim(), avatar: draft.avatar, sectionId: draft.sectionId, soul: draft.soul, ...(memoryChanged ? { memory: draft.memory } : {}),
      settings: settings.data, linkedProjectIds: draft.linkedProjectIds, ownedProjectIds: draft.ownedProjectIds,
      launchPreset: preset.data.execution !== null || preset.data.initialPrompt !== "" || preset.data.workspace !== "checkout" ? preset.data : null,
      ...(JSON.stringify(fallback) !== JSON.stringify(initial.fallback) ? { fallback } : {}),
      ...(JSON.stringify(draft.skillIds) !== JSON.stringify(initial.skillIds) ? { skillIds: draft.skillIds } : {}),
      ...(draft.mode !== initial.mode ? { preferSwitchableProvider: draft.mode === "switchable" } : {}),
    });
    onClose();
  });
  const createSection = () => {
    const name = sectionDraft?.trim();
    if (name === undefined || name === "") return;
    void run("section", async () => {
      const section = await onCreateSection(name);
      setCreatedSections((current) => [...current, section]);
      set({ sectionId: section.id }); setSectionDraft(null);
    });
  };
  const tabPanel = (id: EditorTab, content: ReactNode, className = "obf-tab-motion") => tab === id ? <div className={className} data-motion="">{content}</div> : null;

  return <Dialog open onOpenChange={(open) => { if (!open) closeEditor(); }}>
    <DialogContent placement="end" className="bot-editor-dialog obf-editor flex max-h-[calc(100dvh-48px)] flex-col gap-0 overflow-hidden p-0">
      <form className="obf-editor-form" onSubmit={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); event.stopPropagation(); } }}>
        <DialogHeader className="obf-editor-header">
          <div className="obf-editor-title-row">
            <DialogTitle>{editing ? "Edit bot" : "Create bot"}</DialogTitle>
            {pauseAction ? <div className="obf-editor-pause">
              {pausedBy !== null ? <span className="obf-paused-badge">Paused</span> : null}
              {pauseAction.disabled === true ? <span className="obf-hint">{pauseAction.label}</span>
                : <Button type="button" size="sm" variant="outline" disabled={pausing} onClick={() => void runPause(pauseAction)}>{pauseAction.paused ? "Pause bot" : "Resume bot"}</Button>}
            </div> : null}
          </div>
          <DialogDescription>{pausedBy !== null ? "Paused: it refuses messages and its routines wait until you resume it." : "An identity, private state, and optional linked projects."}</DialogDescription>
        </DialogHeader>
        <div className="obf-editor-scroll">
          <div className="obf-editor-identity obf-editor-identity-compact">
            <div className="obf-editor-avatar">
              <Popover.Root>
                <Popover.Trigger asChild><button type="button" disabled={pending} className="obf-avatar-trigger" aria-label="Customize avatar" title="Customize appearance"><BotIcon avatar={draft.avatar} size={44} label="Bot preview" /></button></Popover.Trigger>
                <Popover.Portal><Popover.Content {...portalScope} aria-label="Bot appearance" align="start" sideOffset={6} className="obf-menu z-50 max-h-[60vh] w-72 max-w-[calc(100vw-24px)] overflow-y-auto rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md">
                  <fieldset disabled={pending}><AvatarAppearance avatar={draft.avatar} onChange={(avatar) => set({ avatar })} /></fieldset>
                </Popover.Content></Popover.Portal>
              </Popover.Root>
              <Tooltip><TooltipTrigger asChild><Button type="button" size="icon" variant="ghost" className="obf-avatar-random" disabled={pending} aria-label="Randomize appearance" onClick={() => set({ avatar: randomAvatar() })}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="3" width="18" height="18" rx="4" /><g fill="currentColor" stroke="none"><circle cx="8" cy="8" r="1.5" /><circle cx="16" cy="8" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="8" cy="16" r="1.5" /><circle cx="16" cy="16" r="1.5" /></g></svg>
              </Button></TooltipTrigger><TooltipContent>Randomize appearance</TooltipContent></Tooltip>
            </div>
            <div className="obf-editor-identity-fields obf-two-column">
              <label className="obf-field"><span className="obf-label">Bot name</span><Input autoFocus value={draft.name} maxLength={120} onChange={(event) => set({ name: event.target.value })} placeholder="Research bot" /></label>
              <label className="obf-field"><span className="obf-label">Role</span><Input value={draft.role} maxLength={80} onChange={(event) => set({ role: event.target.value })} placeholder="Assistant" /></label>
            </div>
          </div>
          <div className="obf-editor-tabbar">
            <div ref={tabListRef} role="tablist" aria-label="Bot settings" className="obf-tabs" onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault(); event.stopPropagation();
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
              const index = buttons.findIndex((button) => button === document.activeElement);
              const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              const entry = tabs.at(next);
              if (entry) setTab(entry.id);
              buttons.at(next)?.focus();
            }}>
              <span aria-hidden="true" className="obf-tab-pill" style={{ width: tabPill.width, transform: `translateX(${tabPill.left}px)` }} />
              {tabs.map((entry) => <button key={entry.id} id={`${tabsId}-${entry.id}`} type="button" role="tab" aria-selected={tab === entry.id} aria-controls={`${tabsId}-panel`} tabIndex={tab === entry.id ? 0 : -1} className="obf-tab" onClick={() => setTab(entry.id)}>{entry.label}</button>)}
            </div>
          </div>
          <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} className="obf-editor-panel">
            {tabPanel("setup", <>
              <div className="obf-two-column">
                <div className="obf-field">
                  <span id={sectionLabelId} className="obf-label">Section</span>
                  <select aria-labelledby={sectionLabelId} value={sectionDraft !== null ? CREATE_SECTION : draft.sectionId ?? ""} onChange={(event) => {
                    if (event.target.value === CREATE_SECTION) setSectionDraft("");
                    else { set({ sectionId: event.target.value === "" ? null : event.target.value }); setSectionDraft(null); }
                  }}><option value="">Main</option>{sectionOptions.map((section) => <option key={section.id} value={section.id}>{section.name}</option>)}<option value={CREATE_SECTION}>Create New…</option></select>
                  {sectionDraft !== null ? <div className="obf-section-draft">
                    <Input autoFocus aria-label="New section name" value={sectionDraft} maxLength={80} onChange={(event) => setSectionDraft(event.target.value)} />
                    <div className="obf-inline-row"><Button type="button" size="sm" disabled={pending || sectionDraft.trim() === ""} onClick={createSection}>Add section</Button><Button type="button" size="sm" variant="ghost" aria-label="Cancel section creation" disabled={pending} onClick={() => setSectionDraft(null)}>Cancel</Button></div>
                  </div> : null}
                </div>
                <MachineSelect hosts={hosts} value={draft.hostId} onValueChange={(hostId) => set({ hostId })} disabled={pending} />
              </div>
              <p className="obf-hint">State is stored privately in BB. Machine is the default for new conversations.</p>
              <LaunchPresetEditor value={draft.launchPreset} onChange={(next) => setDraft((current) => ({ ...current, launchPreset: typeof next === "function" ? next(current.launchPreset) : next }))}
                hostId={draft.hostId} disabled={pending} fallback={draft.fallback} onFallbackChange={(fallback) => set({ fallback })} mode={draft.mode} onModeChange={(mode) => set({ mode })} />
            </>)}
            {skillsMounted ? <div hidden={tab !== "skills"} className="obf-tab-motion" data-motion=""><BotSkillsEditor selected={draft.skillIds} onChange={(skillIds) => set({ skillIds })} disabled={pending} /></div> : null}
            {tabPanel("context", <>
              <div className="obf-context-toolbar">
                <div className="obf-field">
                  <span id={contextDocumentLabelId} className="obf-label">Context document</span>
                  <select aria-labelledby={contextDocumentLabelId} value={stateFile} onChange={(event) => setStateFile(DOCUMENT_NAMES.catch(stateFile).parse(event.target.value))}>
                    {DOCUMENT_NAMES.options.map((name) => <option key={name} value={name}>{DOCUMENTS[name].label}</option>)}
                  </select>
                </div>
                <span className="obf-count">{draft[doc.field].length}/{doc.max}</span>
              </div>
              <textarea aria-label={stateFile} className="obf-context-textarea" value={draft[doc.field]} maxLength={doc.maxLength} disabled={pending} spellCheck={stateFile === "SOUL.md"} onKeyDown={(event) => event.stopPropagation()} onKeyUp={(event) => event.stopPropagation()}
                onChange={(event) => { const text = event.target.value; setDraft((current) => ({ ...current, [doc.field]: text })); }} placeholder={stateFile === "SOUL.md" ? "Personality, perspective, and communication style." : undefined} />
              {stateFile === "MEMORY.md" && draft.memory.length > MEMORY_MAX_CHARS ? <p role="status" className="obf-error">Memory exceeds {MEMORY_MAX_CHARS.toLocaleString("en-US")} characters. Shorten it before saving a memory change. Existing text is kept.</p> : null}
              <p className="obf-hint">Private to this bot. Saved together with the bot; don’t store credentials here.</p>
            </>, "obf-context-editor obf-tab-motion")}
            {editing ? tabPanel("routines", <RoutinesPanel bot={editing} hostId={draft.hostId} projects={projects} routinesPaused={routinesPaused}
              onResumeRoutines={() => void runPause({ key: "routines", label: "Resume routines", scope: "routines", targetId: editing.id, paused: false })} />) : null}
            <div hidden={tab !== "projects"} className="obf-tab-motion" data-motion=""><BotProjectsPanel projects={projects} owners={owners} botNames={botNames} botId={botId} botName={draft.name} hostId={draft.hostId} hosts={hosts} linkedProjectIds={draft.linkedProjectIds} ownedProjectIds={draft.ownedProjectIds} onRoleChange={setProjectRole} onBusyChange={setProjectPending} onDraftChange={setProjectDraft} onCreateProject={onCreateProject} onBrowseProjects={onBrowseProjects} /></div>
          </div>
        </div>
        {error !== null ? <p role="alert" className="obf-editor-error obf-error">{error}</p> : null}
        <DialogFooter className="obf-editor-footer"><Button type="button" variant="ghost" disabled={pending || projectPending} onClick={closeEditor}>Cancel</Button><Button type="button" onClick={() => { if (!projectPending && !projectDraft && sectionDraft === null) void submit(); }} disabled={pending || projectPending || projectDraft || sectionDraft !== null || draft.name.trim() === "" || (editing === null && draft.hostId === "")}>{pending ? "Saving..." : editing ? "Save bot" : "Create bot"}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
