import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { backend, project } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });
async function setup() { const host = await backend([project(), project("other")]); hosts.push(host); return host; }

it("deletes a bot in one step: chats unassigned, ownership and membership released, private state gone, nothing else touched", async () => {
  const host = await setup();
  const atlas = await host.create("Atlas", ["project", "other"]);
  const keep = await host.create("Keep", ["other"]);
  await host.harness.behavior.callRpc("state_apply", { botId: atlas.id, change: { target: "project", action: "own", projectId: "project" } });
  host.store.bind("t1", atlas.id); host.store.bind("t2", atlas.id); host.store.bind("keep-thread", keep.id);
  const directory = join(dirname(host.store.databasePath), "state", atlas.id);
  expect(existsSync(directory)).toBe(true);

  const result = await host.harness.behavior.callRpc("bot_delete", { botId: atlas.id });

  expect(result).toEqual({ unassignedConversations: 2 });
  expect(host.store.get(atlas.id)).toBeNull();
  expect(host.store.owner("t1")).toBeNull(); expect(host.store.owner("t2")).toBeNull();
  expect(host.store.owner("keep-thread")).toBe(keep.id);
  expect(host.store.projectOwner("project")).toBeUndefined();
  expect(existsSync(directory)).toBe(false);
  const list = await host.harness.behavior.callRpc("bots_list", null) as { bots: { id: string }[]; threadBindings: { threadId: string }[]; projectOwners: unknown[] };
  expect(list.bots.map((entry) => entry.id)).toEqual([keep.id]);
  expect(list.threadBindings.map((entry) => entry.threadId)).toEqual(["keep-thread"]);
  expect(list.projectOwners).toEqual([]);
  expect(host.harness.inspection.sdk.callsTo("projects.update")).toEqual([]);
  expect(host.harness.inspection.sdk.callsTo("files.write")).toEqual([]);
  // The released ownership is really gone: another bot can own the project now.
  await expect(host.harness.behavior.callRpc("state_apply", { botId: keep.id, change: { target: "project", action: "own", projectId: "project" } })).resolves.toBeTruthy();
  // The deleted conversations are free to be assigned again, e.g. to the other bot.
  expect(() => host.store.bind("t1", keep.id)).not.toThrow();
});

it("rejects deleting a bot that no longer exists and changes nothing", async () => {
  const host = await setup(); const keep = await host.create("Keep", []);
  await expect(host.harness.behavior.callRpc("bot_delete", { botId: "bot_missing" })).rejects.toThrow(/no longer exists/);
  expect(host.store.get(keep.id)).not.toBeNull();
});
