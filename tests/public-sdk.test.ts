import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

it("uses the public SDK and declared packages without private BB imports", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifests = ["../package.json", "../library/package.json"].map((path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")));
  const packages = [...new Set(manifests.flatMap((manifest) => Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })))];
  const allowed = packages.map(name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:/.*)?$`));
  const scan = experimental_scanPublicSdkOnly(root, { allow: [...allowed, /^@\/(?:components|lib|hooks)\/[\w/.-]+$/, /^@\/contract$/] });
  // Spike scripts are throwaway and never bundled; their recorders load a machine-local Playwright by path.
  // SemGuard's known-bad fixtures import Node builtins on purpose and are never bundled either.
  expect(scan.violations.filter((v) => !(v.reason === "dynamic-specifier" && v.file.startsWith("spikes/")) && !v.file.startsWith("semguard/fixtures/"))).toEqual([]);
  expect(scan.privateDependencies).toEqual([]);
});
