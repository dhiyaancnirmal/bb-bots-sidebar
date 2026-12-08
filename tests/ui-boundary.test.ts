import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { checkUiBoundary } from "../scripts/check-ui-boundary.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE_ROOT = path.join(ROOT, "semguard", "fixtures", "ui-no-host-imports");
const scratch = mkdtempSync(path.join(tmpdir(), "ui-boundary-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

it("flags direct, dynamic, bare, and transitive host imports on the SemGuard fixtures", () => {
  const result = checkUiBoundary(FIXTURE_ROOT);
  expect(result.violations.map((v) => [v.file, v.target, v.rule]).sort()).toEqual([
    ["components/direct.tsx", "node:fs", "ui-no-host-imports"],
    ["components/dynamic.tsx", "node:fs", "ui-no-host-imports"],
    ["components/legacy-bare.tsx", "fs", "ui-no-host-imports"],
    ["components/transitive.tsx", "lib/semguard-pilot-bridge.ts", "ui-no-host-imports"],
  ]);
});

it("blocks hooks/ and app/ imports of server/store modules while permitting type-only imports", () => {
  const project = path.join(scratch, "hooks-and-server");
  mkdirSync(path.join(project, "hooks"), { recursive: true });
  mkdirSync(path.join(project, "app"), { recursive: true });
  mkdirSync(path.join(project, "lib"), { recursive: true });
  writeFileSync(path.join(project, "lib", "foo-server.ts"), "export const x = 1;\n");
  writeFileSync(path.join(project, "lib", "foo-store.ts"), "export type Row = { id: string };\nexport const y = 2;\n");
  writeFileSync(path.join(project, "hooks", "bad-hook.ts"), "import { x } from '../lib/foo-server';\nexport const h = x;\n");
  writeFileSync(path.join(project, "app", "bad-app.tsx"), "import { y } from '@/lib/foo-store.js';\nexport const a = y;\n");
  writeFileSync(path.join(project, "hooks", "ok-type.ts"), "import { type Row } from '../lib/foo-store';\nexport type Out = Row;\n");

  const result = checkUiBoundary(project);
  expect(result.violations.map((v) => [v.file, v.target]).sort()).toEqual([
    ["app/bad-app.tsx", "lib/foo-store.ts"],
    ["hooks/bad-hook.ts", "lib/foo-server.ts"],
  ]);
});

it("reports zero host/server/Node imports in this repository's UI runtime graph", () => {
  const result = checkUiBoundary(ROOT);
  expect(result.scannedUiFiles).toBeGreaterThan(50);
  expect(result.violations).toEqual([]);
});
