import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createBotDirectorySearcher, filterBotDirectoryEntries, parseBotDirectoryHtml } from "../lib/bot-directory";

const fixture = readFileSync(new URL("./fixtures/grok-bot-directory.html", import.meta.url), "utf8");

it("parses recorded community bot directory flight data into clean entries", () => {
  const entries = parseBotDirectoryHtml(fixture);
  expect(entries).toHaveLength(3);
  expect(entries.find((entry) => entry.slug === "deal-hunter")).toEqual({
    slug: "deal-hunter",
    name: "Deal Hunter",
    author: "Nima Owji",
    category: "personal",
    description: "A Black Friday and holiday sale scout that watches the categories, brands, and items you care about, verifies real prices on store pages, and pings you only with deals worth your attention.",
    url: "https://grok-bot.directory/bots/deal-hunter",
    adds: 11343,
  });
  expect(entries.some((entry) => entry.slug === "pending-example")).toBe(false);
  expect(entries.some((entry) => entry.slug === "removed-example")).toBe(false);
});

it("filters query and category deterministically, sorts by adds, and bounds results", () => {
  const entries = parseBotDirectoryHtml(fixture);
  expect(filterBotDirectoryEntries(entries).entries.map((entry) => entry.slug)).toEqual(["deal-hunter", "linkedin-outreach", "webmcp-eval-and-build-guide"]);
  expect(filterBotDirectoryEntries(entries, { query: "linkedin approval" }).entries.map((entry) => entry.slug)).toEqual(["linkedin-outreach"]);
  expect(filterBotDirectoryEntries(entries, { category: "Engineering" })).toMatchObject({ total: 1, entries: [{ slug: "webmcp-eval-and-build-guide", adds: 0 }] });
  expect(filterBotDirectoryEntries(entries, { limit: 2 })).toMatchObject({ total: 3 });
  expect(filterBotDirectoryEntries(entries, { limit: 2 }).entries).toHaveLength(2);
  expect(() => filterBotDirectoryEntries(entries, { limit: 51 })).toThrow("limit");
});

it("caches the catalog for its TTL and refetches after expiry", async () => {
  let time = 1_000;
  const fetchImpl = vi.fn(async () => new Response(fixture, { status: 200 })) as unknown as typeof fetch;
  const searcher = createBotDirectorySearcher({ fetchImpl, now: () => time, ttlMs: 100 });

  expect((await searcher.search({ query: "deal" })).entries[0]?.slug).toBe("deal-hunter");
  expect((await searcher.search({ query: "linkedin" })).entries[0]?.slug).toBe("linkedin-outreach");
  expect(fetchImpl).toHaveBeenCalledTimes(1);

  time += 101;
  await searcher.search({});
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("shares one in-flight catalog fetch across concurrent searches", async () => {
  let release!: (response: Response) => void;
  const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as unknown as typeof fetch;
  const searcher = createBotDirectorySearcher({ fetchImpl });
  const deal = searcher.search({ query: "deal" });
  const linkedin = searcher.search({ query: "linkedin" });

  expect(fetchImpl).toHaveBeenCalledTimes(1);
  release(new Response(fixture, { status: 200 }));
  const [dealResult, linkedinResult] = await Promise.all([deal, linkedin]);
  expect(dealResult.entries[0]?.slug).toBe("deal-hunter");
  expect(linkedinResult.entries[0]?.slug).toBe("linkedin-outreach");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("reports HTTP and timeout failures cleanly", async () => {
  const unavailable = vi.fn(async () => new Response("missing", { status: 503 })) as unknown as typeof fetch;
  const searcher = createBotDirectorySearcher({ fetchImpl: unavailable });
  await expect(searcher.search({})).rejects.toThrow("HTTP 503");

  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  })) as typeof fetch;
  const timed = createBotDirectorySearcher({ fetchImpl: hanging, timeoutMs: 1 });
  await expect(timed.search({})).rejects.toThrow("timed out");
});
