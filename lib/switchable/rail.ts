// Provider Rail data: pstack default presets, hard caps, favorites, catalog matching, and the rows
// BB's provider directory and model catalogs turn into. Pure, shared by the server (favorites) and
// the app (the rail itself), so the availability and cap rules are tested without rendering.
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, byHarness, harnessOf, joinModel, splitModel, withoutHarnessPrefix, type Harness } from "./harnesses";

export type RailPath = "switchable" | "native";
type RailPreset = { harness: Harness; providerId: string; model: string; reasoningLevel: string | null; label: string };

/**
 * The tuples ~/.agents/pstack-models.md routes work to, as of 2026-12-05: one per harness, the
 * first uncapped one a role names, in rail order. A plugin server must not read a person's home
 * directory, so the defaults are a snapshot.
 */
export const PSTACK_DEFAULTS = [
  { harness: "claude", providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", label: "Claude Opus 5.5" },
  { harness: "codex", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", label: "GPT-6.2 Sol" },
  { harness: "antigravity", providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high", label: "Gemini 4 Neon" },
  { harness: "devin", providerId: "acp-devin", model: "swe-2-1-medium", reasoningLevel: null, label: "SWE-2.1 Medium" },
] as const satisfies readonly RailPreset[];

/** Claude Fable, GPT Astra, SWE-2 Flash and `max` effort (and the levels above it) stay off the default rail (pstack hard caps). */
const CAPPED_MODELS = [/fable/i, /astra/i, /swe[-_ ]?2[-_. ]?flash/i];
export const isCappedModel = (model: string) => CAPPED_MODELS.some((pattern) => pattern.test(model));
// Codex lists `ultra` above `max` ("maximum reasoning with automatic task delegation").
export const isCappedEffort = (level: string) => level === "max" || level === "ultra" || level === "ultracode";

/** The execution a preset stands for on a thread's path. */
export function presetExecution(preset: RailPreset, path: RailPath) {
  const reasoningLevel = preset.reasoningLevel ?? "medium";
  return path === "switchable"
    ? { providerId: SWITCHABLE_PROVIDER_ID, model: joinModel(preset.harness, preset.model), reasoningLevel }
    : { providerId: preset.providerId, model: preset.model, reasoningLevel };
}

/** Favorite keys are `<providerId>|<model>`; newest pin first, at most 12. */
const FAVORITES_MAX = 12;
export const favoriteKey = (providerId: string, model: string) => `${providerId}|${model}`;
function parseFavoriteKey(key: string): { providerId: string; model: string } | null {
  const at = key.indexOf("|");
  return at > 0 && at < key.length - 1 ? { providerId: key.slice(0, at), model: key.slice(at + 1) } : null;
}
export function toggleFavorite(current: readonly string[], key: string, pinned: boolean): string[] {
  if (!parseFavoriteKey(key)) throw new Error("Choose a model to pin.");
  const rest = current.filter((entry) => entry !== key);
  if (!pinned) return rest;
  if (rest.length >= FAVORITES_MAX) throw new Error(`Pin at most ${FAVORITES_MAX} models. Unpin one first.`);
  return [key, ...rest];
}

/** Leading words that only name the harness (squashed), longest first. */
const HARNESS_WORDS: Readonly<Record<Harness, readonly string[]>> = {
  claude: ["claudecode", "claude", "anthropic"],
  codex: ["codex", "openai"],
  antigravity: ["antigravity", "google"],
  devin: ["devin", "cognition"],
};

/** A model name with the `<Harness> · ` prefix and leading harness words removed, squashed. */
function bareName(value: string, harness: Harness): string {
  let squashed = withoutHarnessPrefix(value, harness).toLowerCase().replace(/[^a-z0-9]/g, "");
  const leading = () => HARNESS_WORDS[harness].find((word) => squashed.startsWith(word) && squashed.length > word.length);
  for (let word = leading(); word !== undefined; word = leading()) squashed = squashed.slice(word.length);
  return squashed;
}

/**
 * The catalog model a preset names. Exact ids first, then a loose match on the squashed id or
 * display name, because ACP adapters and native providers name the same model differently.
 */
export function matchCatalogModel<T extends { id: string; displayName: string }>(models: readonly T[], preset: RailPreset, path: RailPath): T | null {
  const wanted = presetExecution(preset, path).model;
  const exact = models.find((model) => model.id === wanted);
  if (exact) return exact;
  // Catalogs and presets name the harness in different ways ("Claude Code · Opus 5.5" against
  // "Claude Opus 5.5" and "claude-opus-5-5"), so compare with the harness words removed.
  const target = bareName(preset.model, preset.harness);
  const label = bareName(preset.label, preset.harness);
  return models.find((model) => {
    const native = path === "switchable" ? splitModel(model.id) : null;
    // Switchable catalogs list every harness: never match across them.
    if (path === "switchable" && native?.harness !== preset.harness) return false;
    const id = bareName(native?.native ?? model.id, preset.harness);
    const name = bareName(model.displayName, preset.harness);
    return (id !== "" || name !== "") && (id === target || id === label || name === label || name === target
      || (label.length > 0 && name.endsWith(label)) || (target.length > 0 && name.endsWith(target)));
  }) ?? null;
}

type CatalogModel = {
  id: string; displayName: string; isDefault?: boolean; defaultReasoningEffort?: string;
  supportedReasoningEfforts?: readonly { reasoningEffort: string }[];
};
export type Catalog = { models: readonly CatalogModel[]; modelLoadError?: { code: string; detail?: string | null } | null } | "loading" | { failed: string };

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

type HarnessStatus = { available: boolean; loading: boolean; reason: string | null };

type RailInput = {
  path: RailPath;
  catalogs: Readonly<Partial<Record<string, Catalog>>>;
  providers: readonly { id: string; available: boolean }[];
  favorites: readonly string[];
  current: { providerId: string; model: string; reasoningLevel: string };
  /** Show `max` effort and capped models outside search (pstack hard caps keep them off by default). */
  showCapped?: boolean;
};

/** The provider whose catalog lists a harness's models on this path. */
export const catalogProviderId = (path: RailPath, harness: Harness) => path === "switchable" ? SWITCHABLE_PROVIDER_ID : HARNESS_SPECS[harness].nativeProviderId;

function loadErrorCopy(code: string): string {
  switch (code) {
    case "auth_required": return "Sign in on this machine";
    case "missing_executable": return "Not installed on this machine";
    case "timeout": return "Didn't answer in time";
    case "provider_unavailable": return "Unavailable on this machine";
    default: return "Couldn't list models";
  }
}

const unavailable = (reason: string): HarnessStatus => ({ available: false, loading: false, reason });

function harnessStatus(input: RailInput, harness: Harness): HarnessStatus {
  const providerId = catalogProviderId(input.path, harness);
  if (input.providers.find((entry) => entry.id === providerId)?.available === false) return unavailable("Unavailable on this machine");
  const catalog = input.catalogs[providerId];
  if (catalog === undefined || catalog === "loading") return { available: true, loading: true, reason: null };
  if ("failed" in catalog) return unavailable(catalog.failed);
  if (input.path === "native" && catalog.modelLoadError) return unavailable(loadErrorCopy(catalog.modelLoadError.code));
  if (harnessModels(input, harness).length === 0) return unavailable(input.path === "switchable" ? "Not signed in or not installed on this machine" : "No models on this machine");
  return { available: true, loading: false, reason: null };
}

function harnessModels(input: RailInput, harness: Harness): readonly CatalogModel[] {
  const catalog = input.catalogs[catalogProviderId(input.path, harness)];
  if (catalog === undefined || catalog === "loading" || "failed" in catalog) return [];
  return input.path === "switchable" ? catalog.models.filter((model) => splitModel(model.id)?.harness === harness) : catalog.models;
}

function row(input: RailInput, harness: Harness, model: CatalogModel, status: HarnessStatus, effort?: string | null): RailRow {
  const providerId = catalogProviderId(input.path, harness);
  const showCapped = input.showCapped ?? false;
  const listed = model.supportedReasoningEfforts?.map((entry) => entry.reasoningEffort) ?? [];
  const efforts = (listed.length > 0 ? listed : ["low", "medium", "high"]).filter((level) => level !== "none" && (showCapped || !isCappedEffort(level)));
  const current = input.current.providerId === providerId && input.current.model === model.id;
  const preferred = [current ? input.current.reasoningLevel : null, effort, model.defaultReasoningEffort, "medium"].find((level) => typeof level === "string" && efforts.includes(level)) ?? efforts.at(0) ?? "medium";
  return {
    key: favoriteKey(providerId, model.id), harness, providerId, model: model.id,
    // Switchable catalog names read "Codex · GPT-6.2 Sol"; the harness is already on the rail.
    name: input.path === "switchable" ? withoutHarnessPrefix(model.displayName, harness) : model.displayName,
    efforts, effort: preferred,
    available: status.available, reason: status.reason, capped: isCappedModel(model.id) || isCappedModel(model.displayName),
    current,
  };
}

export function buildRailRows(input: RailInput) {
  const status = byHarness((harness) => harnessStatus(input, harness));
  const models = byHarness((harness) => harnessModels(input, harness).map((model) => row(input, harness, model, status[harness]))
    .filter((entry) => (input.showCapped ?? false) || !entry.capped || entry.current));
  /** pstack defaults, one per harness, in rail order; unmatched ones dimmed with the reason. */
  const defaults = PSTACK_DEFAULTS.map((preset): RailRow => {
    const presetStatus = status[preset.harness];
    const match = matchCatalogModel(harnessModels(input, preset.harness), preset, input.path);
    if (match) return row(input, preset.harness, match, presetStatus, preset.reasoningLevel);
    const execution = presetExecution(preset, input.path);
    return {
      key: favoriteKey(execution.providerId, execution.model), harness: preset.harness, providerId: execution.providerId, model: execution.model,
      name: preset.label, efforts: preset.reasoningLevel === null ? [] : [preset.reasoningLevel], effort: execution.reasoningLevel,
      available: false, capped: false, current: false,
      reason: presetStatus.loading ? null : presetStatus.reason ?? "Not in this machine's catalog",
    };
  });
  const all = HARNESSES.flatMap((harness) => models[harness]);
  const favorites = input.favorites.flatMap((key): RailRow[] => {
    const parsed = parseFavoriteKey(key);
    if (!parsed) return [];
    const found = all.find((entry) => entry.key === key);
    if (found) return [found];
    const harness = harnessOf(parsed);
    // A pin for the other path (a native pin on a switchable thread) is not offered here.
    if (harness === null || catalogProviderId(input.path, harness) !== parsed.providerId) return [];
    return [{ key, harness, providerId: parsed.providerId, model: parsed.model, name: splitModel(parsed.model)?.native ?? parsed.model, efforts: [], effort: "medium", available: false, reason: status[harness].loading ? null : "Not in this machine's catalog", capped: false, current: false }];
  });
  return { status, defaults, favorites, models, currentHarness: harnessOf(input.current) };
}

/** "Stays on this thread" vs. a new segment: what picking a row will do. */
export function switchOutcome(path: RailPath, current: { providerId: string; model: string }, target: { providerId: string; model: string }): "in-place" | "next-turn" | "new-segment" {
  if (target.providerId !== current.providerId) return "new-segment";
  if (path === "switchable" && splitModel(target.model)?.harness !== splitModel(current.model)?.harness) return "next-turn";
  return "in-place";
}
