import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePortalScopeProps } from "../lib/portal-scope";
import { strictSettingsRecordSchema, type BotAvatar, type BotMetadata, type BotSection, type HarnessSelection, type PauseState, type ProjectOwner } from "../contract";
import { RoutinesPanel } from "./routines-panel";
import { ApprovalsPanel } from "./approvals-panel";
import { botPauseActions, EMPTY_PAUSE, pauseReason, type PauseAction } from "../lib/pause-view";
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

export function ownedProjectIdsFor(botId: string, owners: ProjectOwner[]): string[] {
  return owners.filter((owner) => owner.botId === botId).map((owner) => owner.projectId);
}

export type HostOption = { id: string; name: string; connected: boolean };
export type ProjectOption = { id: string; name: string };
export type BotEditFields = Pick<BotMetadata, "hostId" | "name" | "role" | "avatar" | "sectionId" | "linkedProjectIds" | "soul" | "settings" | "launchPreset" | "fallback" | "skillIds" | "preferSwitchableProvider"> & { ownedProjectIds: string[]; memory?: string };
type ProjectRole = "none" | "member" | "owner";
function canonicalSettingsText(text: string) {
  try { return JSON.stringify(JSON.parse(text)); } catch { return `invalid:${text}`; }
}
export type EditorTab = "setup" | "skills" | "context" | "projects" | "approvals" | "routines";
export type EditorTarget =
  | { kind: "create" }
  | { kind: "edit"; metadata: BotMetadata; projectOwners: ProjectOwner[]; tab?: EditorTab };

export function BotEditor({ target, hosts, sections, projects, bots, projectOwners, pause = EMPTY_PAUSE, onPause, onClose, onCreate, onUpdate, onCreateSection, onCreateProject, onBrowseProjects }: ProjectCreationActions & {
  target: EditorTarget; hosts: HostOption[]; sections: BotSection[]; projects: ProjectOption[]; bots: BotMetadata[]; projectOwners: ProjectOwner[]; onClose: () => void;
  /** Wave 3 pause holds; the header's Pause / Resume control writes them at once, outside Save. */
  pause?: PauseState; onPause?: (action: PauseAction) => Promise<void>;
  onCreateSection: (name: string) => Promise<BotSection>;
  onCreate: (value: BotEditFields & { hostId: string }) => Promise<void>;
  onUpdate: (value: BotEditFields) => Promise<void>;
}) {
  const editing = target.kind === "edit";
  const botId = editing ? target.metadata.id : null;
  const [name, setName] = useState(editing ? target.metadata.name : "");
  const [role, setRole] = useState(editing ? target.metadata.role : "");
  const [hostId, setHostId] = useState(editing ? target.metadata.hostId : hosts.find((host) => host.connected)?.id ?? hosts[0]?.id ?? "");
  const initialSoul = editing ? target.metadata.soul : "";
  const initialMemory = editing ? target.metadata.memory : "";
  const [memory, setMemory] = useState(initialMemory);
  const initialLaunchPreset = editing && target.metadata.launchPreset ? target.metadata.launchPreset : emptyLaunchPreset();
  const [launchPreset, setLaunchPreset] = useState<LaunchPreset>(initialLaunchPreset);
  const initialFallback = editing ? target.metadata.fallback ?? null : null;
  const [fallback, setFallback] = useState<HarnessSelection | null>(initialFallback);
  // Existing bots keep their provider; Switchable is an explicit choice (Wave 1 zero-regression default).
  const initialMode: ConversationMode = editing && target.metadata.preferSwitchableProvider ? "switchable" : "native";
  const [mode, setMode] = useState<ConversationMode>(initialMode);
  const initialSkillIds = editing ? target.metadata.skillIds ?? [] : [];
  const [skillIds, setSkillIds] = useState(initialSkillIds);
  const initialSettingsText = `${JSON.stringify(editing ? target.metadata.settings : {}, null, 2)}\n`;
  const [settingsText, setSettingsText] = useState(initialSettingsText);
  const [stateFile, setStateFile] = useState<"SOUL.md" | "MEMORY.md" | "settings.json">("SOUL.md");
  const portalScope = usePortalScopeProps();
  const initialOwners = editing ? target.projectOwners : projectOwners;
  const [owners] = useState(initialOwners);
  const [botNames] = useState(() => new Map(bots.map((bot) => [bot.id, bot.name])));
  const [ownedProjectIds, setOwnedProjectIds] = useState<string[]>(() => botId ? ownedProjectIdsFor(botId, initialOwners) : []);
  const [linkedProjectIds, setLinkedProjectIds] = useState<string[]>(() => {
    const linked = editing ? target.metadata.linkedProjectIds : [];
    return [...new Set([...linked, ...ownedProjectIdsFor(botId ?? "", initialOwners)])];
  });
  const [projectPending, setProjectPending] = useState(false);
  const [projectDraft, setProjectDraft] = useState(false);
  const [sectionId, setSectionId] = useState<string | null>(editing ? target.metadata.sectionId : null);
  const [soul, setSoul] = useState(initialSoul);
  const [sectionDraft, setSectionDraft] = useState<string | null>(null);
  const [createdSections, setCreatedSections] = useState<BotSection[]>([]);
  const sectionOptions = [...sections, ...createdSections.filter((created) => !sections.some((section) => section.id === created.id))];
  const [avatar, setAvatar] = useState<BotAvatar>(() => editing ? target.metadata.avatar : randomAvatar());
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<EditorTab>(editing ? target.tab ?? "setup" : "setup");
  const [skillsMounted, setSkillsMounted] = useState(tab === "skills");
  const tabsId = useId();
  const sectionLabelId = useId();
  const contextDocumentLabelId = useId();
  const tabs = [{ id: "setup", label: "Bot" }, { id: "skills", label: "Skills" }, { id: "context", label: "Context" }, { id: "projects", label: `Projects${linkedProjectIds.length ? ` · ${linkedProjectIds.length}` : ""}` }, ...(editing ? [{ id: "approvals", label: "Approvals" }, { id: "routines", label: "Routines" }] as const : [])] as const;
  const savedSectionId = editing ? target.metadata.sectionId : null;
  const pausedBy = botId ? pauseReason(pause, botId, savedSectionId) : null;
  const routinesPaused = pausedBy ? "bot" as const : botId && pause.holds.some((hold) => hold.kind === "routines" && hold.targetId === botId) ? "routines" as const : null;
  const pauseAction = botId ? botPauseActions(pause, botId, savedSectionId)[0]! : null;
  const [pausePending, setPausePending] = useState(false);
  async function runPause(action: PauseAction) {
    if (!onPause || action.disabled || pausePending) return;
    setPausePending(true); setError(null);
    try { await onPause(action); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setPausePending(false); }
  }
  const changedSkills = JSON.stringify(skillIds) !== JSON.stringify(initialSkillIds);
  const changedFallback = JSON.stringify(fallback) !== JSON.stringify(initialFallback);
  const initialDraft = useRef({ name, role, hostId, sectionId, avatar, soul, memory, settingsText, launchPreset, fallback, skillIds, linkedProjectIds, ownedProjectIds, mode }).current;
  const dirty = name !== initialDraft.name || role !== initialDraft.role || hostId !== initialDraft.hostId || sectionId !== initialDraft.sectionId
    || soul !== initialDraft.soul || memory !== initialDraft.memory || canonicalSettingsText(settingsText) !== canonicalSettingsText(initialDraft.settingsText)
    || JSON.stringify(avatar) !== JSON.stringify(initialDraft.avatar)
    || JSON.stringify(launchPreset) !== JSON.stringify(initialDraft.launchPreset)
    || JSON.stringify(fallback) !== JSON.stringify(initialDraft.fallback)
    || JSON.stringify(skillIds) !== JSON.stringify(initialDraft.skillIds)
    || mode !== initialDraft.mode
    || JSON.stringify(linkedProjectIds) !== JSON.stringify(initialDraft.linkedProjectIds)
    || JSON.stringify(ownedProjectIds) !== JSON.stringify(initialDraft.ownedProjectIds);
  const [tabList, setTabList] = useState<HTMLDivElement | null>(null);
  const [tabPill, setTabPill] = useState({ left: 0, width: 0 });
  useEffect(() => { if (tab === "skills") setSkillsMounted(true); }, [tab]);
  useLayoutEffect(() => {
    if (!tabList) return;
    const update = () => {
      const active = tabList.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!active) return;
      const next = { left: active.offsetLeft, width: active.offsetWidth };
      setTabPill((current) => current.left === next.left && current.width === next.width ? current : next);
    };
    update();
    const buttons = Array.from(tabList.querySelectorAll<HTMLElement>('[role="tab"]'));
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (observer) {
      observer.observe(tabList);
      buttons.forEach((button) => observer.observe(button));
    }
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [tabList, tab, linkedProjectIds.length]);
  function setProjectRole(projectId: string, next: ProjectRole) {
    const otherOwner = owners.find((owner) => owner.projectId === projectId && owner.botId !== botId);
    if (next === "owner" && otherOwner) return;
    setLinkedProjectIds((current) => next === "none" ? current.filter((id) => id !== projectId) : current.includes(projectId) ? current : [...current, projectId]);
    setOwnedProjectIds((current) => next === "owner" ? (current.includes(projectId) ? current : [...current, projectId]) : current.filter((id) => id !== projectId));
  }
  async function createSection() {
    if (pending || !sectionDraft?.trim()) return;
    setPending(true); setError(null);
    try {
      const section = await onCreateSection(sectionDraft.trim());
      setCreatedSections((current) => [...current, section]);
      setSectionId(section.id); setSectionDraft(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  }
  function closeEditor() {
    if (saving.current || pending || projectPending) return;
    if (!dirty || window.confirm("Discard unsaved bot state changes?")) onClose();
  }
  async function submit() {
    if (saving.current || pending || projectPending || projectDraft || sectionDraft !== null) return;
    saving.current = true; setPending(true); setError(null);
    try {
      const preset = launchPresetSchema.safeParse(launchPreset);
      if (!preset.success) { setTab("setup"); throw new Error(preset.error.issues[0]?.message ?? "Check the new conversation defaults."); }
      if (fallback && (!fallback.providerId || !fallback.model || fallback.providerId === preset.data.execution?.providerId)) {
        setTab("setup");
        throw new Error("Choose a fallback model in a different harness.");
      }
      let parsed: unknown;
      try { parsed = JSON.parse(settingsText, (_key, value: unknown) => { if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Settings numbers must be finite"); return value; }); }
      catch { setTab("context"); setStateFile("settings.json"); throw new Error("settings.json must contain valid JSON. Your draft is kept."); }
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") { setTab("context"); setStateFile("settings.json"); throw new Error("settings.json must contain a JSON object. Your draft is kept."); }
      if (`${JSON.stringify(parsed, null, 2)}\n`.length > 16384) { setTab("context"); setStateFile("settings.json"); throw new Error("settings.json is too large (maximum 16384 characters). Your draft is kept."); }
      const memoryChanged = !editing || memory !== target.metadata.memory;
      if (memoryChanged && memory.length > MEMORY_MAX_CHARS) { setTab("context"); setStateFile("MEMORY.md"); throw new Error(`MEMORY.md must be at most ${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters. Shorten your draft before saving; it has been kept.`); }
      const validatedSettings = strictSettingsRecordSchema.safeParse(parsed);
      if (!validatedSettings.success) { setTab("context"); setStateFile("settings.json"); throw new Error("settings.json must contain a JSON object. Your draft is kept."); }
      const fields = { hostId, name: name.trim(), role: role.trim(), avatar, sectionId, soul, ...(memoryChanged ? { memory } : {}), settings: validatedSettings.data, linkedProjectIds, ownedProjectIds, launchPreset: preset.data.execution || preset.data.initialPrompt || preset.data.workspace !== "checkout" ? preset.data : null };
      const options = { ...(changedFallback ? { fallback } : {}), ...(changedSkills ? { skillIds } : {}), ...(mode !== initialMode ? { preferSwitchableProvider: mode === "switchable" } : {}) };
      if (target.kind === "edit") await onUpdate({ ...fields, ...options });
      else await onCreate({ ...fields, ...options, hostId });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { saving.current = false; setPending(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open) closeEditor(); }}>
    <DialogContent placement="end" className="bot-editor-dialog obf-editor flex max-h-[calc(100dvh-48px)] flex-col gap-0 overflow-hidden p-0">
      <form className="obf-editor-form" onSubmit={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); event.stopPropagation(); } }}>
        <DialogHeader className="obf-editor-header">
          <div className="obf-editor-title-row">
            <DialogTitle>{editing ? "Edit bot" : "Create bot"}</DialogTitle>
            {pauseAction && onPause ? <div className="obf-editor-pause">
              {pausedBy ? <span className="obf-paused-badge">Paused</span> : null}
              {pauseAction.disabled ? <span className="obf-hint" title={pauseAction.label}>{pauseAction.label}</span>
                : <Button type="button" size="sm" variant="outline" disabled={pausePending} onClick={() => void runPause(pauseAction)}>{pauseAction.paused ? "Pause bot" : "Resume bot"}</Button>}
            </div> : null}
          </div>
          <DialogDescription>{pausedBy ? "Paused: it refuses messages and its routines wait until you resume it." : "An identity, private state, and optional linked projects."}</DialogDescription>
        </DialogHeader>
        <div className="obf-editor-scroll">
          <div className="obf-editor-identity obf-editor-identity-compact">
            <div className="obf-editor-avatar">
              <Popover.Root>
                <Popover.Trigger asChild><button type="button" disabled={pending} className="obf-avatar-trigger" aria-label="Customize avatar" title="Customize appearance"><BotIcon avatar={avatar} size={44} label="Bot preview" /></button></Popover.Trigger>
                <Popover.Portal><Popover.Content {...portalScope} aria-label="Bot appearance" align="start" sideOffset={6} className="obf-menu z-50 max-h-[60vh] w-72 max-w-[calc(100vw-24px)] overflow-y-auto rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md">
                  <fieldset disabled={pending}><AvatarAppearance avatar={avatar} onChange={setAvatar} showRandomize={false} /></fieldset>
                </Popover.Content></Popover.Portal>
              </Popover.Root>
              <Tooltip><TooltipTrigger asChild><Button type="button" size="icon" variant="ghost" className="obf-avatar-random" disabled={pending} aria-label="Randomize appearance" onClick={() => setAvatar(randomAvatar())}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="3" width="18" height="18" rx="4" /><g fill="currentColor" stroke="none"><circle cx="8" cy="8" r="1.5" /><circle cx="16" cy="8" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="8" cy="16" r="1.5" /><circle cx="16" cy="16" r="1.5" /></g></svg>
              </Button></TooltipTrigger><TooltipContent>Randomize appearance</TooltipContent></Tooltip>
            </div>
            <div className="obf-editor-identity-fields obf-two-column">
              <label className="obf-field"><span className="obf-label">Bot name</span><Input autoFocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} placeholder="Research bot" /></label>
              <label className="obf-field"><span className="obf-label">Role</span><Input value={role} maxLength={80} onChange={(event) => setRole(event.target.value)} placeholder="Assistant" /></label>
            </div>
          </div>
          <div className="obf-editor-tabbar">
            <div ref={setTabList} role="tablist" aria-label="Bot settings" className="obf-tabs" onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault(); event.stopPropagation();
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              setTab(tabs[next]!.id); buttons[next]?.focus();
            }}>
              <span aria-hidden="true" className="obf-tab-pill" style={{ width: tabPill.width, transform: `translateX(${tabPill.left}px)` }} />
              {tabs.map((entry) => <button key={entry.id} id={`${tabsId}-${entry.id}`} type="button" role="tab" aria-selected={tab === entry.id} aria-controls={`${tabsId}-panel`} tabIndex={tab === entry.id ? 0 : -1} className="obf-tab" onClick={() => setTab(entry.id)}>{entry.label}</button>)}
            </div>
          </div>
          <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} className="obf-editor-panel">
            {tab === "setup" ? <div className="obf-tab-motion" data-motion="">
              <div className="obf-two-column">
                <div className="obf-field">
                  <span id={sectionLabelId} className="obf-label">Section</span>
                  <select aria-labelledby={sectionLabelId} value={sectionDraft !== null ? "__create_section__" : sectionId ?? ""} onChange={(event) => {
                    if (event.target.value === "__create_section__") setSectionDraft("");
                    else { setSectionId(event.target.value || null); setSectionDraft(null); }
                  }}><option value="">Main</option>{sectionOptions.map((section) => <option key={section.id} value={section.id}>{section.name}</option>)}<option value="__create_section__">Create New…</option></select>
                  {sectionDraft !== null ? <div className="obf-section-draft">
                    <Input autoFocus aria-label="New section name" value={sectionDraft} maxLength={80} onChange={(event) => setSectionDraft(event.target.value)} />
                    <div className="obf-inline-row"><Button type="button" size="sm" disabled={pending || !sectionDraft.trim()} onClick={() => void createSection()}>Add section</Button><Button type="button" size="sm" variant="ghost" aria-label="Cancel section creation" disabled={pending} onClick={() => setSectionDraft(null)}>Cancel</Button></div>
                  </div> : null}
                </div>
                <MachineSelect hosts={hosts} value={hostId} onValueChange={setHostId} disabled={pending} />
              </div>
              <p className="obf-hint">State is stored privately in BB. Machine is the default for new conversations.</p>
              <LaunchPresetEditor value={launchPreset} onChange={setLaunchPreset} hostId={hostId} disabled={pending} fallback={fallback} onFallbackChange={setFallback} mode={mode} onModeChange={setMode} />
            </div> : null}
            {skillsMounted ? <div hidden={tab !== "skills"} className="obf-tab-motion" data-motion=""><BotSkillsEditor selected={skillIds} onChange={setSkillIds} disabled={pending} /></div> : null}
            {tab === "context" ? <div className="obf-context-editor obf-tab-motion" data-motion="">
              <div className="obf-context-toolbar">
                <div className="obf-field">
                  <span id={contextDocumentLabelId} className="obf-label">Context document</span>
                  <select aria-labelledby={contextDocumentLabelId} value={stateFile} onChange={(event) => setStateFile(event.target.value as typeof stateFile)}>
                    <option value="SOUL.md">Instructions · SOUL.md</option><option value="MEMORY.md">Memory · MEMORY.md</option><option value="settings.json">Settings · settings.json</option>
                  </select>
                </div>
                <span className="obf-count">{(stateFile === "SOUL.md" ? soul : stateFile === "MEMORY.md" ? memory : settingsText).length}/{stateFile === "SOUL.md" ? SOUL_MAX_CHARS : stateFile === "MEMORY.md" ? MEMORY_MAX_CHARS : 16384}</span>
              </div>
              <textarea aria-label={stateFile} className="obf-context-textarea" value={stateFile === "SOUL.md" ? soul : stateFile === "MEMORY.md" ? memory : settingsText} maxLength={stateFile === "SOUL.md" ? SOUL_MAX_CHARS : stateFile === "MEMORY.md" ? undefined : 16384} disabled={pending} spellCheck={stateFile === "SOUL.md"} onKeyDown={(event) => event.stopPropagation()} onKeyUp={(event) => event.stopPropagation()} onChange={(event) => stateFile === "SOUL.md" ? setSoul(event.target.value) : stateFile === "MEMORY.md" ? setMemory(event.target.value) : setSettingsText(event.target.value)} placeholder={stateFile === "SOUL.md" ? "Personality, perspective, and communication style." : undefined} />
              {stateFile === "MEMORY.md" && memory.length > MEMORY_MAX_CHARS ? <p role="status" className="obf-error">Memory exceeds {MEMORY_MAX_CHARS.toLocaleString("en-US")} characters. Shorten it before saving a memory change. Existing text is kept.</p> : null}
              <p className="obf-hint">Private to this bot. Saved together with the bot; don’t store credentials here.</p>
            </div> : null}
            {tab === "approvals" && editing ? <div className="obf-tab-motion" data-motion=""><ApprovalsPanel bot={target.metadata} /></div> : null}
            {tab === "routines" && editing ? <div className="obf-tab-motion" data-motion=""><RoutinesPanel bot={target.metadata} hostId={hostId} projects={projects} routinesPaused={routinesPaused}
              onResumeRoutines={() => void runPause({ key: "routines", label: "Resume routines", scope: "routines", targetId: target.metadata.id, paused: false })} /></div> : null}
            <div hidden={tab !== "projects"} className="obf-tab-motion" data-motion=""><BotProjectsPanel projects={projects} owners={owners} botNames={botNames} botId={botId} botName={name} hostId={hostId} hosts={hosts} linkedProjectIds={linkedProjectIds} ownedProjectIds={ownedProjectIds} onRoleChange={setProjectRole} onBusyChange={setProjectPending} onDraftChange={setProjectDraft} onCreateProject={onCreateProject} onBrowseProjects={onBrowseProjects} /></div>
          </div>
        </div>
        {error ? <p role="alert" className="obf-editor-error obf-error">{error}</p> : null}
        <DialogFooter className="obf-editor-footer"><Button type="button" variant="ghost" disabled={pending || projectPending} onClick={closeEditor}>Cancel</Button><Button type="button" onClick={() => void submit()} disabled={pending || projectPending || projectDraft || sectionDraft !== null || !name.trim() || (!editing && !hostId)}>{pending ? "Saving…" : editing ? "Save bot" : "Create bot"}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
