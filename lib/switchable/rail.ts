// Provider Rail data: pstack default presets, hard caps, favorites, and catalog matching.
// Pure, shared by the server (favorites) and the app (the rail itself).
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, harnessForProvider, joinModel, splitModel, type Harness } from "./harnesses";

/**
 * The tuples ~/.agents/pstack-models.md routes work to, as of 2026-12-05 (one per harness, the
 * first a role names). A plugin server must not read a person's home directory, so the defaults
 * are a snapshot parsed by the same code a test runs against the file's format.
 */
export const PSTACK_SNAPSHOT = `
feature, refactoring: claude-code:claude-opus-5-5:medium
swarm workers: acp-devin:swe-2-1-medium
arena runners: claude-code:claude-opus-5-5:medium, acp-antigravity:gemini-4-neon:high, codex:gpt-6.2-sol:high
`;

export type RailPreset = { harness: Harness; providerId: string; model: string; reasoningLevel: string | null; label: string };

/** Claude Fable, GPT Astra, SWE-2 Flash and `max` effort (and the levels above it) stay off the default rail (pstack hard caps). */
const CAPPED_MODELS = [/fable/i, /astra/i, /swe[-_ ]?2[-_. ]?flash/i];
export function isCappedModel(model: string): boolean {
  return CAPPED_MODELS.some((pattern) => pattern.test(model));
}
export function isCappedEffort(level: string | null | undefined): boolean {
  // Codex lists `ultra` above `max` ("maximum reasoning with automatic task delegation").
  return level === "max" || level === "ultra" || level === "ultracode";
}

const TUPLE = /^([a-z0-9][a-z0-9-]*):([A-Za-z0-9._-]+)(?::([a-z]+))?$/;
const LABELS: Record<string, string> = {
  "claude-opus-5-5": "Claude Opus 5.5", "gpt-6.2-sol": "GPT-6.2 Sol", "gemini-4-neon": "Gemini 4 Neon", "swe-2-1-medium": "SWE-2.1 Medium",
};
export function presetModelLabel(model: string): string {
  return LABELS[model] ?? model.split(/[-_]/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** The first uncapped tuple per harness, in the file's order, then sorted into rail order. */
export function parsePstackTuples(text: string): RailPreset[] {
  const byHarness = new Map<Harness, RailPreset>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes(": ")) continue;
    const values = line.slice(line.indexOf(": ") + 2).split(",").map((value) => value.trim());
    for (const value of values) {
      const match = TUPLE.exec(value);
      if (!match) continue;
      const [, providerId, model, effort] = match;
      const harness = harnessForProvider(providerId!);
      if (!harness || byHarness.has(harness) || isCappedModel(model!) || isCappedEffort(effort)) continue;
      byHarness.set(harness, { harness, providerId: providerId!, model: model!, reasoningLevel: effort ?? null, label: presetModelLabel(model!) });
    }
  }
  return HARNESSES.flatMap((harness) => byHarness.get(harness) ?? []);
}

export const PSTACK_DEFAULTS: readonly RailPreset[] = parsePstackTuples(PSTACK_SNAPSHOT);

/** The execution a preset stands for on a thread's path. */
export function presetExecution(preset: RailPreset, path: "switchable" | "native") {
  return path === "switchable"
    ? { providerId: SWITCHABLE_PROVIDER_ID, model: joinModel(preset.harness, preset.model), reasoningLevel: preset.reasoningLevel ?? "medium" }
    : { providerId: preset.providerId, model: preset.model, reasoningLevel: preset.reasoningLevel ?? "medium" };
}

/** Favorite keys are `<providerId>|<model>`; newest pin first, at most 12. */
export const FAVORITES_MAX = 12;
export const favoriteKey = (providerId: string, model: string) => `${providerId}|${model}`;
export function parseFavoriteKey(key: string): { providerId: string; model: string } | null {
  const at = key.indexOf("|");
  if (at <= 0 || at >= key.length - 1) return null;
  const providerId = key.slice(0, at).trim();
  const model = key.slice(at + 1).trim();
  return providerId && model ? { providerId, model } : null;
}
export function toggleFavorite(current: readonly string[], key: string, pinned: boolean): string[] {
  if (!parseFavoriteKey(key)) throw new Error("Choose a model to pin.");
  const rest = current.filter((entry) => entry !== key);
  if (!pinned) return rest;
  if (rest.length >= FAVORITES_MAX) throw new Error(`Pin at most ${FAVORITES_MAX} models. Unpin one first.`);
  return [key, ...rest];
}

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The catalog model a preset names. Exact ids first, then a loose match on the squashed id or
 * display name, because ACP adapters and native providers name the same model differently.
 */
export function matchCatalogModel<T extends { id: string; displayName: string }>(models: readonly T[], preset: RailPreset, path: "switchable" | "native"): T | null {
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
    return Boolean(id || name) && (id === target || id === label || name === label || name === target
      || (label.length > 0 && name.endsWith(label)) || (target.length > 0 && name.endsWith(target)));
  }) ?? null;
}

/** Leading words that only name the harness (squashed), longest first. */
const HARNESS_WORDS: Readonly<Record<Harness, readonly string[]>> = {
  claude: ["claudecode", "claude", "anthropic"],
  codex: ["codex", "openai"],
  antigravity: ["antigravity", "google"],
  devin: ["devin", "cognition"],
};

/** A model name with the `<Harness> · ` prefix and leading harness words removed, squashed. */
export function bareName(value: string, harness: Harness): string {
  const prefix = `${HARNESS_SPECS[harness].label} · `;
  let squashed = squash(value.startsWith(prefix) ? value.slice(prefix.length) : value);
  for (let changed = true; changed;) {
    changed = false;
    for (const word of HARNESS_WORDS[harness]) {
      if (squashed.startsWith(word) && squashed.length > word.length) { squashed = squashed.slice(word.length); changed = true; break; }
    }
  }
  return squashed;
}

export function harnessLabel(harness: Harness): string {
  return HARNESS_SPECS[harness].label;
}
