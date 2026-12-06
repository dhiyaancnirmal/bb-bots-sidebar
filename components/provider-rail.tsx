// The Provider Rail (OpenMausBot ModelPickerFull/ModelEngineRail anatomy): a vertical rail of the
// four harnesses on the left, and on the right search, the bot's default, pinned models, the pstack
// defaults and the selected harness's catalog with reasoning-effort pills. Picking a row switches:
// on a bots-switchable thread every change stays on this thread; on a native thread a same-harness
// change happens in place and another harness continues in a new segment (Path B).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_searchPickerOptions as searchPickerOptions,
  experimental_useProviders,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, harnessForProvider, harnessOf, joinModel, parseHarness, splitModel, switchBlockCopy, type Harness } from "../lib/switchable/harnesses";
import { buildRailRows, catalogProviderId, favoriteKey, switchOutcome, type Catalog, type RailPath, type RailRow } from "../lib/switchable/rail";
import { BOTS_CHANGED, useHarnessContext, type HarnessContext } from "./harness-switch";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import "../provider-rail.css";

type RailContext = z.infer<typeof rpcContract.provider_rail_context.output>;
export const PROVIDER_RAIL_EVENT = "bots-sidebar:open-provider-rail";

export type ProviderRailRequest = { threadId: string; harness?: Harness };
/** Opens the rail for a thread, optionally on one harness (the failed-turn bar opens the bot's fallback). */
export function requestProviderRail(threadId: string, harness?: Harness) {
  window.dispatchEvent(new CustomEvent<ProviderRailRequest>(PROVIDER_RAIL_EVENT, { detail: { threadId, ...(harness === undefined ? {} : { harness }) } }));
}

function useRailContext(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [value, setValue] = useState<RailContext | null>(null);
  const refresh = useCallback(() => rpc.call("provider_rail_context", { threadId }).then(setValue).catch(() => setValue(null)), [rpc, threadId]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  return { value, setValue };
}

function useCatalogs(path: RailPath | null, environmentId: string | null) {
  const sdk = useSdk();
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    const providerIds = [...new Set(HARNESSES.map((harness) => catalogProviderId(path, harness)))];
    setCatalogs(Object.fromEntries(providerIds.map((id) => [id, "loading" as const])));
    for (const providerId of providerIds) {
      const common = { providerId, preferCached: true, signal: controller.signal };
      (environmentId !== null && environmentId !== "" ? sdk.providers.models({ ...common, environmentId }) : sdk.providers.models(common)).then(
        (result) => { if (!controller.signal.aborted) setCatalogs((current) => ({ ...current, [providerId]: { models: result.models, modelLoadError: result.modelLoadError } })); },
        () => { if (!controller.signal.aborted) setCatalogs((current) => ({ ...current, [providerId]: { failed: "Couldn't list models" } })); },
      );
    }
    return () => controller.abort();
  }, [sdk, path, environmentId]);
  return catalogs;
}

export function effortLabel(effort: string) {
  return effort === "xhigh" ? "X-High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

function HarnessGlyph({ harness, providers }: { harness: Harness; providers: readonly { id: string; logoUrl?: string | null }[] }) {
  const id = HARNESS_SPECS[harness].nativeProviderId;
  const provider = providers.find((entry) => entry.id === id) ?? { id };
  return <ProviderIcon providerKind="agent" provider={provider} className="bpr-glyph" aria-hidden />;
}

type Section = { id: string; title: string; rows: RailRow[] };

export function ProviderRail({ threadId, context, onClose, onSwitched, onMoreOptions, initialHarness }: {
  threadId: string;
  initialHarness?: Harness | undefined;
  context: HarnessContext;
  onClose: () => void;
  onSwitched: (result: { threadId: string; inPlace?: boolean | undefined }) => void;
  onMoreOptions?: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { providers } = experimental_useProviders();
  const { value: rail, setValue: setRail } = useRailContext(threadId);
  const path: RailPath | null = rail?.path ?? (context.execution.providerId === SWITCHABLE_PROVIDER_ID ? "switchable" : null);
  const catalogs = useCatalogs(path, context.environmentId);
  const [query, setQuery] = useState("");
  const [showCapped, setShowCapped] = useState(false);
  const current = context.execution;
  const currentHarness = (path === "switchable" ? splitModel(current.model)?.harness : harnessForProvider(current.providerId)) ?? null;
  const [selected, setSelected] = useState<Harness>(initialHarness ?? currentHarness ?? "claude");
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => path === null ? null : buildRailRows({
    path, catalogs, providers: providers.map((entry) => ({ id: entry.id, available: entry.available })),
    favorites: rail?.favoriteModels ?? [], current, showCapped,
  }), [path, catalogs, providers, rail?.favoriteModels, current, showCapped]);
  // Search reaches every model, capped ones included: the caps only keep them off the default rail.
  const searchRows = useMemo(() => path === null || query.trim() === "" ? null : buildRailRows({
    path, catalogs, providers: providers.map((entry) => ({ id: entry.id, available: entry.available })), favorites: [], current, showCapped: true,
  }), [path, catalogs, providers, current, query]);

  const botDefault = useMemo<RailRow | null>(() => {
    const preset = rail?.botDefault;
    if (!preset || path === null || !rows) return null;
    const harness = harnessOf(preset);
    if (harness === null) return null;
    const model = path === "switchable" && preset.providerId !== SWITCHABLE_PROVIDER_ID ? joinModel(harness, preset.model) : preset.model;
    const providerId = path === "switchable" ? SWITCHABLE_PROVIDER_ID : preset.providerId;
    const found = rows.models[harness].find((entry) => entry.providerId === providerId && entry.model === model);
    return { ...(found ?? { harness, providerId, model, name: splitModel(model)?.native ?? model, efforts: [], available: rows.status[harness].available, reason: rows.status[harness].reason, capped: false, current: false, key: favoriteKey(providerId, model) }), effort: preset.reasoningLevel };
  }, [rail?.botDefault, path, rows]);

  const sections = useMemo<Section[]>(() => {
    if (!rows) return [];
    if (searchRows) {
      const all = HARNESSES.flatMap((harness) => searchRows.models[harness]);
      const found = searchPickerOptions({ options: all, query, getLabel: (row) => row.name, getAliases: (row) => [row.model, HARNESS_SPECS[row.harness].label] });
      return [{ id: "results", title: found.length > 0 ? "Results" : "No models match", rows: [...found] }];
    }
    const out: Section[] = [];
    if (botDefault) out.push({ id: "bot-default", title: "Bot's default", rows: [botDefault] });
    if (rows.favorites.length > 0) out.push({ id: "pinned", title: "Pinned", rows: rows.favorites });
    out.push({ id: "defaults", title: "pstack defaults", rows: rows.defaults });
    out.push({ id: "models", title: `${HARNESS_SPECS[selected].label} models`, rows: rows.models[selected] });
    return out;
  }, [rows, searchRows, query, botDefault, selected]);
  const flat = useMemo(() => sections.flatMap((section) => section.rows.map((row) => ({ section: section.id, row }))), [sections]);
  useEffect(() => { setActive((index) => Math.min(index, Math.max(0, flat.length - 1))); }, [flat.length]);
  useEffect(() => { setActive(0); }, [query, selected]);
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-rail-index="${active}"]`);
    // jsdom has no scrollIntoView.
    if (row && "scrollIntoView" in row) row.scrollIntoView({ block: "nearest" });
  }, [active]);

  const blocked = !context.canSwitch;
  async function choose(row: RailRow, effort = row.effort) {
    if (submitting.current || blocked || !row.available || path === null) return;
    const execution = { providerId: row.providerId, model: row.model, reasoningLevel: effort };
    if (execution.providerId === current.providerId && execution.model === current.model && execution.reasoningLevel === current.reasoningLevel) { onClose(); return; }
    submitting.current = true;
    setPending(row.key);
    setError(null);
    try {
      const result = await rpc.call("harness_switch", { sourceThreadId: threadId, execution: { ...execution, ...(context.execution.permissionMode === undefined ? {} : { permissionMode: context.execution.permissionMode }) } });
      onSwitched(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setPending(null);
    }
  }

  async function pin(row: RailRow, pinned: boolean) {
    const botId = rail?.botId ?? "";
    if (rail === null || botId === "") return;
    try {
      const result = await rpc.call("provider_rail_favorite", { botId, key: row.key, pinned });
      setRail({ ...rail, favoriteModels: result.favoriteModels });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  /**
   * List navigation for the search box and the list only. A focused button inside the list (an
   * effort, a pin) keeps its own Enter and Space; arrows there still move the active row.
   */
  function onKeyDown(event: KeyboardEvent) {
    const target = event.target;
    const onControl = target !== event.currentTarget && target instanceof Element && target.closest("button, a, select, textarea, input") !== null;
    if (onControl && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.key === "ArrowDown") { event.preventDefault(); setActive((index) => Math.min(index + 1, flat.length - 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
    else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      const entry = flat.at(active);
      if (entry !== undefined) { event.preventDefault(); void choose(entry.row); }
    }
  }

  const activeRow = flat.at(active)?.row ?? null;
  const outcome = activeRow !== null && path !== null ? switchOutcome(path, current, activeRow) : null;
  const hint = blocked ? switchBlockCopy(context.switchBlock)
    : outcome === "next-turn" && activeRow !== null ? `Stays on this thread. Your next message runs on ${HARNESS_SPECS[activeRow.harness].label}, with recent messages handed over.`
    : outcome === "new-segment" ? "Continues in a new thread in the same workspace. Earlier messages stay above it."
    : "Changes the model on this thread. Nothing new is created.";
  let index = -1;

  return <Dialog open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="bpr-dialog sm:max-w-[600px]">
      <div className="bpr-root" data-path={path ?? "loading"}>
        <nav className="bpr-rail" aria-label="Harnesses">
          {HARNESSES.map((harness) => {
            const status = rows?.status[harness];
            const unavailable = status !== undefined && !status.loading && !status.available;
            return <button key={harness} type="button" className="bpr-rail-button" aria-pressed={selected === harness && query === ""}
              aria-label={`${HARNESS_SPECS[harness].label}${currentHarness === harness ? " (current)" : ""}${unavailable ? `: ${status.reason}` : ""}`}
              title={unavailable ? `${HARNESS_SPECS[harness].label} · ${status.reason}` : HARNESS_SPECS[harness].label}
              data-unavailable={unavailable ? true : undefined}
              onClick={() => { setQuery(""); setSelected(harness); }}>
              <HarnessGlyph harness={harness} providers={providers} />
              <span className="bpr-dot" data-state={status?.loading === true ? "loading" : status?.available === true ? "ok" : "off"} aria-hidden />
            </button>;
          })}
        </nav>
        <div className="bpr-pane">
          <header className="bpr-header">
            <DialogTitle className="bpr-title">Switch model</DialogTitle>
            <DialogDescription className="bpr-subtitle">{path === "switchable" ? "Switchable · one thread across harnesses" : "Native provider"}</DialogDescription>
          </header>
          <input className="bpr-search" type="search" autoFocus placeholder="Search models" aria-label="Search models" value={query}
            onChange={(event) => setQuery(event.target.value)} aria-controls="bpr-list" onKeyDown={onKeyDown} />
          <div className="bpr-list" id="bpr-list" ref={listRef} role="listbox" onKeyDown={onKeyDown} aria-label="Models" aria-activedescendant={flat.at(active) === undefined ? undefined : `bpr-row-${active}`}>
            {!rows ? <p className="bpr-empty">Loading models…</p> : sections.map((section) => <section key={section.id} className="bpr-section" aria-label={section.title}>
              <h3 className="bpr-section-title">{section.title}</h3>
              {section.id === "models" && rows.status[selected].loading ? <p className="bpr-empty">Loading {HARNESS_SPECS[selected].label} models…</p> : null}
              {section.id === "models" && !rows.status[selected].loading && !rows.status[selected].available ? <p className="bpr-empty">{rows.status[selected].reason}</p> : null}
              {section.rows.map((row) => {
                index += 1;
                const rowIndex = index;
                const pinned = rail?.favoriteModels.includes(row.key) ?? false;
                const disabled = blocked || !row.available || pending !== null;
                return <div key={`${section.id}:${row.key}`} id={`bpr-row-${rowIndex}`} data-rail-index={rowIndex} role="option" aria-selected={rowIndex === active}
                  aria-disabled={disabled || undefined} className="bpr-row" data-active={rowIndex === active || undefined} data-current={row.current || undefined}
                  data-unavailable={!row.available || undefined} onMouseMove={() => setActive(rowIndex)} onClick={() => { void choose(row); }}>
                  <span className="bpr-row-glyph" aria-hidden><HarnessGlyph harness={row.harness} providers={providers} /></span>
                  <span className="bpr-row-text">
                    <span className="bpr-row-name">{row.name}{row.current ? <span className="bpr-row-current"> · Current</span> : null}</span>
                    <span className="bpr-row-meta">{row.reason ?? (section.id === "defaults" || section.id === "results" || section.id === "pinned" || section.id === "bot-default" ? HARNESS_SPECS[row.harness].label : null)}</span>
                  </span>
                  {row.available && row.efforts.length > 1 ? <span className="bpr-efforts" role="group" aria-label={`${row.name} reasoning effort`}>
                    {row.efforts.map((effort) => <button key={effort} type="button" className="bpr-effort" aria-pressed={effort === row.effort}
                      disabled={disabled} onClick={(event) => { event.stopPropagation(); void choose(row, effort); }}>{effortLabel(effort)}</button>)}
                  </span> : row.available && row.efforts.length === 1 ? row.efforts.map((effort) => <span key={effort} className="bpr-effort-static">{effortLabel(effort)}</span>) : null}
                  {(rail?.botId ?? "") !== "" && row.available ? <button type="button" className="bpr-pin" aria-pressed={pinned} data-pinned={pinned || undefined}
                    aria-label={pinned ? `Unpin ${row.name}` : `Pin ${row.name}`} onClick={(event) => { event.stopPropagation(); void pin(row, !pinned); }}>
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden><path d="M8 1.75l1.86 3.77 4.16.6-3.01 2.94.71 4.14L8 11.25l-3.72 1.95.71-4.14L1.98 6.12l4.16-.6L8 1.75z" /></svg>
                  </button> : null}
                  {pending === row.key ? <span className="bpr-spinner" aria-label="Switching" role="status" /> : null}
                </div>;
              })}
            </section>)}
          </div>
          {error === null || error === "" ? null : <p role="alert" className="bpr-error">{error}</p>}
          <footer className="bpr-footer">
            <span className="bpr-hint" role="status">{hint}</span>
            <span className="bpr-footer-actions">
              <label className="bpr-toggle"><input type="checkbox" checked={showCapped} onChange={(event) => setShowCapped(event.target.checked)} />Show max effort</label>
              {onMoreOptions ? <button type="button" className="bpr-link" onClick={onMoreOptions}>More options…</button> : null}
            </span>
          </footer>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}

function ProviderRailLoader({ threadId, harness, onClose }: { threadId: string; harness?: Harness | undefined; onClose: () => void }) {
  const navigate = useBbNavigate();
  const { context, loaded, refresh } = useHarnessContext(threadId);
  useEffect(() => { if (loaded && !context) onClose(); }, [context, loaded, onClose]);
  if (!context) return null;
  return <ProviderRail threadId={threadId} context={context} onClose={onClose} initialHarness={harness}
    onSwitched={(result) => { onClose(); void refresh(); if (result.threadId !== threadId) navigate.toThread(result.threadId); }} />;
}

/** App-level recipient for ⌘⇧H, the thread menu's Switch harness action and the header pill. */
export function ProviderRailOverlay() {
  const [request, setRequest] = useState<ProviderRailRequest | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : null;
      const field = (name: string): unknown => typeof detail === "object" && detail !== null ? Reflect.get(detail, name) : null;
      const threadId = field("threadId");
      const harness = parseHarness(field("harness"));
      if (typeof threadId === "string" && threadId !== "") setRequest({ threadId, ...(harness === null ? {} : { harness }) });
    };
    window.addEventListener(PROVIDER_RAIL_EVENT, open);
    return () => window.removeEventListener(PROVIDER_RAIL_EVENT, open);
  }, []);
  const close = useCallback(() => setRequest(null), []);
  return request ? <ProviderRailLoader key={`${request.threadId}:${request.harness ?? ""}`} threadId={request.threadId} harness={request.harness} onClose={close} /> : null;
}
