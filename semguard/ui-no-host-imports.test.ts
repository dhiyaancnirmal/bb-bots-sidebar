// Proves .semguard/rules/ui-no-host-imports.dl on known-bad and known-good imports, then checks the
// repo itself. Needs the semguard CLI (0.8): on PATH, or SEMGUARD=/path/to/semguard.
//   npm run semguard:fixtures
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEMGUARD = process.env.SEMGUARD ?? "semguard";
const work = mkdtempSync(path.join(tmpdir(), "semguard-fixtures-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Report = { passed: boolean; violations: { rule: string; severity: string; file: string; bindings: { Target: string } }[]; rules: { name: string; severity: string }[]; files: { total: number } };

function check(root: string): { status: number | null; report: Report } {
  const result = spawnSync(SEMGUARD, ["check", "--no-server", "--no-cache", "--root", root, "--format", "json"], { encoding: "utf8", timeout: 60_000 });
  if (result.error) throw new Error(`Could not run ${SEMGUARD} (${result.error.message}). Install semguard 0.8 (npm install -g semguard, or the release binary from https://github.com/leostera/semguard/releases) or set SEMGUARD=/path/to/semguard.`);
  return { status: result.status, report: JSON.parse(result.stdout) as Report };
}

it("flags UI files that reach Node builtins, directly or through a shared module, and passes the allowed imports", () => {
  // A copy of the fixture project with this repo's rule and config.
  const project = path.join(work, "fixture");
  cpSync(path.join(ROOT, "semguard", "fixtures", "ui-no-host-imports"), project, { recursive: true });
  cpSync(path.join(ROOT, ".semguard"), path.join(project, ".semguard"), { recursive: true });
  cpSync(path.join(ROOT, "semguard.toml"), path.join(project, "semguard.toml"));
  const { status, report } = check(project);
  expect(report.files.total).toBe(7);
  expect(report.violations.map((v) => [v.file, v.bindings.Target, v.rule]).sort()).toEqual([
    ["components/direct.tsx", "node:fs", "ui-no-host-imports"],
    ["components/dynamic.tsx", "node:fs", "ui-no-host-imports"],
    ["components/legacy-bare.tsx", "fs", "ui-no-host-imports"],
    ["components/transitive.tsx", "lib/semguard-pilot-bridge.ts", "ui-no-host-imports"],
  ]);
  // Blocking rule (`deny` in semguard.toml): violations are errors and fail the check.
  expect(report.violations.every((v) => v.severity === "error")).toBe(true);
  expect(report.passed).toBe(false);
  expect(status).toBe(1);
});

it("finds no host-only import in this repo's UI", () => {
  const { status, report } = check(ROOT);
  expect(report.rules).toEqual([expect.objectContaining({ name: "ui-no-host-imports", severity: "error" })]);
  expect(report.files.total).toBeGreaterThan(100);
  expect(report.violations).toEqual([]);
  expect(report.passed).toBe(true);
  expect(status).toBe(0);
});
