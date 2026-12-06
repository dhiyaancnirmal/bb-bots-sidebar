import { z } from "zod";
import { safeJson } from "./kernel";

export const BOT_DIRECTORY_URL = "https://grok-bot.directory/";
export const BOT_DIRECTORY_CACHE_TTL_MS = 15 * 60 * 1000;
const BOT_DIRECTORY_TIMEOUT_MS = 10_000;
export const BOT_DIRECTORY_DEFAULT_LIMIT = 10;
export const BOT_DIRECTORY_MAX_LIMIT = 50;

type BotDirectoryEntry = { slug: string; name: string; author: string; category: string; description: string; url: string; adds: number };
type BotDirectorySearchInput = { query?: string | undefined; category?: string | undefined; limit?: number | undefined };
export type BotDirectorySearcher = { search(input: BotDirectorySearchInput): Promise<{ entries: BotDirectoryEntry[]; total: number; fetchedAt: number }> };

/** A trimmed, non-empty string of at most `maxLength` characters, else null. */
function text(value: unknown, maxLength: number) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed !== "" && trimmed.length <= maxLength ? trimmed : null;
}

export function normalizeDirectoryCategory(value: string) {
  return value.toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter((part) => part !== "" && part !== "and").join("-");
}

function decodeFlightChunks(html: string) {
  const pattern = /self\.__next_f\.push\(\[\s*\d+\s*,\s*"((?:\\.|[^"\\])*)"\]\s*\)/g;
  return [...html.matchAll(pattern)].flatMap((match) => {
    const chunk = safeJson(`"${match[1]}"`);
    return typeof chunk === "string" ? [chunk] : [];
  });
}

function jsonContainerEnd(textValue: string, start: number) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < textValue.length; index++) {
    const character = textValue.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "[" || character === "{") depth++;
    else if (character === "]" || character === "}") {
      depth--;
      if (depth === 0) return index + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

const listing = z.object({
  status: z.unknown(), removedByOwner: z.unknown(), slug: z.unknown(), name: z.unknown(), submitter: z.unknown(),
  creator: z.unknown(), category: z.unknown(), description: z.unknown(), installs: z.unknown(),
});
const creatorSchema = z.object({ name: z.unknown(), profile: z.unknown() });

function directoryEntry(value: unknown): BotDirectoryEntry[] {
  const raw = listing.safeParse(value).data;
  if (!raw || (raw.status !== undefined && raw.status !== "listed") || raw.removedByOwner === true) return [];
  const slug = text(raw.slug, 200);
  const name = text(raw.name, 200);
  if (slug === null || name === null || /[\s/?#]/.test(slug)) return [];
  const creator = creatorSchema.safeParse(raw.creator).data;
  const author = text(creator?.name, 160) ?? text(raw.submitter, 160) ?? text(creator?.profile, 160) ?? "Unknown";
  const category = normalizeDirectoryCategory(text(raw.category, 80) ?? "uncategorized");
  const description = (text(raw.description, 4000) ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);
  const adds = typeof raw.installs === "number" && Number.isSafeInteger(raw.installs) && raw.installs > 0 ? raw.installs : 0;
  return [{ slug, name, author, category: category === "" ? "uncategorized" : category, description, url: new URL(`/bots/${encodeURIComponent(slug)}`, BOT_DIRECTORY_URL).toString(), adds }];
}

function parseArrays(textValue: string) {
  const arrays: unknown[][] = [];
  for (let search = 0; ;) {
    const marker = textValue.indexOf(":[{", search);
    if (marker === -1) return arrays;
    const start = marker + 1;
    const end = jsonContainerEnd(textValue, start);
    const parsed = end === -1 ? undefined : z.array(z.unknown()).safeParse(safeJson(textValue.slice(start, end))).data;
    if (parsed) arrays.push(parsed);
    search = marker + 3;
  }
}

export function parseBotDirectoryHtml(html: string) {
  const flightText = decodeFlightChunks(html).join("");
  if (flightText === "") throw new Error("Community bot directory HTML did not contain its public listing data.");
  let entries: BotDirectoryEntry[] = [];
  for (const candidate of parseArrays(flightText)) {
    const parsed = candidate.flatMap(directoryEntry);
    if (parsed.length > entries.length) entries = parsed;
  }
  const unique = new Map<string, BotDirectoryEntry>();
  for (const entry of entries) if (!unique.has(entry.slug)) unique.set(entry.slug, entry);
  if (unique.size === 0) throw new Error("Community bot directory listing data did not contain any listed bots.");
  return [...unique.values()];
}

export function filterBotDirectoryEntries(entries: readonly BotDirectoryEntry[], input: BotDirectorySearchInput = {}) {
  const limit = input.limit ?? BOT_DIRECTORY_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOT_DIRECTORY_MAX_LIMIT) throw new Error(`limit must be an integer from 1 to ${BOT_DIRECTORY_MAX_LIMIT}`);
  const category = normalizeDirectoryCategory(input.category ?? "");
  const terms = (input.query ?? "").trim().toLowerCase().split(/\s+/).filter((term) => term !== "");
  const matches = entries.filter((entry) => {
    if (category !== "" && entry.category !== category) return false;
    const haystack = [entry.slug, entry.name, entry.author, entry.category, entry.description].join("\n").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  }).sort((a, b) => [b.adds - a.adds, a.name.localeCompare(b.name), a.slug.localeCompare(b.slug)].find((order) => order !== 0) ?? 0);
  return { entries: matches.slice(0, limit), total: matches.length };
}

const timedOut = z.object({ name: z.enum(["TimeoutError", "AbortError"]) });

export function createBotDirectorySearcher(options: { fetchImpl?: typeof fetch; now?: () => number; ttlMs?: number; timeoutMs?: number } = {}): BotDirectorySearcher {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? BOT_DIRECTORY_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? BOT_DIRECTORY_TIMEOUT_MS;
  let cache: { fetchedAt: number; entries: BotDirectoryEntry[] } | null = null;
  let pending: Promise<{ fetchedAt: number; entries: BotDirectoryEntry[] }> | null = null;

  async function load() {
    try {
      const response = await fetchImpl(BOT_DIRECTORY_URL, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "text/html,application/xhtml+xml", "user-agent": "bb-plugin-bots-sidebar/1.3 community-directory-readonly" },
      });
      if (!response.ok) throw new Error(`Community bot directory returned HTTP ${response.status}.`);
      cache = { fetchedAt: now(), entries: parseBotDirectoryHtml(await response.text()) };
      return cache;
    } catch (error) {
      if (timedOut.safeParse(error).success) throw new Error(`Community bot directory timed out after ${timeoutMs} ms.`, { cause: error });
      throw error;
    } finally {
      pending = null;
    }
  }

  return {
    async search(input) {
      const snapshot = cache && now() - cache.fetchedAt < ttlMs ? cache : await (pending ??= load());
      return { ...filterBotDirectoryEntries(snapshot.entries, input), fetchedAt: snapshot.fetchedAt };
    },
  };
}
