import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { backend } from "./backend-fixture";

const fixture = readFileSync(new URL("./fixtures/grok-bot-directory.html", import.meta.url), "utf8");
const hosts: Awaited<ReturnType<typeof backend>>[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

async function setup() {
  const host = await backend();
  hosts.push(host);
  const fetchImpl = vi.fn(async () => new Response(fixture, { status: 200 }));
  vi.stubGlobal("fetch", fetchImpl);
  return { host, fetchImpl, run: host.harness.behavior.runCli.bind(host.harness.behavior) };
}

it("searches the community directory from the CLI with query, category, limit, and JSON output", async () => {
  const { fetchImpl, run } = await setup();
  const result = await run(["directory", "deal", "--category", "Personal", "--limit", "1", "--json"]);
  expect(result.exitCode).toBe(0);
  const data = JSON.parse(result.stdout!);
  expect(data).toMatchObject({ total: 1, query: "deal", category: "Personal", source: "https://grok-bot.directory/", readOnly: true, cacheTtlMs: 900000 });
  expect(data.entries).toEqual([expect.objectContaining({ slug: "deal-hunter", name: "Deal Hunter", author: "Nima Owji", category: "personal", url: "https://grok-bot.directory/bots/deal-hunter", adds: 11343 })]);

  await run(["directory", "linkedin", "--json"]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("prints bounded human directory output and rejects invalid arguments", async () => {
  const { run } = await setup();
  const result = await run(["directory", "--category", "engineering"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("SLUG\tNAME\tAUTHOR\tCATEGORY\tADDS\tURL\tDESCRIPTION");
  expect(result.stdout).toContain("webmcp-eval-and-build-guide");
  expect(result.stdout).toContain("1 shown; 1 matching public listings.");

  for (const argv of [
    ["directory", "one", "two"],
    ["directory", "--limit", "51"],
    ["directory", "--offset", "1"],
    ["directory", "--category"],
  ]) expect((await run(argv)).exitCode).toBe(1);
});

it("exposes the same structured entries through the read-only RPC", async () => {
  const { host } = await setup();
  const entries = await host.harness.behavior.callRpc("bot_directory_search", { query: "webmcp", category: "Engineering", limit: 1 });
  expect(entries).toEqual([expect.objectContaining({ slug: "webmcp-eval-and-build-guide", author: "Growth CRO", category: "engineering", adds: 0 })]);
});
