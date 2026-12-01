import { defineConfig } from "vitest/config";
import base from "./vitest.config";

// Live harness smoke: spawns the real claude and codex CLIs. Never part of `npm test`.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["smoke/**/*.smoke.test.ts"], maxWorkers: 1, testTimeout: 300_000, hookTimeout: 60_000 },
});
