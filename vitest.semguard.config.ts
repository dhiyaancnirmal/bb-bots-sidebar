import { defineConfig } from "vitest/config";
import base from "./vitest.config";

// SemGuard rule fixtures: runs the semguard CLI. Report-only, never part of `npm test`.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["semguard/**/*.test.ts"], maxWorkers: 1 },
});
