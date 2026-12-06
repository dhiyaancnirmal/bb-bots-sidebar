import { afterEach, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { backend, hash, PERSONAL_ID, project, request } from "./backend-fixture";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryFacts } from "../lib/state-actions";
import { applyState, stateContent } from "../lib/private-state";
import { MEMORY_LIMIT_ERROR, MEMORY_MAX_CHARS } from "../lib/memory-limit";
import type { BotStore } from "../lib/bot-store";
import type { BotStateFile } from "../contract";

const racing = vi.hoisted(() => ({ update: null as ((store: BotStore, id: string, file: BotStateFile) => void) | null }));
vi.mock("../lib/private-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/private-state")>();
  return { ...actual, createPrivateBotState: (...args: Parameters<typeof actual.createPrivateBotState>) => {
    const state = actual.createPrivateBotState(...args);
    return { ...state, update: (...input: Parameters<typeof state.update>) => {
      racing.update?.(args[1], input[0], input[1]);
      return state.update(...input);
    } };
  } };
});
function concurrentState(store: BotStore, id: string, file: BotStateFile, content: string) {
  store.mutate(id, (bot) => {
    const next = applyState(bot, file, content);
    return { ...next, stateHashes: { ...next.stateHashes, [file]: hash(stateContent(next, file)) }, updatedAt: bot.updatedAt + 1 };
  });
}

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { racing.update = null; await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose())); });
const memoryFile = (host: Awaited<ReturnType<typeof backend>>, botId: string) => readFileSync(join(host.stateDirectory(botId), "MEMORY.md"), "utf8");
async function scope() {
  const host = await backend([project(), project("other")]); hosts.push(host);
  const bot = await host.create();
  const { threadId } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
  const ctx = { threadId, projectId: "project" };
  const read = async (target: string) => JSON.parse(await host.harness.behavior.callAgentTool("bot_read_state", { target }, ctx) as string);
  const update = async (change: unknown) => JSON.parse(await host.harness.behavior.callAgentTool("bot_update_state", change, ctx) as string);
  return { host, bot, threadId, read, update };
}

it("exposes object-root native schemas with target/action required", async () => {
  const { host } = await scope();
  const tools = host.harness.inspection.registrations.agentTools;
  expect(tools.map((tool) => tool.name)).toEqual(["bot_read_skill", "bot_read_state", "bot_update_state", "memory_update", "memory_read", "memory_log", "memory_search", "bot_raise", "bot_review_queue", "routine_no_update", "check_back"]);
  for (const tool of tools) expect((tool.inputSchema as { type: string }).type).toBe("object");
  expect((tools[2]!.inputSchema as { required: string[] }).required).toEqual(expect.arrayContaining(["target", "action"]));
  expect((tools[1]!.inputSchema as { properties: object }).properties).not.toHaveProperty("file");
});

it("always exposes bot_read_skill in agent configuration, including an all-skills empty selection", async () => {
  const { host, bot, threadId } = await scope();
  const context = makePluginAgentConfigurationContext({ thread: { id: threadId }, project: { id: "project" } });
  const withoutSkills = await host.harness.behavior.resolveAgentConfiguration(context);
  expect(withoutSkills.tools.map((tool) => tool.name)).toEqual(["bot_read_skill", "bot_read_state", "bot_update_state", "memory_update", "memory_read", "memory_log", "memory_search", "bot_raise", "routine_no_update", "check_back"]);
  host.store.mutate(bot.id, (current) => ({ ...current, skillIds: ["user:review"] }));
  const withSkills = await host.harness.behavior.resolveAgentConfiguration(context);
  expect(withSkills.tools.map((tool) => tool.name)).toEqual(["bot_read_skill", "bot_read_state", "bot_update_state", "memory_update", "memory_read", "memory_log", "memory_search", "bot_raise", "routine_no_update", "check_back"]);
});


it("accepts provider-supplied nulls for unused fields without treating them as edits", async () => {
  const { update, read } = await scope();
  const unused = { expectedRevision: null, name: null, role: null, soul: null, content: null, expectedSha256: null, values: null, keys: null, projectId: null };
  const result = await update({ target: "memory", action: "append", fact: "A real-provider fact.", ...unused });
  expect(result.state.facts).toEqual(["A real-provider fact."]);
  await update({ ...unused, target: "settings", action: "set", fact: null, values: { nullablePreference: null } });
  expect((await read("settings")).state.values).toEqual({ nullablePreference: null });
});

it("appends, deduplicates, and forgets exact memory facts", async () => {
  const { bot, read, update } = await scope();
  expect((await read("memory")).state.facts).toEqual([]);
  const first = await update({ target: "memory", action: "append", fact: "Prefer small changes." });
  expect(first).toMatchObject({ botId: bot.id, target: "memory", changed: true });
  expect(first.state.facts).toEqual(["Prefer small changes."]);
  expect((await update({ target: "memory", action: "append", fact: "Prefer small changes." })).changed).toBe(false);
  await update({ target: "memory", action: "append", fact: "Prefer small changes. Review them carefully." });
  const forgotten = await update({ target: "memory", action: "forget", fact: "Prefer small changes." });
  expect(forgotten.state.facts).toEqual(["Prefer small changes. Review them carefully."]);
  expect((await update({ target: "memory", action: "forget", fact: "Missing fact." })).changed).toBe(false);
});

it("lists hand-written bullets as written and dated entries by their text, leaving struck ones out", () => {
  const text = "# Memory\r\n\r\nA freeform note.\r\n- One fact.\r\n- 2026-12-01 · from thread t · Dated fact · until 2026-12-31\r\n- 2026-11-01 · ~~Old fact~~ · superseded 2026-12-01\r\n";
  expect(memoryFacts(text)).toEqual(["One fact.", "Dated fact"]);
});

it("sets/unsets only selected settings and preserves concurrent keys", async () => {
  const { host, bot, read, update } = await scope();
  await update({ target: "settings", action: "set", values: { style: "concise", timezone: "UTC", nested: { enabled: true } } });
  let raced = false;
  racing.update = (store, id, file) => {
    if (!raced && file === "settings.json") {
      raced = true;
      concurrentState(store, id, file, JSON.stringify({ style: "concise", timezone: "UTC", nested: { enabled: true }, concurrent: 42 }));
    }
  };
  const changed = await update({ target: "settings", action: "set", values: { style: "detailed", optional: null } });
  expect(changed.state.values).toEqual({ style: "detailed", timezone: "UTC", nested: { enabled: true }, concurrent: 42, optional: null });
  const removed = await update({ target: "settings", action: "unset", keys: ["style", "absent"] });
  expect(removed.state.values).toEqual({ timezone: "UTC", nested: { enabled: true }, concurrent: 42, optional: null });
  expect((await update({ target: "settings", action: "unset", keys: ["absent"] })).changed).toBe(false);
  expect((await read("settings")).state.values).toEqual(host.store.require(bot.id).settings);
});

it("requires a fresh revision for identity and never renames linked projects", async () => {
  const { host, bot, read, update } = await scope();
  const identity = await read("identity");
  const result = await update({ target: "identity", action: "set", expectedRevision: identity.revision, name: "Orion", soul: "A careful collaborator." });
  expect(result.state).toMatchObject({ name: "Orion", soul: "A careful collaborator.", role: "Research" });
  expect(host.store.require(bot.id).soul).toBe("A careful collaborator.");
  expect(host.harness.inspection.sdk.callsTo("projects.update")).toEqual([]);
  await expect(update({ target: "identity", action: "set", expectedRevision: identity.revision, role: "Stale edit" })).rejects.toThrow(/Identity changed/);
  const latest = await read("identity");
  expect((await update({ target: "identity", action: "set", expectedRevision: latest.revision, name: "Orion" })).changed).toBe(false);
});

it("joins/leaves projects without moving projects, files, or existing conversations", async () => {
  const { host, bot, read, update } = await scope();
  const initial = await read("project");
  expect(initial.state.available.map((project: { id: string }) => project.id)).toEqual(["project", "other"]);
  const joined = await update({ target: "project", action: "join", projectId: "other" });
  expect(joined.state.linked.map((project: { id: string }) => project.id)).toEqual(["project", "other"]);
  expect((await update({ target: "project", action: "join", projectId: "other" })).changed).toBe(false);
  const left = await update({ target: "project", action: "leave", projectId: "project" });
  expect(left.state.linked.map((project: { id: string }) => project.id)).toEqual(["other"]);
  expect((await update({ target: "project", action: "leave", projectId: "project" })).changed).toBe(false);
  expect(host.harness.inspection.sdk.callsTo("projects.create")).toHaveLength(0);
  expect(host.harness.inspection.sdk.callsTo("projects.update")).toEqual([]);
  expect((await read("memory")).botId).toBe(bot.id); // Existing conversation keeps its bot.
  await expect(update({ target: "project", action: "join", projectId: PERSONAL_ID })).rejects.toThrow(/existing work project/);
});

it("limits mutations to the current bot and rejects invalid target/action shapes", async () => {
  const { host, bot, update } = await scope(); const other = await host.create("Nova");
  for (const change of [
    { action: "append", fact: "x" },
    { target: "routine", action: "create" },
    { target: "memory", action: "set", fact: "x" },
    { target: "memory", action: "append", fact: "one\ntwo" },
    { target: "identity", action: "set", name: "No revision" },
    { target: "settings", action: "set", values: {} },
    { target: "settings", action: "set", values: JSON.parse('{"__proto__": {"polluted":true}}') },
    { target: "project", action: "join" },
    { target: "memory", action: "append", fact: "x", botId: other.id },
  ]) await expect(update(change)).rejects.toThrow();
  await update({ target: "memory", action: "append", fact: "Only Atlas knows this." });
  expect(memoryFile(host, bot.id)).toContain("Only Atlas knows this.");
  expect(memoryFile(host, other.id)).toBe("");
});

it("overwrites up to what loads and refuses more, while append makes room by archiving the oldest dated entries", async () => {
  const { bot, host, read, update } = await scope();
  const entry = (day: number) => `- 2026-11-${String(day).padStart(2, "0")} · ${"x".repeat(MEMORY_MAX_CHARS / 10 - 17)}`;
  const full = Array.from({ length: 10 }, (_, index) => entry(index + 1)).join("\n") + "\n";
  expect(full.length).toBeLessThanOrEqual(MEMORY_MAX_CHARS);
  const first = await update({ target: "memory", action: "overwrite", content: full, expectedSha256: (await read("memory")).state.sha256 });
  expect(first.state).toMatchObject({ characters: full.length, maxCharacters: MEMORY_MAX_CHARS });
  await expect(update({ target: "memory", action: "overwrite", content: "x".repeat(MEMORY_MAX_CHARS + 1), expectedSha256: first.state.sha256 })).rejects.toThrow(MEMORY_LIMIT_ERROR);
  expect(memoryFile(host, bot.id)).toBe(full);
  const appended = await update({ target: "memory", action: "append", fact: "The newest fact." });
  expect(appended.state.characters).toBeLessThanOrEqual(MEMORY_MAX_CHARS);
  expect(appended.state.facts.at(-1)).toBe("The newest fact.");
  expect(memoryFile(host, bot.id)).not.toContain(entry(1));
  expect(readFileSync(join(host.stateDirectory(bot.id), "memory", "archive.md"), "utf8")).toMatch(/^- 2026-11-01 · x+ · moved \d{4}-\d{2}-\d{2}\n$/);
});

it("overwrites only the memory read, supports clearing, and requires a fresh hash", async () => {
  const { read, update } = await scope();
  const old = await read("memory");
  await update({ target: "memory", action: "append", fact: "Newer fact" });
  await expect(update({ target: "memory", action: "overwrite", content: "Lost fact", expectedSha256: old.state.sha256 })).rejects.toThrow(/Memory changed.*bot_read_state/);
  await expect(update({ target: "memory", action: "overwrite", content: "Missing hash" })).rejects.toThrow(/expectedSha256/);
  const latest = await read("memory");
  expect((await update({ target: "memory", action: "overwrite", content: latest.state.content, expectedSha256: latest.state.sha256 })).changed).toBe(false);
  const cleared = await update({ target: "memory", action: "overwrite", content: "", expectedSha256: latest.state.sha256 });
  expect(cleared.state).toMatchObject({ content: "", characters: 0, facts: [] });
});

it("never retries a whole-memory overwrite after a concurrent write", async () => {
  const { bot, host, read, update } = await scope();
  const old = await read("memory");
  // Another writer reaches the file between the tool's read and its write.
  const competing = vi.fn(() => writeFileSync(join(host.stateDirectory(bot.id), "MEMORY.md"), "- Concurrent fact.\n"));
  racing.update = competing;
  await expect(update({ target: "memory", action: "overwrite", content: "Stale condensed text", expectedSha256: old.state.sha256 })).rejects.toThrow(/changed/);
  expect(competing).toHaveBeenCalledOnce();
  expect(memoryFile(host, bot.id)).toBe("- Concurrent fact.\n");
});

it("keeps an oversized MEMORY.md readable until a compliant overwrite, without losing archived instructions", async () => {
  const { bot, host, read, update } = await scope();
  host.store.save({ ...host.store.require(bot.id), agents: "Archived custom operating rules" });
  const oversized = "L".repeat(MEMORY_MAX_CHARS + 500);
  writeFileSync(join(host.stateDirectory(bot.id), "MEMORY.md"), oversized);
  await host.reload();
  const legacy = await read("memory");
  expect(legacy.state).toMatchObject({ characters: oversized.length, maxCharacters: MEMORY_MAX_CHARS, content: oversized });
  expect((await read("identity")).state).not.toHaveProperty("agents");
  await update({ target: "memory", action: "overwrite", content: "- Condensed legacy memory.\n", expectedSha256: legacy.state.sha256 });
  expect(memoryFile(host, bot.id)).toBe("- Condensed legacy memory.\n");
  expect(host.store.require(bot.id)).toMatchObject({ agents: "Archived custom operating rules" });
  await expect(update({ target: "identity", action: "set", expectedRevision: host.store.require(bot.id).updatedAt, agents: "Retired edit" })).rejects.toThrow();
});

it("keeps bot_update_state memory facts exact: a retry does not duplicate, forget removes it, and a 2,000-character fact is accepted", async () => {
  const { bot, host, read, update } = await scope();
  const fact = "Uses  two  spaces";
  const first = await update({ target: "memory", action: "append", fact });
  const retry = await update({ target: "memory", action: "append", fact });
  expect([first.changed, retry.changed]).toEqual([true, false]);
  expect((await read("memory")).state.facts).toEqual([fact]);
  expect((await update({ target: "memory", action: "forget", fact })).changed).toBe(true);
  expect((await read("memory")).state.facts).toEqual([]);
  expect(memoryFile(host, bot.id)).not.toContain("spaces");
  for (const length of [1001, 2000]) {
    const long = "y".repeat(length);
    expect((await update({ target: "memory", action: "append", fact: long })).changed).toBe(true);
    expect((await read("memory")).state.facts).toContain(long);
  }
});
