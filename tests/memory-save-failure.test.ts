import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { BotMetadata } from "../contract";
import { backend } from "./backend-fixture";

// An EIO at the moment MEMORY.md is written, after every check before it has passed.
const failMemoryWrite = vi.hoisted(() => ({ on: false }));
vi.mock("../lib/memory/atomic", async (original) => {
  const actual = await original<typeof import("../lib/memory/atomic")>();
  return {
    ...actual,
    writeFileAtomic: (path: string, ...rest: Parameters<typeof actual.writeFileAtomic> extends [string, ...infer R] ? R : never) => {
      if (failMemoryWrite.on && path.endsWith("MEMORY.md")) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      return actual.writeFileAtomic(path, ...rest);
    },
  };
});

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { failMemoryWrite.on = false; for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

it("saves nothing when the MEMORY.md write fails, so name and SOUL stay as they were and a retry of the same draft works", async () => {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  const row = host.store.require(bot.id);
  const draft = {
    botId: bot.id, name: "Edited Atlas", role: bot.role, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds,
    soul: "Edited SOUL", memory: "- New memory\n", expectedUpdatedAt: bot.updatedAt, expectedStateHashes: bot.stateHashes,
  };
  failMemoryWrite.on = true;
  await expect(host.harness.behavior.callRpc("bot_update", draft)).rejects.toThrow(/EIO/);
  failMemoryWrite.on = false;
  const reopened = await host.harness.behavior.callRpc("bot_prepare", { botId: bot.id }) as BotMetadata;
  expect(reopened).toMatchObject({ name: row.name, soul: row.soul, memory: "", updatedAt: row.updatedAt });
  expect(readFileSync(join(host.stateDirectory(bot.id), "MEMORY.md"), "utf8")).toBe("");
  const saved = await host.harness.behavior.callRpc("bot_update", draft) as BotMetadata;
  expect(saved).toMatchObject({ name: "Edited Atlas", soul: "Edited SOUL", memory: "- New memory\n" });
});
