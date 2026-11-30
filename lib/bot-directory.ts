export const BOT_DIRECTORY_URL = "https://grok-bot.directory/";
export const BOT_DIRECTORY_CACHE_TTL_MS = 15 * 60 * 1000;
export const BOT_DIRECTORY_TIMEOUT_MS = 10_000;
export const BOT_DIRECTORY_DEFAULT_LIMIT = 10;
export const BOT_DIRECTORY_MAX_LIMIT = 50;

export type BotDirectoryEntry = {
  slug: string;
  name: string;
  author: string;
  category: string;
  description: string;
  url: string;
  adds: number;
};

export type BotDirectorySearchInput = { query?: string; category?: string; limit?: number };
export type BotDirectorySearchResult = { entries: BotDirectoryEntry[]; total: number; fetchedAt: number };
export type BotDirectorySearcher = { search(input: BotDirectorySearchInput): Promise<BotDirectorySearchResult> };

type FetchLike = typeof fetch;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, maxLength: number) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength ? trimmed : null;
}

function cleanText(value: string, maxLength: number) {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function normalizeDirectoryCategory(value: string) {
  return value.toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(Boolean).filter((part) => part !== "and").join("-");
}

function decodeFlightChunks(html: string) {
  const chunks: string[] = [];
  const pattern = /self\.__next_f\.push\(\[\s*\d+\s*,\s*"((?:\\.|[^"\\])*)"\]\s*\)/g;
  for (const match of html.matchAll(pattern)) {
    try {
      chunks.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {
    }
  }
  return chunks;
}

function jsonContainerEnd(textValue: string, start: number) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < textValue.length; index++) {
    const character = textValue[index]!;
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

function directoryEntry(raw: unknown): BotDirectoryEntry | null {
  if (!isObject(raw)) return null;
  if (raw.status !== undefined && raw.status !== "listed") return null;
  if (raw.removedByOwner === true) return null;
  const slug = text(raw.slug, 200);
  const name = text(raw.name, 200);
  if (!slug || !name || /[\s/?#]/.test(slug)) return null;
  const creator = isObject(raw.creator) ? raw.creator : {};
  const author = text(creator.name, 160) ?? text(raw.submitter, 160) ?? text(creator.profile, 160) ?? "Unknown";
  const rawCategory = text(raw.category, 80) ?? "uncategorized";
  const category = normalizeDirectoryCategory(rawCategory) || "uncategorized";
  const description = cleanText(text(raw.description, 4000) ?? "", 1000);
  const installs = raw.installs;
  const adds = typeof installs === "number" && Number.isSafeInteger(installs) && installs > 0 ? installs : 0;
  return { slug, name, author, category, description, url: new URL(`/bots/${encodeURIComponent(slug)}`, BOT_DIRECTORY_URL).toString(), adds };
}

function parseArrays(textValue: string) {
  const arrays: unknown[][] = [];
  for (let search = 0; ;) {
    const marker = textValue.indexOf(":[{", search);
    if (marker === -1) return arrays;
    const start = marker + 1;
    const end = jsonContainerEnd(textValue, start);
    if (end !== -1) {
      try {
        const parsed = JSON.parse(textValue.slice(start, end)) as unknown;
        if (Array.isArray(parsed)) arrays.push(parsed);
      } catch {
      }
    }
    search = marker + 3;
  }
}

export function parseBotDirectoryHtml(html: string) {
  const flightText = decodeFlightChunks(html).join("");
  if (!flightText) throw new Error("Community bot directory HTML did not contain its public listing data.");
  let entries: BotDirectoryEntry[] = [];
  for (const candidate of parseArrays(flightText)) {
    const parsed = candidate.map(directoryEntry).filter((entry): entry is BotDirectoryEntry => entry !== null);
    if (parsed.length > entries.length) entries = parsed;
  }
  const unique = new Map<string, BotDirectoryEntry>();
  for (const entry of entries) if (!unique.has(entry.slug)) unique.set(entry.slug, entry);
  if (!unique.size) throw new Error("Community bot directory listing data did not contain any listed bots.");
  return [...unique.values()];
}

function normalizeLimit(limit: number | undefined) {
  if (limit === undefined) return BOT_DIRECTORY_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOT_DIRECTORY_MAX_LIMIT) throw new Error(`limit must be an integer from 1 to ${BOT_DIRECTORY_MAX_LIMIT}`);
  return limit;
}

export function filterBotDirectoryEntries(entries: readonly BotDirectoryEntry[], input: BotDirectorySearchInput = {}) {
  const limit = normalizeLimit(input.limit);
  const query = (input.query ?? "").trim().toLowerCase();
  const category = input.category?.trim() ? normalizeDirectoryCategory(input.category!) : "";
  const terms = query.split(/\s+/).filter(Boolean);
  const matches = entries.filter((entry) => {
    if (category && entry.category !== category) return false;
    if (!terms.length) return true;
    const haystack = [entry.slug, entry.name, entry.author, entry.category, entry.description].join("\n").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  }).sort((a, b) => b.adds - a.adds || a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
  return { entries: matches.slice(0, limit), total: matches.length };
}

function timeoutError(error: unknown, timeoutMs: number) {
  if (typeof error === "object" && error !== null && "name" in error && ["TimeoutError", "AbortError"].includes(String((error as { name?: unknown }).name))) {
    return new Error(`Community bot directory timed out after ${timeoutMs} ms.`);
  }
  return error;
}

export function createBotDirectorySearcher(options: { fetchImpl?: FetchLike; now?: () => number; ttlMs?: number; timeoutMs?: number } = {}): BotDirectorySearcher {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<FetchLike>) => fetch(...args));
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? BOT_DIRECTORY_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? BOT_DIRECTORY_TIMEOUT_MS;
  let cache: { fetchedAt: number; entries: BotDirectoryEntry[] } | null = null;
  let pending: Promise<{ fetchedAt: number; entries: BotDirectoryEntry[] }> | null = null;

  async function catalog() {
    const current = now();
    if (cache && current - cache.fetchedAt < ttlMs) return cache;
    if (pending) return pending;
    pending = (async () => {
      try {
        const response = await fetchImpl(BOT_DIRECTORY_URL, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            accept: "text/html,application/xhtml+xml",
            "user-agent": "bb-plugin-bots-sidebar/1.3 community-directory-readonly",
          },
        });
        if (!response.ok) throw new Error(`Community bot directory returned HTTP ${response.status}.`);
        const entries = parseBotDirectoryHtml(await response.text());
        cache = { fetchedAt: now(), entries };
        return cache;
      } catch (error) {
        throw timeoutError(error, timeoutMs);
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  return {
    async search(input) {
      const snapshot = await catalog();
      return { ...filterBotDirectoryEntries(snapshot.entries, input), fetchedAt: snapshot.fetchedAt };
    },
  };
}
