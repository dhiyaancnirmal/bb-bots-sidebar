import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

// Live read-only dry run of the worker board (BOT-36). Never part of `npm test`.
export default defineConfig({ ...base, test: { ...base.test, include: ["spikes/BOT-36/*.dryrun.ts"], maxWorkers: 1, testTimeout: 600_000 } });
