import { defineConfig } from "vitest/config";
import base from "./vitest.config";

// Prompt-size measurement (scripts/prompt-sizes.measure.ts): prints numbers, asserts nothing. Never part of `npm test`.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["scripts/**/*.measure.ts"], maxWorkers: 1 },
});
