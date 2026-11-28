import { defineConfig } from "vitest/config";
// Spike tests stay out of the plugin's own gate: run with
//   npx vitest run --config spikes/BOT-5/vitest.config.ts
export default defineConfig({ test: { include: ["spikes/BOT-5/bb-plugin-bot5/*.test.ts"], maxWorkers: 2 } });
