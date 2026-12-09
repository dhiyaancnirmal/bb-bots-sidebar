import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

// BOT-117 heal proof on a copy of the live database. Never part of `npm test`.
export default defineConfig({ ...base, test: { ...base.test, include: ["spikes/BOT-117/*.proof.ts"], maxWorkers: 1, testTimeout: 600_000 } });
