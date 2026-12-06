// Turns BB's provider directory and model catalogs into the Provider Rail's rows. Pure, so the
// availability and cap rules are tested without rendering.
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, harnessOf, splitModel, type Harness } from "./harnesses";
import { PSTACK_DEFAULTS, favoriteKey, isCappedEffort, isCappedModel, matchCatalogModel, parseFavoriteKey, presetExecution } from "./rail";

export type RailPath = "switchable" | "native";
export type CatalogModel = {
  id: string; displayName: string; isDefault?: boolean; defaultReasoningEffort?: string;
  supportedReasoningEfforts?: readonly { reasoningEffort: string }[];
};
export type Catalog = { models: readonly CatalogModel[]; modelLoadError?: { code: string; detail?: string | null } | null } | "loading" | { failed: string };
export type ProviderAvailability = { id: string; available: boolean };

export type RailRow = {
  key: string;
  harness: Harness;
  providerId: string;
  model: string;
  name: string;
  efforts: string[];
  effort: string;
  available: boolean;
  reason: string | null;
  capped: boolean;
  current: boolean;
};

export type HarnessStatus = { available: boolean; loading: boolean; reason: string | null };

export type RailInput = {
  path: RailPath;
  catalogs: Readonly<Record<string, Catalog>>;
  providers: readonly ProviderAvailability[];
  favorites: readonly string[];
  current: { providerId: string; model: string; reasoningLevel: string };
  /** Show `max` effort and capped models outside search (pstack hard caps keep them off by default). */
  showCapped?: boolean;
};

const DEFAULT_EFFORTS = ["low", "medium", "high"];

/** The provider whose catalog lists a harness's models on this path. */
export function catalogProviderId(path: RailPath, harness: Harness): string {
  return path === "switchable" ? SWITCHABLE_PROVIDER_ID : HARNESS_SPECS[harness].nativeProviderId;
}

function loadErrorCopy(code: string): string {
  switch (code) {
    case "auth_required": return "Sign in on this machine";
    case "missing_executable": return "Not installed on this machine";
    case "timeout": return "Didn't answer in time";
    case "provider_unavailable": return "Unavailable on this machine";
    default: return "Couldn't list models";
  }
}

export function harnessStatus(input: RailInput, harness: Harness): HarnessStatus {
  const providerId = catalogProviderId(input.path, harness);
  const provider = input.providers.find((entry) => entry.id === providerId);
  if (provider && !provider.available) return { available: false, loading: false, reason: "Unavailable on this machine" };
  const catalog = input.catalogs[providerId];
  if (catalog === undefined || catalog === "loading") return { available: true, loading: true, reason: null };
  if ("failed" in catalog) return { available: false, loading: false, reason: catalog.failed };
  if (input.path === "native" && catalog.modelLoadError) return { available: false, loading: false, reason: loadErrorCopy(catalog.modelLoadError.code) };
  const models = harnessModels(input, harness);
  if (!models.length) return { available: false, loading: false, reason: input.path === "switchable" ? "Not signed in or not installed on this machine" : "No models on this machine" };
  return { available: true, loading: false, reason: null };
}

function harnessModels(input: RailInput, harness: Harness): readonly CatalogModel[] {
  const catalog = input.catalogs[catalogProviderId(input.path, harness)];
  if (!catalog || catalog === "loading" || "failed" in catalog) return [];
  return input.path === "switchable" ? catalog.models.filter((model) => splitModel(model.id)?.harness === harness) : catalog.models;
}

function efforts(model: CatalogModel | null, showCapped: boolean): string[] {
  const listed = model?.supportedReasoningEfforts?.map((entry) => entry.reasoningEffort) ?? [];
  const all = listed.length ? listed : DEFAULT_EFFORTS;
  return all.filter((effort) => effort !== "none" && (showCapped || !isCappedEffort(effort)));
}

function displayName(path: RailPath, harness: Harness, model: CatalogModel): string {
  const label = HARNESS_SPECS[harness].label;
  // Switchable catalog names read "Codex · GPT-6.2 Sol"; the harness is already on the rail.
  return path === "switchable" && model.displayName.startsWith(`${label} · `) ? model.displayName.slice(label.length + 3) : model.displayName;
}

function isCurrent(input: RailInput, providerId: string, model: string) {
  return input.current.providerId === providerId && input.current.model === model;
}

function row(input: RailInput, harness: Harness, model: CatalogModel, status: HarnessStatus, effort?: string | null): RailRow {
  const providerId = catalogProviderId(input.path, harness);
  const list = efforts(model, Boolean(input.showCapped));
  const preferred = effort && list.includes(effort) ? effort : model.defaultReasoningEffort && list.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : list.includes("medium") ? "medium" : list[0] ?? "medium";
  return {
    key: favoriteKey(providerId, model.id), harness, providerId, model: model.id, name: displayName(input.path, harness, model),
    efforts: list, effort: isCurrent(input, providerId, model.id) && list.includes(input.current.reasoningLevel) ? input.current.reasoningLevel : preferred,
    available: status.available, reason: status.reason, capped: isCappedModel(model.id) || isCappedModel(model.displayName),
    current: isCurrent(input, providerId, model.id),
  };
}

export type RailRows = {
  status: Record<Harness, HarnessStatus>;
  /** pstack defaults, one per harness, in rail order; unmatched ones dimmed with the reason. */
  defaults: RailRow[];
  favorites: RailRow[];
  models: Record<Harness, RailRow[]>;
  currentHarness: Harness | null;
};

export function buildRailRows(input: RailInput): RailRows {
  const status = Object.fromEntries(HARNESSES.map((harness) => [harness, harnessStatus(input, harness)])) as Record<Harness, HarnessStatus>;
  const models = Object.fromEntries(HARNESSES.map((harness) => [harness,
    harnessModels(input, harness).map((model) => row(input, harness, model, status[harness]))
      .filter((entry) => input.showCapped || !entry.capped || entry.current),
  ])) as Record<Harness, RailRow[]>;
  const defaults = PSTACK_DEFAULTS.map((preset) => {
    const status_ = status[preset.harness];
    const match = matchCatalogModel(harnessModels(input, preset.harness), preset, input.path);
    if (match) return row(input, preset.harness, match, status_, preset.reasoningLevel);
    const execution = presetExecution(preset, input.path);
    return {
      key: favoriteKey(execution.providerId, execution.model), harness: preset.harness, providerId: execution.providerId, model: execution.model,
      name: preset.label, efforts: preset.reasoningLevel ? [preset.reasoningLevel] : [], effort: execution.reasoningLevel,
      available: false, capped: false, current: false,
      reason: status_.loading ? null : status_.reason ?? "Not in this machine's catalog",
    } satisfies RailRow;
  });
  const all = HARNESSES.flatMap((harness) => models[harness]);
  const favorites = input.favorites.flatMap((key) => {
    const parsed = parseFavoriteKey(key);
    if (!parsed) return [];
    const found = all.find((entry) => entry.key === key);
    if (found) return [found];
    const harness = harnessOf(parsed);
    // A pin for the other path (a native pin on a switchable thread) is not offered here.
    if (!harness || catalogProviderId(input.path, harness) !== parsed.providerId) return [];
    return [{ key, harness, providerId: parsed.providerId, model: parsed.model, name: splitModel(parsed.model)?.native ?? parsed.model, efforts: [], effort: "medium", available: false, reason: status[harness].loading ? null : "Not in this machine's catalog", capped: false, current: false }];
  });
  return { status, defaults, favorites, models, currentHarness: harnessOf(input.current) };
}

/** The execution a row submits, with the effort the person picked. */
export function rowExecution(row: RailRow, effort = row.effort) {
  return { providerId: row.providerId, model: row.model, reasoningLevel: effort };
}

/** "Stays on this thread" vs. a new segment: what picking a row will do. */
export function switchOutcome(path: RailPath, current: { providerId: string; model: string }, target: { providerId: string; model: string }): "in-place" | "next-turn" | "new-segment" {
  if (target.providerId !== current.providerId) return "new-segment";
  if (path === "switchable" && splitModel(target.model)?.harness !== splitModel(current.model)?.harness) return "next-turn";
  return "in-place";
}
