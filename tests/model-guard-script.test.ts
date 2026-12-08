// The model guard's catalog check (lib/model-guard-script.ts), run under every awk this host has
// against catalogs recorded from a real host with `bb provider models <provider> --json`.
// On macOS, "awk" is the system BWK awk (version 20200816).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { MODEL_CATALOG_AWK } from "../lib/model-guard-script";

const AWKS = ([
  ["gawk --posix", ["/usr/bin/gawk", "/bin/gawk"], ["--posix"]],
  ["mawk", ["/usr/bin/mawk", "/bin/mawk"], []],
  ["busybox awk", ["/usr/bin/busybox", "/bin/busybox"], ["awk"]],
  ["awk", ["/usr/bin/awk", "/bin/awk"], []],
] as const).flatMap(([label, candidates, args]) => {
  const found = candidates.find((candidate) => existsSync(candidate));
  return found ? [{ label, command: found, args: [...args] }] : [];
});

const work = mkdtempSync(path.join(tmpdir(), "model-guard-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const CATALOGS = fileURLToPath(new URL("./fixtures/model-catalogs/", import.meta.url));
const catalog = (provider: string) => path.join(CATALOGS, `${provider}.json`);
const ids = (provider: string) => (JSON.parse(readFileSync(catalog(provider), "utf8")) as { id: string }[]).map((model) => model.id);

// Every catalog ID that is an older release of its family, with the newest the guard names.
const SUPERSEDED: Record<string, Record<string, string>> = {
  "claude-code": {
    "claude-fable-5-1": "claude-fable-5-2", "claude-fable-5": "claude-fable-5-2",
    "claude-opus-5": "claude-opus-5-5", "claude-opus-4-8": "claude-opus-5-5", "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-6": "claude-opus-5-5", "claude-opus-4-5-20251101": "claude-opus-5-5",
    "claude-sonnet-5": "claude-sonnet-5-5", "claude-sonnet-4-6": "claude-sonnet-5-5",
    "claude-haiku-4-5-20251001": "claude-haiku-5-5",
  },
  codex: { "gpt-6.1-sol": "gpt-6.2-sol", "gpt-6-sol": "gpt-6.2-sol", "gpt-6-astra": "gpt-6.2-astra", "gpt-5.6-luna": "gpt-6-luna" },
  "acp-antigravity": {},
  "acp-devin": {
    "gpt-6-astra-medium": "gpt-6-2-astra-medium", "gpt-6-sol-medium": "gpt-6-2-sol-medium", "gpt-6-1-sol-medium": "gpt-6-2-sol-medium",
    "gpt-5-6-sol-medium": "gpt-6-2-sol-medium", "gpt-5-6-terra-medium": "gpt-6-1-terra-medium", "gpt-5-6-luna-medium": "gpt-6-luna-medium",
    "claude-opus-4-7-medium": "claude-opus-5-5-medium", "claude-opus-4-8-medium": "claude-opus-5-5-medium", "claude-opus-5-medium": "claude-opus-5-5-medium",
    "claude-fable-5-1-medium": "claude-fable-5-2-medium", "claude-sonnet-5-medium": "claude-sonnet-5-5-medium",
    "gemini-3-5-flash-medium": "gemini-3-8-flash-medium", "gemini-3-6-flash-medium": "gemini-3-8-flash-medium", "gemini-3-7-flash-medium": "gemini-3-8-flash-medium",
    "grok-4-6-medium": "grok-4-7-medium", "swe-1-7-medium": "swe-2-1-medium", "kimi-k2-6": "kimi-k2-7",
  },
};
SUPERSEDED["bots-switchable"] = Object.fromEntries([
  ...Object.entries(SUPERSEDED.codex!).map(([old, newest]) => [`codex::${old}`, `codex::${newest}`]),
  ...Object.entries(SUPERSEDED["acp-devin"]!).map(([old, newest]) => [`devin::${old}`, `devin::${newest}`]),
]);

function check(awk: (typeof AWKS)[number], file: string, model: string, allow = "") {
  const result = spawnSync(awk.command, [...awk.args, MODEL_CATALOG_AWK, file], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", mg_model: model, mg_provider: "p", mg_see: "bb provider models p", mg_allow: allow },
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  return result.stdout.trimEnd();
}

it("finds an awk to test with, and the program has no single quote for the shell to trip on", () => {
  expect(AWKS.length).toBeGreaterThan(0);
  expect(MODEL_CATALOG_AWK).not.toContain("'");
});

describe.each(AWKS)("under $label", (awk) => {
  it.each(Object.keys(SUPERSEDED))("passes the newest of each family in %s and refuses only older releases", (provider) => {
    const expected = SUPERSEDED[provider]!;
    const refused: Record<string, string> = {};
    // The same IDs, one compact line, so a few hundred runs under BusyBox stay quick.
    const compact = path.join(work, `${awk.label}-${provider}.json`);
    writeFileSync(compact, JSON.stringify(ids(provider).map((id) => ({ id }))));
    for (const id of ids(provider)) {
      const verdict = check(awk, compact, id);
      if (verdict === "ok") continue;
      const newest = /The newest in its family is (\S+): use --model \1\./.exec(verdict)?.[1];
      expect(verdict, id).toMatch(/^refuse bb: /);
      refused[id] = newest ?? verdict;
    }
    expect(refused).toEqual(expected);
  }, 60_000);

  it("names the family of an unknown ID, else the start of the catalog", () => {
    expect(check(awk, catalog("claude-code"), "claude-haiku-4-5")).toBe(
      "refuse bb: p has no model claude-haiku-4-5. The newest in its family is claude-haiku-5-5 (also listed: claude-haiku-4-5-20251001): use --model claude-haiku-5-5. See the catalog: bb provider models p",
    );
    expect(check(awk, catalog("codex"), "gpt-6.3-terra")).toBe(
      "refuse bb: p has no model gpt-6.3-terra. The newest in its family is gpt-6.1-terra: use --model gpt-6.1-terra. See the catalog: bb provider models p",
    );
    expect(check(awk, catalog("codex"), "o3")).toBe(
      "refuse bb: p has no model o3. Its models: gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, gpt-6-sol, gpt-6-luna, gpt-5.6-luna, gpt-daybreak-blue-latest. See the catalog: bb provider models p",
    );
  });

  it("admits the allowed older release only", () => {
    expect(check(awk, catalog("codex"), "gpt-6.1-sol", "gpt-6.1-sol")).toBe("ok");
    expect(check(awk, catalog("codex"), "gpt-6-sol", "gpt-6.1-sol")).toMatch(/^refuse /);
    expect(check(awk, catalog("codex"), "gpt-6.0-sol", "gpt-6.0-sol")).toMatch(/^refuse bb: p has no model/);
  });

  it("ignores ids nested below a model (service tiers) and escaped quotes in descriptions", () => {
    // codex.json lists service tiers as [{"id": "fast", ...}] inside each model.
    expect(check(awk, catalog("codex"), "fast")).toMatch(/^refuse bb: p has no model fast\./);
    const file = path.join(work, `${awk.label}.json`);
    writeFileSync(file, String.raw`[{"id": "m-1", "description": "a \"id\": \"m-9\" \\ {[", "tiers": [{"id": "m-9"}]}, {"id": "m-2"}]`);
    expect(check(awk, file, "m-1")).toMatch(/^refuse bb: m-1 is an older p release\. The newest in its family is m-2:/);
    expect(check(awk, file, "m-9")).toMatch(/^refuse bb: p has no model m-9\. The newest in its family is m-2 \(also listed: m-1\):/);
    expect(check(awk, path.join(CATALOGS, "..", "..", "..", "package.json"), "x")).toBe("error");
  });
});
