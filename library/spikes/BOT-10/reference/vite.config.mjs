import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const library = fileURLToPath(new URL("../../..", import.meta.url));
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  resolve: { alias: { "@": library }, dedupe: ["react", "react-dom"] },
  esbuild: { jsx: "automatic" },
  build: { outDir: process.env.REF_OUT, emptyOutDir: false, target: "es2022" },
});
