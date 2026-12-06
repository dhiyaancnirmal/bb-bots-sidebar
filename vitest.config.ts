import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const root = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: "@", replacement: root("./") },
      { find: /^@norbert_bodziony\/bloub\/plush$/, replacement: root("./node_modules/@norbert_bodziony/bloub/dist/package/plush.js") },
      { find: /^@norbert_bodziony\/bloub$/, replacement: root("./node_modules/@norbert_bodziony/bloub/dist/package/index.js") },
      { find: /^@solidjs\/web$/, replacement: root("./node_modules/@solidjs/web/dist/web.js") },
      { find: /^solid-js$/, replacement: root("./node_modules/solid-js/dist/solid.js") },
    ],
    dedupe: ["react", "react-dom"],
  },
  test: {
    setupFiles: ["tests/setup-orb-env.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"], restoreMocks: true,
    // The SDK harness uses durable SQLite and filesystem exports. Bound parallel
    // workers and allow disk contention without weakening behavioral assertions.
    maxWorkers: 4, testTimeout: 20_000,
    server: { deps: { inline: [/@norbert_bodziony\/bloub/, /@solidjs\/web/, /^solid-js/] } },
  },
});
