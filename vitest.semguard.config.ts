import { defineConfig } from "vitest/config";
import base from "./vitest.config";

// SemGuard CLI rule fixtures (needs external `semguard` 0.8 binary).
// The equivalent blocking TypeScript AST check runs in `npm run check` and `npm test`.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["semguard/**/*.test.ts"], maxWorkers: 1 },
});
