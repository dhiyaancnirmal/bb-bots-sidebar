// The bot editor's Routines tab (GrokBots v2 Wave 3): the bot's scheduled prompts on BB Automations.
// Changes here save at once through the routine RPCs; they are not part of the editor's Save.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { BotMetadata, RoutineExecution, RoutineRunView, RoutineView, rpcContract } from "../contract";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { routineStatusLine, WEEKDAYS } from "../lib/routines";
import { emptyForm, formFromView, isTimezone, localTimezone, nextRuns, PRESETS, runTime, triggerLabel, triggerOf, type RoutineForm } from "../lib/routine-form";

type RoutineSave = Omit<z.input<typeof rpcContract.routine_create.input>, "botId">;
type ListResult = z.infer<typeof rpcContract.routines_list.output>;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const clock = (at: number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
const TIMEZONES = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } })();
const PERMISSION_MODES: readonly string[] = ["accept-edits", "auto", "full"];
const RUN_LABELS = { quiet: "Nothing new", failed: "Failed", skipped: "Skipped", running: "Running" } as const;

export function RoutinesPanel({ bot, hostId, projects, routinesPaused, onResumeRoutines }: {
  bot: BotMetadata; hostId: string; projects: { id: string; name: string }[];
  /** The bot is paused, or its routines are: nothing runs until resumed. */
  routinesPaused: "bot" | "routines" | null;
  onResumeRoutines: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<ListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ view: RoutineView | null } | null>(null);
  const [history, setHistory] = useState<{ automationId: string; runs: RoutineRunView[] } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  // Only the newest list request may land: an older one finishing late never overwrites a newer result.
  const fetchSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++fetchSeq.current;
    return rpc.call("routines_list", { botId: bot.id }).then((result) => { if (seq !== fetchSeq.current) return; setData(result); setNow(Date.now()); }, (cause: unknown) => { if (seq === fetchSeq.current) setError(errorText(cause)); });
  }, [rpc, bot.id]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime("project-bots-changed", () => { void refresh(); });
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 60_000); return () => window.clearInterval(timer); }, []);
  const linked = projects.filter((project) => bot.linkedProjectIds.includes(project.id));

  async function act(key: string, run: () => Promise<unknown>) {
    if (busy !== null) return;
    setBusy(key); setError(null); setNotice(null);
    try { await run(); await refresh(); } catch (cause) { setError(errorText(cause)); } finally { setBusy(null); }
  }
  async function toggleHistory(view: RoutineView) {
    if (history?.automationId === view.automationId) { setHistory(null); return; }
    try { setHistory({ automationId: view.automationId, ...(await rpc.call("routine_runs", { botId: bot.id, automationId: view.automationId, limit: 20 })) }); }
    catch (cause) { setError(errorText(cause)); }
  }
  const save = async (input: RoutineSave & { botId: string }, automationId: string | null) => {
    if (automationId !== null) await rpc.call("routine_update", { ...input, automationId, expectedRevision: editing?.view?.revision ?? 0 });
    else await rpc.call("routine_create", input);
    await refresh();
  };

  return <div className="obf-routines">
    <div className="obf-routines-head">
      <div className="obf-routines-intro">
        <p className="obf-routines-title">Routines</p>
        <p className="obf-hint">Prompts {bot.name} runs on a schedule. Saved as you change them.</p>
      </div>
      <Button type="button" size="sm" variant="outline" disabled={data?.available !== true || busy !== null} onClick={() => { setEditing({ view: null }); }}>New routine</Button>
    </div>
    {data && !data.available ? <p role="status" className="obf-banner">{data.reason ?? "BB's Automations plugin is unavailable."}</p> : null}
    {routinesPaused !== null ? <div role="status" className="obf-banner obf-banner-row">
      <span>{routinesPaused === "bot" ? `${bot.name} is paused, so no routine runs.` : "Routines are paused. Nothing runs until you resume them."}</span>
      {routinesPaused === "routines" ? <Button type="button" size="sm" variant="ghost" onClick={onResumeRoutines}>Resume routines</Button> : null}
    </div> : null}
    {error !== null ? <p role="alert" className="obf-error">{error}</p> : null}
    {notice !== null ? <p role="status" className="obf-hint">{notice}</p> : null}
    {!data ? <p className="obf-hint">Loading routines…</p> : data.routines.length === 0 ? <div className="obf-routines-empty">
      <p className="obf-routines-empty-title">No routines yet</p>
      <p className="obf-hint">A morning inbox sweep, a weekly review, a check on CI. Quiet routines stay out of your unread list when there is nothing new.</p>
    </div> : <ul className="obf-routine-list" aria-label={`${bot.name}'s routines`}>
      {data.routines.map((view) => {
        const project = linked.find((entry) => entry.id === view.projectId);
        const upcoming = view.enabled && view.trigger ? (() => { try { return nextRuns(view.trigger, now, 3); } catch { return []; } })() : [];
        const timezone = view.trigger?.triggerType === "schedule" ? view.trigger.timezone : null;
        const rowBusy = busy?.endsWith(view.automationId) ?? false;
        const state = view.problem !== null ? "Unavailable" : view.pausedByHold ? "Held by pause" : view.enabled ? null : "Off";
        return <li key={view.automationId} className="obf-routine" data-off={view.enabled ? undefined : ""}>
          <div className="obf-routine-main">
            <div className="obf-routine-heading">
              <span className="obf-routine-name" title={view.name}>{view.name}</span>
              {state !== null ? <span className="obf-routine-state">{state}</span> : null}
            </div>
            <p className="obf-routine-meta">
              {triggerLabel(view.trigger)}{timezone !== null ? <> · <span className="obf-routine-tz">{timezone}</span></> : null}
              {" · "}{view.target === "main" ? "In the conversation" : project ? `Fresh thread in ${project.name}` : "Fresh thread"}
            </p>
            {upcoming.length > 0 ? <p className="obf-routine-next"><span className="obf-routine-next-label">Next</span> {upcoming.map((at) => runTime(at, now)).join(" · ")}</p> : null}
            <p className="obf-routine-last" data-status={view.lastRun?.status}>{routineStatusLine(view.lastRun, now, clock)}{(view.lastError ?? "") !== "" && view.lastRun?.status !== "quiet" ? ` · ${view.lastError ?? ""}` : ""}</p>
          </div>
          <label className="obf-routine-quiet">
            <input type="checkbox" checked={view.quietEnabled} disabled={rowBusy || view.problem !== null || !view.trigger} aria-label={`Quiet when nothing new: ${view.name}`}
              onChange={(event) => {
                const quietEnabled = event.target.checked;
                void act(`quiet:${view.automationId}`, () => rpc.call("routine_set_quiet", { botId: bot.id, automationId: view.automationId, quietEnabled }));
              }} />
            <span>Quiet</span>
          </label>
          <div className="obf-routine-actions" role="group" aria-label={`${view.name} actions`}>
            <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy) || !data.available || Boolean(view.problem) || routinesPaused === "bot"} onClick={() => void act(`run:${view.automationId}`, async () => { const result = await rpc.call("routine_run_now", { botId: bot.id, automationId: view.automationId }); if (result.joined === true) setNotice(`“${view.name}” is already running; it was not started again.`); })}>{busy === `run:${view.automationId}` ? "Starting…" : "Run now"}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy) || !data.available || Boolean(view.problem) || (!view.enabled && Boolean(routinesPaused))} onClick={() => void act(`toggle:${view.automationId}`, () => rpc.call("routine_set_enabled", { botId: bot.id, automationId: view.automationId, enabled: !view.enabled }))}>{view.enabled ? "Pause" : "Resume"}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy) || !data.available || !view.trigger} onClick={() => { setEditing({ view }); }}>Edit</Button>
            <Button type="button" size="sm" variant="ghost" aria-expanded={history?.automationId === view.automationId} onClick={() => void toggleHistory(view)}>History</Button>
            <Button type="button" size="sm" variant="ghost" className="obf-danger-text" disabled={Boolean(busy)} onClick={() => { if (window.confirm(`Delete “${view.name}”? It stops running and leaves BB's Automations too.`)) void act(`delete:${view.automationId}`, () => rpc.call("routine_delete", { botId: bot.id, automationId: view.automationId })); }}>Delete</Button>
          </div>
          {history?.automationId === view.automationId ? <ol className="obf-routine-history" aria-label={`${view.name} run history`}>
            {history.runs.length > 0 ? history.runs.map((run) => <li key={run.runKey} data-status={run.status}>
              <span className="obf-routine-history-status">{run.status === "reported" ? (run.manual ? "Test run" : "Reported") : RUN_LABELS[run.status]}</span>
              <time dateTime={new Date(run.startedAt).toISOString()}>{clock(run.startedAt)}</time>
              {run.summary !== null && run.summary !== "" ? <span className="obf-routine-history-summary" title={run.summary}>{run.summary}</span> : null}
            </li>) : <li className="obf-hint">No runs yet.</li>}
          </ol> : null}
        </li>;
      })}
    </ul>}
    {editing && data ? <RoutineDialog key={editing.view?.automationId ?? "new"} bot={bot} hostId={hostId} linked={linked} view={editing.view} defaults={data.defaults} hasConversation={data.mainThreadId !== null}
      onClose={() => { setEditing(null); }} onSave={async (input) => { await save({ ...input, botId: bot.id }, editing.view?.automationId ?? null); setEditing(null); }} /> : null}
  </div>;
}

function RoutineDialog({ bot, hostId, linked, view, defaults, hasConversation, onClose, onSave }: {
  bot: BotMetadata; hostId: string; linked: { id: string; name: string }[]; view: RoutineView | null; defaults: RoutineExecution | null; hasConversation: boolean;
  onClose: () => void;
  onSave: (input: RoutineSave) => Promise<void>;
}) {
  const [form, setForm] = useState<RoutineForm>(() => view ? formFromView(view, defaults) : { ...emptyForm(defaults), target: hasConversation ? "main" : "fresh" });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), prompt: useId(), preset: useId(), tz: useId(), tzList: useId(), target: useId(), project: useId() };
  const set = <K extends keyof RoutineForm>(key: K, value: RoutineForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const routing = hostId !== "" ? { routing: { kind: "host" as const, hostId } } : {};
  const preview = useMemo(() => {
    try { return { runs: nextRuns(triggerOf(form), Date.now(), 3), error: null }; }
    catch (cause) { return { runs: [], error: errorText(cause) }; }
  }, [form]);
  const execution = form.execution;
  async function submit() {
    if (pending) return;
    setError(null);
    try {
      if (form.name.trim() === "") throw new Error("Name the routine.");
      if (form.prompt.trim() === "") throw new Error("Write what the routine should do.");
      const fresh = form.target === "fresh";
      if (fresh && ((execution?.providerId ?? "") === "" || execution?.model === "")) throw new Error("Choose a model.");
      const trigger = triggerOf(form);
      setPending(true);
      // A conversation routine runs with the conversation's own harness and model, so it sends none.
      await onSave({ name: form.name.trim(), prompt: form.prompt.trim(), trigger, target: form.target, ...(fresh && form.projectId !== null && form.projectId !== "" ? { projectId: form.projectId } : {}), ...(fresh && execution ? { execution } : {}), quietEnabled: form.quietEnabled });
    } catch (cause) { setError(errorText(cause)); } finally { setPending(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent className="obf-routine-dialog obf-editor max-h-[calc(100dvh-48px)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{view ? "Edit routine" : "New routine"}</DialogTitle>
        <DialogDescription>{bot.name} runs this prompt on its schedule, with its own identity and memory.</DialogDescription>
      </DialogHeader>
      <form className="obf-routine-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <fieldset disabled={pending}>
          <label className="obf-field" htmlFor={ids.name}><span className="obf-label">Name</span><Input id={ids.name} autoFocus value={form.name} maxLength={200} placeholder="Morning inbox sweep" onChange={(event) => set("name", event.target.value)} /></label>
          <label className="obf-field" htmlFor={ids.prompt}><span className="obf-label">Prompt</span>
            <textarea id={ids.prompt} value={form.prompt} maxLength={20_000} rows={5} placeholder="Check my inbox and calendar. Tell me only what needs me today." onKeyDown={(event) => event.stopPropagation()} onChange={(event) => set("prompt", event.target.value)} />
          </label>
          <div className="obf-two-column">
            <label className="obf-field" htmlFor={ids.preset}><span className="obf-label">Repeats</span>
              <select id={ids.preset} value={form.preset} onChange={(event) => { const preset = PRESETS.find((entry) => entry.id === event.target.value); if (preset) set("preset", preset.id); }}>{PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select>
            </label>
            {form.preset === "once" ? <label className="obf-field"><span className="obf-label">Runs at</span><Input type="datetime-local" value={form.onceAt} onChange={(event) => set("onceAt", event.target.value)} /></label>
              : form.preset === "interval" ? <div className="obf-field"><span className="obf-label">Every</span><div className="obf-inline-row">
                <select aria-label="Interval" value={form.every} onChange={(event) => set("every", Number(event.target.value))}>{(form.unit === "minutes" ? [5, 10, 15, 20, 30] : [1, 2, 3, 4, 6, 8, 12]).map((value) => <option key={value} value={value}>{value}</option>)}</select>
                <select aria-label="Interval unit" value={form.unit} onChange={(event) => { const unit = event.target.value === "hours" ? "hours" : "minutes"; setForm((current) => ({ ...current, unit, every: unit === "minutes" ? 30 : 1 })); }}><option value="minutes">minutes</option><option value="hours">hours</option></select>
              </div></div>
              : form.preset === "custom" ? <label className="obf-field"><span className="obf-label">Cron</span><Input value={form.cron} spellCheck={false} className="obf-mono" placeholder="0 9 * * 1-5" onChange={(event) => set("cron", event.target.value)} /></label>
              : <label className="obf-field"><span className="obf-label">Time</span><Input type="time" value={form.time} onChange={(event) => set("time", event.target.value)} /></label>}
          </div>
          {form.preset === "weekly" ? <div className="obf-field"><span className="obf-label">Day</span><div className="obf-weekdays" role="radiogroup" aria-label="Day of the week">
            {WEEKDAYS.map((label, index) => <button key={label} type="button" role="radio" aria-checked={form.weekday === index} className="obf-weekday" onClick={() => set("weekday", index)}>{label}</button>)}
          </div></div> : null}
          {form.preset === "monthly" ? <label className="obf-field"><span className="obf-label">Day of the month</span>
            <select value={String(form.monthDay)} onChange={(event) => set("monthDay", event.target.value === "last" ? "last" : Number(event.target.value))}>
              {Array.from({ length: 28 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}<option value="last">Last day</option>
            </select>
          </label> : null}
          {form.preset !== "once" ? <label className="obf-field" htmlFor={ids.tz}><span className="obf-label">Timezone</span>
            <Input id={ids.tz} list={ids.tzList} value={form.timezone} spellCheck={false} aria-invalid={!isTimezone(form.timezone)} onChange={(event) => set("timezone", event.target.value)} />
            <datalist id={ids.tzList}>{TIMEZONES.map((zone) => <option key={zone} value={zone} />)}</datalist>
            {form.timezone !== localTimezone() ? <button type="button" className="obf-link-button" onClick={() => set("timezone", localTimezone())}>Use {localTimezone()}</button> : null}
          </label> : null}
          <p className="obf-routine-preview" aria-live="polite">{preview.error !== null ? <span className="obf-error">{preview.error}</span> : preview.runs.length > 0 ? <><span className="obf-routine-next-label">Next</span> {preview.runs.map((at) => runTime(at, Date.now())).join(" · ")}</> : null}</p>
          <div className="obf-two-column">
            <label className="obf-field" htmlFor={ids.target}><span className="obf-label">Runs in</span>
              <select id={ids.target} value={form.target} onChange={(event) => { set("target", event.target.value === "main" ? "main" : "fresh"); }}>
                <option value="main" disabled={!hasConversation}>{bot.name}'s conversation</option><option value="fresh">A fresh thread each time</option>
              </select>
            </label>
            {form.target === "fresh" ? <label className="obf-field" htmlFor={ids.project}><span className="obf-label">Project</span>
              <select id={ids.project} value={form.projectId ?? ""} onChange={(event) => { set("projectId", event.target.value === "" ? null : event.target.value); }}>
                <option value="">Personal</option>{linked.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label> : null}
          </div>
          <div className="obf-row-group">
            {form.target === "main" ? <div className="obf-settings-row">
              <span className="obf-settings-row-label">Model</span>
              <span className="obf-settings-row-value obf-hint">Runs with the conversation's current harness and model</span>
            </div> : <>
            <div className="obf-settings-row obf-settings-row-control">
              <span className="obf-settings-row-label">Model</span>
              <div className="obf-settings-row-value obf-picker-field">
                <ProviderModelPicker value={execution ? { providerId: execution.providerId, model: execution.model, reasoningLevel: execution.reasoningLevel, ...(execution.serviceTier === undefined ? {} : { serviceTier: execution.serviceTier }) } : { providerId: "", model: "", reasoningLevel: "medium" }} {...routing} disabled={pending || hostId === ""} className="obf-picker-control max-w-full"
                  onChange={(selection) => setForm((current) => ({ ...current, execution: { providerId: selection.providerId, model: selection.model, reasoningLevel: selection.reasoningLevel, ...((selection.serviceTier ?? "") === "" ? {} : { serviceTier: selection.serviceTier ?? "" }), permissionMode: current.execution?.providerId === selection.providerId ? current.execution.permissionMode : "accept-edits" } }))} />
              </div>
            </div>
            {(execution?.providerId ?? "") !== "" && execution ? <div className="obf-settings-row obf-settings-row-control">
              <span className="obf-settings-row-label">Permission mode</span>
              <div className="obf-settings-row-value obf-picker-field">
                <PermissionModePicker providerId={execution.providerId} value={execution.permissionMode} {...routing} disabled={pending || hostId === ""} align="start"
                  onChange={(permissionMode) => { if (PERMISSION_MODES.includes(permissionMode)) setForm((current) => current.execution ? { ...current, execution: { ...current.execution, permissionMode } } : current); }} />
              </div>
            </div> : null}
            </>}
            <label className="obf-check-row obf-settings-row">
              <div><span className="obf-check-label">Quiet when nothing new</span><span className="obf-check-description">No unread dot or notification when the run has nothing to report</span></div>
              <input type="checkbox" checked={form.quietEnabled} onChange={(event) => set("quietEnabled", event.target.checked)} />
            </label>
          </div>
        </fieldset>
        {error !== null ? <p role="alert" className="obf-error">{error}</p> : null}
        <DialogFooter><Button type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button><Button type="submit" disabled={pending}>{pending ? "Saving…" : view ? "Save routine" : "Create routine"}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
