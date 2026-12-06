// Wave 5: the bot menu's server side — pin, move to section, duplicate and branch — on the SDK fake host.
import { existsSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import { metadataSchema, rpcContract, type BotMetadata } from "../contract";
import { backend } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

async function setup() {
  const host = await backend(); hosts.push(host);
  const call = (method: keyof typeof rpcContract, input: unknown = null) => host.harness.behavior.callRpc(method, input);
  const list = async () => rpcContract.bots_list.output.parse(await call("bots_list"));
  return { host, call, list };
}
const rawRow = (host: Awaited<ReturnType<typeof backend>>, id: string) => JSON.parse((host.bb.storage.database().prepare("SELECT data FROM bots WHERE id = ?").get(id) as { data: string }).data) as Record<string, unknown>;

describe("pin", () => {
  it("pins in order, unpins, survives a reload, and never touches bots.data", async () => {
    const { host, call, list } = await setup();
    const atlas = await host.create("Atlas"), beryl = await host.create("Beryl");
    const before = rawRow(host, atlas.id);
    await call("bot_pin_set", { botId: beryl.id, pinned: true });
    expect(await call("bot_pin_set", { botId: atlas.id, pinned: true })).toEqual({ pinnedBotIds: [beryl.id, atlas.id] });
    expect(rawRow(host, atlas.id)).toEqual(before);
    await host.reload();
    expect((await list()).pinnedBotIds).toEqual([beryl.id, atlas.id]);
    await call("bot_pin_set", { botId: beryl.id, pinned: false });
    expect((await list()).pinnedBotIds).toEqual([atlas.id]);
    // A deleted bot leaves the pins.
    await call("bot_delete", { botId: atlas.id });
    expect((await list()).pinnedBotIds).toEqual([]);
    await expect(call("bot_pin_set", { botId: atlas.id, pinned: true })).rejects.toThrow(/no longer exists/);
  });
});

describe("move to section", () => {
  it("moves a bot to the end of a section and back to Main, and refuses a deleted section", async () => {
    const { host, call, list } = await setup();
    const atlas = await host.create("Atlas"); await host.create("Beryl");
    const section = rpcContract.section_create.output.parse(await call("section_create", { name: "Research" }));
    const moved = metadataSchema.parse(await call("bot_section_set", { botId: atlas.id, sectionId: section.id }));
    expect(moved.sectionId).toBe(section.id);
    expect(moved.order).toBeGreaterThan(Math.max(...(await list()).bots.filter((bot) => bot.id !== atlas.id).map((bot) => bot.order)));
    expect(metadataSchema.parse(await call("bot_section_set", { botId: atlas.id, sectionId: null })).sectionId).toBeNull();
    await expect(call("bot_section_set", { botId: atlas.id, sectionId: "missing" })).rejects.toThrow(/Section no longer exists/);
  });
});

describe("duplicate", () => {
  it("copies persona, harness, model and section only: no memory, journal, settings, conversations or projects", async () => {
    const { host, call, list } = await setup();
    const section = rpcContract.section_create.output.parse(await call("section_create", { name: "Ops" }));
    const preset = { execution: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: null }, initialPrompt: "", workspace: "checkout" };
    const source = metadataSchema.parse(await call("bot_create", {
      name: "Atlas", role: "Research", hostId: "host-home", avatar: { color: "#168b75", shape: "round", expression: "curious", motion: "still" }, sectionId: section.id,
      linkedProjectIds: ["project"], ownedProjectIds: ["project"], soul: "You are Atlas.", memory: "- A private fact\n", settings: { reviewQueue: true },
      launchPreset: preset, fallback: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" }, skillIds: ["user:review"], favoriteModels: ["codex|gpt-6.2-sol"], preferSwitchableProvider: true,
    }));
    host.threads.set("conversation", makeThreadResponse({ id: "conversation", projectId: "project" }));
    host.store.bind("conversation", source.id);
    const copy = metadataSchema.parse(await call("bot_duplicate", { botId: source.id }));
    expect(copy.id).not.toBe(source.id);
    expect(copy).toMatchObject({
      name: "Atlas copy", role: "Research", avatar: source.avatar, sectionId: section.id, hostId: "host-home", soul: "You are Atlas.",
      launchPreset: source.launchPreset, fallback: source.fallback, skillIds: ["user:review"], favoriteModels: ["codex|gpt-6.2-sol"], preferSwitchableProvider: true,
      memory: "", settings: {}, linkedProjectIds: [], mainThreadId: null,
    });
    expect(copy.threadOrder).toBeUndefined();
    const listed = await list();
    expect(listed.threadBindings.filter((binding) => binding.botId === copy.id)).toEqual([]);
    expect(listed.projectOwners).toEqual([{ projectId: "project", botId: source.id }]);
    expect(host.store.memoryJournal.list(copy.id, 10)).toEqual([]);
    // The copy's private folder holds only its own exports and empty memory, never the source's files.
    const files = readdirSync(host.stateDirectory(copy.id));
    expect(files).not.toContain("memory.md");
    expect(existsSync(host.stateDirectory(copy.id))).toBe(true);
    // The original is untouched.
    expect(listed.bots.find((bot) => bot.id === source.id)).toMatchObject({ memory: "- A private fact\n", settings: { reviewQueue: true }, linkedProjectIds: ["project"] });
    // Duplicating twice makes two bots, each named after the source.
    expect(metadataSchema.parse(await call("bot_duplicate", { botId: source.id })).name).toBe("Atlas copy");
  });

  it("keeps the copy's bots.data free of keys the previous build does not know", async () => {
    const { host, call } = await setup();
    const source = await host.create("Atlas");
    const copy = metadataSchema.parse(await call("bot_duplicate", { botId: source.id }));
    expect(Object.keys(rawRow(host, copy.id)).sort()).toEqual(Object.keys(rawRow(host, source.id)).sort());
  });
});

describe("branch conversation", () => {
  it("forks the bot's conversation in its environment with no message, and keeps the branch with the bot", async () => {
    const { host, call } = await setup();
    const bot: BotMetadata = await host.create("Atlas");
    host.threads.set("conversation", makeThreadResponse({ id: "conversation", projectId: "project", environmentId: "env-1" }));
    host.store.bind("conversation", bot.id);
    const { threadId } = rpcContract.conversation_branch.output.parse(await call("conversation_branch", { botId: bot.id, threadId: "conversation" }));
    expect(host.forks).toEqual([{ threadId, sourceThreadId: "conversation", environment: { type: "reuse", environmentId: "env-1" }, input: undefined }]);
    expect(host.store.owner(threadId)).toBe(bot.id);
  });

  it("refuses another bot's conversation and an archived one", async () => {
    const { host, call } = await setup();
    const atlas = await host.create("Atlas"), beryl = await host.create("Beryl");
    host.threads.set("theirs", makeThreadResponse({ id: "theirs", projectId: "project", environmentId: "env-1" }));
    host.store.bind("theirs", beryl.id);
    await expect(call("conversation_branch", { botId: atlas.id, threadId: "theirs" })).rejects.toThrow(/does not belong/);
    host.threads.set("old", makeThreadResponse({ id: "old", projectId: "project", environmentId: "env-1", archivedAt: 1 }));
    host.store.bind("old", atlas.id);
    await expect(call("conversation_branch", { botId: atlas.id, threadId: "old" })).rejects.toThrow(/archived or deleted/);
    expect(host.forks).toEqual([]);
  });
});
