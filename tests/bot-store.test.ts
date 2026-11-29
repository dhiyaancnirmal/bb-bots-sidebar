import { afterEach, expect, it } from "vitest";
import { backend } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });

it("warns and skips one corrupt bot row while listing valid bots", async () => {
  const host = await backend(); hosts.push(host);
  const valid = await host.create("Atlas");
  host.seedLegacy({ id: "bot_corrupt", unexpected: "shape" });

  expect(host.store.list().map((bot) => bot.id)).toEqual([valid.id]);
  expect(host.harness.inspection.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("Skipping corrupt bot row bot_corrupt"))).toBe(true);
});
