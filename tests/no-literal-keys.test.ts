import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

// GitHub secret scanning flags provider-shaped literals in this public repo,
// even synthetic test fixtures (twice so far). Build fixtures at runtime with
// fakeKey() from tests/fake-keys.ts so no source literal has a provider shape.
const PROVIDER_KEY_PATTERNS: [string, RegExp][] = [
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}/],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["Slack token", /\bxox[baprs]-[0-9A-Za-z-]{10,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}/],
  ["Stripe secret key", /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ["OpenAI or Anthropic key", /\bsk-(?:proj|ant)-[A-Za-z0-9_-]{20,}/],
  ["GitLab token", /\bglpat-[0-9A-Za-z_-]{20,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}/],
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

it("keeps provider-key-shaped literals out of tests (use fakeKey from tests/fake-keys.ts)", () => {
  const root = join(__dirname, "..");
  const hits: string[] = [];
  for (const path of files(join(root, "tests"))) {
    readFileSync(path, "utf8").split("\n").forEach((line, index) => {
      for (const [kind, pattern] of PROVIDER_KEY_PATTERNS) {
        if (pattern.test(line)) hits.push(`${relative(root, path)}:${index + 1} ${kind}`);
      }
    });
  }
  expect(hits, "Build these fixtures with fakeKey(prefix, tail) so the literal never matches").toEqual([]);
});
