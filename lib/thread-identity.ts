import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { AVATAR_COLORS } from "./appearance";
import { harnessName } from "./harness-copy";

/** Chromatic only: the neutral swatches (sand, grey, brown) read as "no colour" on a tinted tile. */
const TILE_COLORS = AVATAR_COLORS.filter((color) => !["#d6b98c", "#a3a3a3", "#8b5e3c"].includes(color));

export interface ThreadHarness {
  id: string;
  name: string;
  /** BB's own logo for the provider, server-relative; null when the provider declared none. */
  logoUrl: string | null;
  /** The glyph a provider declares instead of a logo. */
  glyph: string | null;
  /** One letter for a provider with neither. */
  letter: string;
}

/** Who a conversation without a bot belongs to: its project, tinted and abbreviated, plus the harness it runs on. */
export interface ThreadIdentity {
  /** Two letters; empty when the project is unknown. */
  monogram: string;
  /** Stable per project id; null when the project is unknown. */
  color: string | null;
  projectName: string | null;
  harness: ThreadHarness | null;
  /** The one-line accessible description: "storefront · Claude Code". */
  label: string;
}

export type IdentityProjects = ReadonlyMap<string, { name: string }>;
export type IdentityProviders = ReadonlyMap<string, { displayName: string; logoUrl: string | null; icon?: { glyph: string } | null }>;

/** Two letters that tell `api-gateway` (AG) from `docs-site` (DS) and from `app` (AP). */
export function projectMonogram(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length >= 2) return `${[...words[0]!][0]}${[...words[1]!][0]}`.toUpperCase();
  return [...(words[0] ?? "")].slice(0, 2).join("").toUpperCase();
}

/** FNV-1a over the project id: the same project is the same colour on every client and every day. */
export function projectColor(projectId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < projectId.length; index += 1) hash = Math.imul(hash ^ projectId.charCodeAt(index), 0x01000193) >>> 0;
  return TILE_COLORS[hash % TILE_COLORS.length]!;
}

export function threadIdentity(thread: Pick<PluginSidebarThread, "projectId" | "providerId">, projects: IdentityProjects, providers: IdentityProviders): ThreadIdentity {
  const project = projects.get(thread.projectId) ?? null;
  const provider = thread.providerId ? providers.get(thread.providerId) ?? null : null;
  const name = provider?.displayName || (thread.providerId ? harnessName(thread.providerId) : "");
  const harness: ThreadHarness | null = name ? { id: thread.providerId, name, logoUrl: provider?.logoUrl ?? null, glyph: provider?.icon?.glyph ?? null, letter: [...name][0]!.toUpperCase() } : null;
  const monogram = project ? projectMonogram(project.name) : "";
  return {
    monogram,
    color: monogram ? projectColor(thread.projectId) : null,
    projectName: project?.name ?? null,
    harness,
    label: [project?.name, harness?.name].filter(Boolean).join(" · "),
  };
}
