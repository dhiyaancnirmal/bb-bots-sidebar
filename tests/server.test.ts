import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import { MEMORY_MAX_CHARS } from "../lib/memory-limit";
import { memoryEntry } from "../lib/memory/notes";
import { avatar, backend, hash, PERSONAL_ID, request, project } from "./backend-fixture";

const instances: Awaited<ReturnType<typeof backend>>[] = [];
async function setup(projects = [project()]) { const host = await backend(projects); instances.push(host); return host; }
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });
const editable = (bot: BotMetadata) => ({ botId: bot.id, name: bot.name, role: bot.role, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, soul: bot.soul, expectedUpdatedAt: bot.updatedAt, expectedStateHashes: bot.stateHashes });
const asJSON = (value: unknown) => JSON.parse(value as string);
const memoryFile = (host: Awaited<ReturnType<typeof backend>>, botId: string) => readFile(join(host.stateDirectory(botId), "MEMORY.md"), "utf8");

function legacyRecord() {
  return { id: "bot_legacy", name: "Legacy bot", role: "Research", avatar, hostId: "host-project", homePath: "/legacy/bot-home", homeProjectId: "old-home", linkedProjectIds: ["project"], mainThreadId: "old-main", hiddenUntilActivity: false, hiddenAt: null, sectionId: null, order: 0, soul: "Cached identity", agents: "Cached rules", memory: "Cached memory", settings: { cached: true }, stateHashes: { "SOUL.md": hash("Cached identity"), "AGENTS.md": hash("Cached rules"), "MEMORY.md": hash("Cached memory"), "settings.json": hash('{"cached":true}') }, updatedAt: 1, legacyProjectId: "project" };
}

describe("private bot identities", () => {
  it("serves the plugin-owned Plush textures through exact authenticated plugin routes", async () => {
    const host = await setup();
    const response = await host.harness.behavior.fetchHttp("GET", "/plush/forme-cercle.webp");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toContain("immutable");
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBeGreaterThan(1000);
    expect(Array.from(body.slice(8, 12)).map((byte) => String.fromCharCode(byte)).join("")).toBe("WEBP");
    await expect(host.harness.behavior.fetchHttp("GET", "/plush/../bot.svg")).rejects.toThrow(/no http route/);
  });

  it("persists launch presets privately and preserves them through older clients and reloads", async () => {
    const host = await setup();
    const launchPreset = { execution: { providerId: "test-harness", model: "example", reasoningLevel: "deep", serviceTier: "priority", permissionMode: null }, workspace: "worktree", initialPrompt: "Review the changes." };
    let bot = await host.harness.behavior.callRpc("bot_create", { name: "Preset bot", role: "Reviewer", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [], soul: "", launchPreset }) as BotMetadata;
    expect(bot.launchPreset).toEqual(launchPreset);
    await host.reload();
    bot = host.store.require(bot.id);
    expect(bot.launchPreset).toEqual(launchPreset);
    const stale = editable(bot);
    bot = await host.harness.behavior.callRpc("bot_update", { ...editable(bot), name: "Renamed" }) as BotMetadata;
    expect(bot.launchPreset).toEqual(launchPreset);
    await expect(host.harness.behavior.callRpc("bot_update", { ...stale, launchPreset: null, memory: "Stale memory" })).rejects.toThrow(/changed while editing/);
    expect(host.store.require(bot.id).launchPreset).toEqual(launchPreset);
    expect(host.store.require(bot.id).memory).toBe("");
    expect(JSON.parse(await readFile(join(host.stateDirectory(bot.id), "bot.json"), "utf8")).launchPreset).toEqual(launchPreset);
    const cleared = await host.harness.behavior.callRpc("bot_update", { ...editable(bot), launchPreset: null }) as BotMetadata;
    expect(cleared.launchPreset).toBeNull();
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("never overwrites a submitted execution choice with the bot's saved preset", async () => {
    const host = await setup(); let bot = await host.create();
    bot = await host.harness.behavior.callRpc("bot_update", { ...editable(bot), launchPreset: { execution: { providerId: "saved-harness", model: "saved-model", reasoningLevel: "deep", permissionMode: "full" }, workspace: "worktree", initialPrompt: "Saved prompt" } }) as BotMetadata;
    const chosen = { ...request(PERSONAL_ID), providerId: "chosen-harness", model: "chosen-model", reasoningLevel: "adaptive", serviceTier: "priority", permissionMode: "accept-edits", sessionOptions: { thinking: true } };
    await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: chosen });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({ ...chosen, input: expect.arrayContaining(chosen.input) });
    expect(host.initialConfigurations[0]?.instructions).toContain("You are Atlas.");
  });

  it("preserves current composer session options through validation and spawn", async () => {
    const host = await setup(); const bot = await host.create();
    const sessionOptions = { mode: "plan", thinking: true };
    await host.harness.behavior.callRpc("conversation_create", {
      botId: bot.id, request: { ...request("project"), sessionOptions },
    });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({ sessionOptions });
  });

  it("preserves composer attachment provenance through validation and spawn", async () => {
    const host = await setup(); const bot = await host.create();
    const input = [
      { type: "localImage", path: "attachments/pasted.png", sourceProjectId: "project", hostId: "host-project" },
      { type: "localFile", path: "attachments/spec.pdf", sourceProjectId: "project", hostId: "host-project" },
    ];
    await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: { ...request("project"), input } });
    const submitted = host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { input: unknown[] };
    expect(submitted.input.slice(0, input.length)).toEqual(input);
  });

  it.each([
    { type: "existing", hostId: "host-gb300" },
    { type: "new", machineProviderId: "test-machines", inputs: { size: "gpu", options: [true, null, 2] } },
    undefined,
  ] as const)("forwards provider environments and machine selection unchanged (%j)", async (machine) => {
    const host = await setup(); const bot = await host.create();
    const environment = {
      type: "provider", environmentProviderId: "test-workspace",
      inputs: { path: "/work/project", branch: { name: "main" } },
      ...(machine ? { machine } : {}),
    };
    await host.harness.behavior.callRpc("conversation_create", {
      botId: bot.id, request: { ...request("project"), environment },
    });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({ environment });
    expect((host.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0] as { environment: unknown }).environment).toEqual(environment);
  });

  it("creates private ID-keyed state without projects or execution-host filesystem writes", async () => {
    const host = await setup(); const bot = await host.create("Atlas", []);
    expect(bot.stateReady).toBe(true);
    expect(bot.legacyHomeProjectId).toBeNull();
    expect(bot).not.toHaveProperty("homePath");
    expect(bot).not.toHaveProperty("homeProjectId");
    expect(bot.linkedProjectIds).toEqual([]);
    const directory = host.stateDirectory(bot.id);
    expect(await readFile(join(directory, "SOUL.md"), "utf8")).toBe("You are Atlas.");
    await expect(readFile(join(directory, "AGENTS.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(directory, "MEMORY.md"), "utf8")).toBe("");
    expect(JSON.parse(await readFile(join(directory, "settings.json"), "utf8"))).toEqual({});
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "SOUL.md"))).mode & 0o777).toBe(0o600);
    for (const method of ["projects.create", "projects.update", "files.write", "files.mkdir", "hosts.directory"]) expect(host.harness.inspection.sdk.callsTo(method)).toHaveLength(0);
    const list = await host.harness.behavior.callRpc("bots_list", null) as { projects: { id: string }[]; personalProjectId: string };
    expect(list.projects.map((p) => p.id)).toEqual(["project"]);
    expect(list.personalProjectId).toBe(PERSONAL_ID);
  });

  it.each([PERSONAL_ID, "project"])("keeps two bots separate in %s and binds before first-turn instructions", async (projectId) => {
    const host = await setup(); const first = await host.create("Atlas"); const second = await host.create("Nova");
    const input = request(projectId);
    const a = await host.harness.behavior.callRpc("conversation_create", { botId: first.id, request: input }) as { threadId: string };
    const b = await host.harness.behavior.callRpc("conversation_create", { botId: second.id, request: input }) as { threadId: string };
    expect(host.initialConfigurations[0]?.instructions).toContain("You are Atlas.");
    expect(host.initialConfigurations[0]?.instructions).not.toContain("You are Nova.");
    expect(host.initialConfigurations[1]?.instructions).toContain("You are Nova.");
    expect(host.initialConfigurations[0]?.instructions).not.toContain(host.stateDirectory(first.id));
    expect(host.initialConfigurations[0]?.tools).toEqual(["bot_read_skill", "bot_read_state", "bot_update_state", "memory_update", "memory_read", "memory_log", "memory_search", "bot_raise", "routine_no_update", "check_back"]);
    const bindings = (await host.harness.behavior.callRpc("bots_list", null) as { threadBindings: unknown[] }).threadBindings;
    expect(bindings).toEqual(expect.arrayContaining([{ threadId: a.threadId, botId: first.id }, { threadId: b.threadId, botId: second.id }]));
    const submitted = host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { input: unknown[]; environment: unknown; executionInputSources: unknown };
    expect(submitted.input.slice(0, input.input.length)).toEqual(input.input);
    expect(submitted.executionInputSources).toEqual(input.executionInputSources);
    expect(submitted.environment).toEqual(input.environment);
    expect(submitted.input.at(-1)).toMatchObject({ type: "text", visibility: "agent-only" });
    const unrelated = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "unrelated" }, project: { id: projectId } }));
    expect(unrelated.instructions).toBeNull(); expect(unrelated.tools).toEqual([]);
    expect(unrelated.skills).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toEqual([]);
  });

  it("preserves schedules and ownership across reload", async () => {
    const host = await setup(); const bot = await host.create(); const when = Date.now() + 86_400_000;
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: { ...request(PERSONAL_ID), sendAt: when }, makeMain: true }) as { threadId: string };
    expect(host.initialConfigurations).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({ sendAt: when, projectId: PERSONAL_ID });
    await host.reload();
    // A resumed session can be configured before its next dispatch: the reload reads the conversations.
    await vi.waitFor(async () => {
      const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: created.threadId }, project: { id: PERSONAL_ID } }));
      expect(config.instructions).toContain("You are Atlas.");
      expect(config.skills).toEqual(["bots-sidebar"]);
    });
    expect(host.store.require(bot.id).mainThreadId).toBe(created.threadId);
  });

  it("retires a successful staged start once the thread is explicitly bound", async () => {
    const host = await setup(); const bot = await host.create();
    const pending = makeThreadResponse({ id: "pending", projectId: PERSONAL_ID, originPluginId: host.bb.pluginId });
    host.threads.set(pending.id, pending);
    host.harness.inspection.sdk.stub("threads.spawn", async () => pending);
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) }) as { threadId: string };
    expect(created.threadId).toBe(pending.id);
    const countStarts = () => (host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM bot_starts").get() as { count: number }).count;
    expect(countStarts()).toBe(0);
    expect(host.store.owner(pending.id)).toBe(bot.id);
    const sent = host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { input: ReturnType<typeof request>["input"] };
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: pending, input: { blocks: sent.input } }));
    expect(countStarts()).toBe(0);
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: pending.id }, project: { id: PERSONAL_ID } }));
    expect(config.instructions).toContain("You are Atlas.");
  });

  it("cleans the staged start token when spawn throws, even after a lost create response", async () => {
    const host = await setup(); const bot = await host.create();
    const pending = makeThreadResponse({ id: "pending", projectId: PERSONAL_ID, originPluginId: host.bb.pluginId });
    host.harness.inspection.sdk.stub("threads.spawn", async () => { host.threads.set(pending.id, pending); throw new Error("Connection lost after creation"); });
    await expect(host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) })).rejects.toThrow(/Connection lost/);
    const sent = host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { input: ReturnType<typeof request>["input"] };
    await host.reload();
    expect((host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM bot_starts").get() as { count: number }).count).toBe(0);
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: pending, input: { blocks: sent.input } }));
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: pending.id }, project: { id: PERSONAL_ID } }));
    expect(config.instructions).toBeNull();
    expect(config.tools).toEqual([]);
  });

  it("a child of a bot conversation is a subagent: no bot instructions, state tools or binding; a fork is an agent too", async () => {
    const host = await setup(); const bot = await host.create();
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) }) as { threadId: string };
    const child = makeThreadResponse({ id: "child", parentThreadId: created.threadId, projectId: "other-project" }); host.threads.set(child.id, child);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: child });
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: child.id, parentThreadId: created.threadId }, project: { id: "other-project" } }));
    expect(config).toMatchObject({ tools: [], skills: [] }); expect(config.instructions ?? "").toBe("");
    await expect(host.harness.behavior.callAgentTool("bot_read_state", { target: "identity" }, { threadId: child.id, projectId: "other-project" })).rejects.toThrow(/own conversation/);
    expect(host.store.owner(child.id)).toBeNull();
    expect(host.store.require(bot.id).linkedProjectIds).not.toContain("other-project");
    // BB sets parentThreadId on forks too. A fork continues the bot's ownership but is not its conversation:
    // it never gets the bot's instructions (BOT-52).
    const fork = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "fork", parentThreadId: created.threadId, sourceThreadId: created.threadId }, project: { id: "project" } }));
    expect(fork.instructions ?? "").toBe("");
    const childFork = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "child-fork", sourceThreadId: child.id }, project: { id: "project" } }));
    expect(childFork).toMatchObject({ tools: [], skills: [] }); expect(childFork.instructions ?? "").toBe("");
  });

  it("stores Show in sidebar per subagent, refuses it for non-subagents, and keeps a chat nested by hand listed", async () => {
    const host = await setup(); const bot = await host.create();
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) }) as { threadId: string };
    host.threads.set("sub", makeThreadResponse({ id: "sub", parentThreadId: created.threadId, projectId: PERSONAL_ID }));
    host.threads.set("chat", makeThreadResponse({ id: "chat", projectId: PERSONAL_ID }));
    const visible = async () => ((await host.harness.behavior.callRpc("bots_list", null)) as { visibleSubagentIds: string[] }).visibleSubagentIds;
    await host.harness.behavior.callRpc("subagent_visibility_set", { threadId: "sub", visible: true });
    expect(await visible()).toEqual(["sub"]);
    await expect(host.harness.behavior.callRpc("subagent_visibility_set", { threadId: created.threadId, visible: true })).rejects.toThrow(/background threads/);
    await expect(host.harness.behavior.callRpc("subagent_visibility_set", { threadId: "chat", visible: true })).rejects.toThrow(/background threads/);
    await host.harness.behavior.callRpc("subagent_visibility_set", { threadId: "sub", visible: false });
    expect(await visible()).toEqual([]);
    host.harness.inspection.sdk.stub("threads.update", async ({ threadId, parentThreadId }: { threadId: string; parentThreadId: string }) => {
      const updated = { ...host.threads.get(threadId)!, parentThreadId }; host.threads.set(threadId, updated); return updated;
    });
    await host.harness.behavior.callRpc("conversation_nest", { threadId: "chat", parentThreadId: created.threadId });
    expect(await visible()).toEqual(["chat"]);
    expect(host.store.owner("chat")).toBeNull();
  });

  it("an existing thread adopted under a bot conversation later stays itself", async () => {
    const host = await setup(); const bot = await host.create();
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) }) as { threadId: string };
    const worker = makeThreadResponse({ id: "worker", projectId: "other-project", status: "idle" }); host.threads.set(worker.id, worker);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: worker });
    host.threads.set(worker.id, { ...worker, parentThreadId: created.threadId });
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: worker.id, parentThreadId: created.threadId }, project: { id: "other-project" } }));
    expect(config).toMatchObject({ tools: [], skills: [] }); expect(config.instructions ?? "").toBe("");
    // An agent below the bot: its preview shows the skill tool and no bot prompt (BOT-52).
    expect(await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: worker.id })).toEqual({ botId: bot.id, agentOf: bot.name, tools: ["bot_read_skill"], skills: [], sections: [] });
    expect(await host.harness.behavior.callRpc("thread_bot", { threadId: worker.id })).toMatchObject({ botId: null });
    expect(host.store.owner(worker.id)).toBeNull();
    expect(host.store.require(bot.id).linkedProjectIds).not.toContain("other-project");
  });

  it("joins explicitly selected work projects but rejects missing projects and stealing conversations", async () => {
    const host = await setup([project(), project("other")]); const a = await host.create("Atlas"); const b = await host.create("Nova");
    await host.harness.behavior.callRpc("conversation_create", { botId: a.id, request: request("other") });
    expect(host.store.require(a.id).linkedProjectIds).toContain("other");
    const beforeInvalid = host.store.require(a.id).linkedProjectIds;
    await expect(host.harness.behavior.callRpc("conversation_create", { botId: a.id, request: request("missing") })).rejects.toThrow(/existing work project/);
    expect(host.store.require(a.id).linkedProjectIds).toEqual(beforeInvalid);
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: a.id, request: request(PERSONAL_ID) }) as { threadId: string };
    await expect(host.harness.behavior.callRpc("conversation_assign", { botId: b.id, threadId: created.threadId })).rejects.toThrow(/another bot/);
    await expect(host.harness.behavior.callRpc("main_set", { botId: b.id, threadId: created.threadId })).rejects.toThrow(/does not belong/);
  });
});

describe("private state data", () => {
  it("reads/writes state while the execution machine is offline and exposes no storage paths", async () => {
    const host = await setup(); const bot = await host.create();
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
    host.offline.add("host-home"); const ctx = { threadId: created.threadId, projectId: "project" };
    const before = asJSON(await host.harness.behavior.callAgentTool("bot_read_state", { target: "memory" }, ctx));
    expect(before.state.sha256).toBe(hash("")); expect(before.state).not.toHaveProperty("path");
    const result = asJSON(await host.harness.behavior.callAgentTool("bot_update_state", { target: "memory", action: "append", fact: "Prefer focused changes." }, ctx));
    const entry = `${memoryEntry("Prefer focused changes.", { source: `thread ${created.threadId}` })}\n`;
    expect(result.state.sha256).toBe(hash(entry));
    expect(result.state.facts).toEqual(["Prefer focused changes."]);
    expect(result.state).not.toHaveProperty("path");
    expect(await memoryFile(host, bot.id)).toBe(entry);
    expect(host.harness.inspection.sdk.callsTo("files.write")).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("hosts.directory")).toEqual([]);
    const identity = asJSON(await host.harness.behavior.callAgentTool("bot_read_state", { target: "identity" }, ctx));
    expect(identity.state).not.toHaveProperty("homePath"); expect(identity.state).not.toHaveProperty("hostId");
  });

  it("rejects stale expected hashes without changing canonical state", async () => {
    const host = await setup(); const bot = await host.create();
    const before = await host.harness.behavior.callRpc("state_read", { botId: bot.id, file: "MEMORY.md" }) as { sha256: string };
    await host.harness.behavior.callRpc("state_update", { botId: bot.id, file: "MEMORY.md", content: "New state", expectedSha256: before.sha256 });
    await expect(host.harness.behavior.callRpc("state_update", { botId: bot.id, file: "MEMORY.md", content: "Stale state", expectedSha256: before.sha256 })).rejects.toThrow(/changed/);
    expect(await memoryFile(host, bot.id)).toBe("New state");
  });

  it("saves identity atomically and rejects incorrect hashes before changing any fields", async () => {
    const host = await setup(); const bot = await host.create();
    await expect(host.harness.behavior.callRpc("bot_update", { ...editable(bot), name: "New name", soul: "New soul", expectedStateHashes: { ...bot.stateHashes, "SOUL.md": "0".repeat(64) } })).rejects.toThrow(/changed/);
    expect(host.store.require(bot.id)).toMatchObject({ name: "Atlas", soul: "You are Atlas.", updatedAt: bot.updatedAt });
    const updated = await host.harness.behavior.callRpc("bot_update", { ...editable(bot), name: "New name", soul: "New soul" }) as BotMetadata;
    expect(updated).toMatchObject({ name: "New name", soul: "New soul" });
    expect(host.harness.inspection.sdk.callsTo("projects.update")).toEqual([]);
    await expect(host.harness.behavior.callRpc("bot_update", editable(bot))).rejects.toThrow(/changed while editing/);
  });

  it("can create a bot while its execution host is offline", async () => {
    const host = await setup(); host.offline.add("host-home");
    const bot = await host.create("Offline-ready", []);
    expect(bot.stateReady).toBe(true);
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("files.mkdir")).toEqual([]);
  });

  it("rejects filesystem path arguments and invalid JSON/state file names", async () => {
    const host = await setup(); const bot = await host.create();
    const settings = await host.harness.behavior.callRpc("state_read", { botId: bot.id, file: "settings.json" }) as { sha256: string };
    await expect(host.harness.behavior.callRpc("state_update", { botId: bot.id, file: "settings.json", content: "[]", expectedSha256: settings.sha256 })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("state_read", { botId: bot.id, file: "../SOUL.md" })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_create", { name: "Invalid", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [], soul: "", homePath: "/projects/project" })).rejects.toThrow();
  });

  it("defaults create memory/settings and accepts initial private state", async () => {
    const host = await setup();
    const omitted = await host.create("Defaults", []);
    expect(omitted).toMatchObject({ memory: "", settings: {} });
    expect(await readFile(join(host.stateDirectory(omitted.id), "MEMORY.md"), "utf8")).toBe("");
    expect(JSON.parse(await readFile(join(host.stateDirectory(omitted.id), "settings.json"), "utf8"))).toEqual({});
    const created = await host.harness.behavior.callRpc("bot_create", {
      name: "Seeded", role: "Research", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [],
      soul: "You are Seeded.", memory: "- Remember the user.\n", settings: { tone: "concise" },
    }) as BotMetadata;
    expect(created).toMatchObject({ memory: "- Remember the user.\n", settings: { tone: "concise" } });
    expect(await readFile(join(host.stateDirectory(created.id), "MEMORY.md"), "utf8")).toBe("- Remember the user.\n");
    expect(JSON.parse(await readFile(join(host.stateDirectory(created.id), "settings.json"), "utf8"))).toEqual({ tone: "concise" });
    expect(created.stateHashes["MEMORY.md"]).toBe(hash("- Remember the user.\n"));
    expect(host.harness.inspection.sdk.callsTo("files.write")).toEqual([]);
  });

  it("saves identity and private state atomically across all three active files", async () => {
    const host = await setup(); const bot = await host.create();
    const updated = await host.harness.behavior.callRpc("bot_update", {
      ...editable(bot), name: "Orion", soul: "New soul",
      memory: "- Keep facts short.\n", settings: { timezone: "UTC" },
    }) as BotMetadata;
    expect(updated).toMatchObject({ name: "Orion", soul: "New soul", memory: "- Keep facts short.\n", settings: { timezone: "UTC" } });
    const directory = host.stateDirectory(bot.id);
    expect(await readFile(join(directory, "SOUL.md"), "utf8")).toBe("New soul");
    await expect(readFile(join(directory, "AGENTS.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(directory, "MEMORY.md"), "utf8")).toBe("- Keep facts short.\n");
    expect(JSON.parse(await readFile(join(directory, "settings.json"), "utf8"))).toEqual({ timezone: "UTC" });
    expect(updated.stateHashes).toMatchObject({
      "SOUL.md": hash("New soul"), "AGENTS.md": null,
      "MEMORY.md": hash("- Keep facts short.\n"), "settings.json": hash(`${JSON.stringify({ timezone: "UTC" }, null, 2)}\n`),
    });
  });

  it("rejects stale memory/settings hashes without a partial save or export", async () => {
    const host = await setup(); const bot = await host.create();
    const before = host.store.require(bot.id);
    const stale = { ...bot.stateHashes, "MEMORY.md": "0".repeat(64) };
    await expect(host.harness.behavior.callRpc("bot_update", {
      ...editable(bot), name: "Must not save", soul: "Must not save",
      memory: "- Stale memory.\n", settings: { stale: true }, expectedStateHashes: stale,
    })).rejects.toThrow(/changed/);
    expect(host.store.require(bot.id)).toMatchObject({ name: "Atlas", soul: "You are Atlas.", memory: "", settings: {}, updatedAt: before.updatedAt });
    expect(await readFile(join(host.stateDirectory(bot.id), "MEMORY.md"), "utf8")).toBe("");
    expect(JSON.parse(await readFile(join(host.stateDirectory(bot.id), "settings.json"), "utf8"))).toEqual({});
    await expect(host.harness.behavior.callRpc("bot_update", {
      ...editable(bot), memory: "- Fresh memory.\n", settings: { ok: true }, expectedStateHashes: { ...bot.stateHashes, "settings.json": "0".repeat(64) },
    })).rejects.toThrow(/changed/);
    expect(host.store.require(bot.id).memory).toBe("");
    expect(host.store.require(bot.id).settings).toEqual({});
  });

  it("preserves omitted memory/settings on bot_update and identity/set", async () => {
    const host = await setup(); const bot = await host.create();
    const seeded = await host.harness.behavior.callRpc("bot_update", {
      ...editable(bot), memory: "- Keep me.\n", settings: { keep: true },
    }) as BotMetadata;
    const renamed = await host.harness.behavior.callRpc("bot_update", { ...editable(seeded), name: "Renamed" }) as BotMetadata;
    expect(renamed).toMatchObject({ name: "Renamed", memory: "- Keep me.\n", settings: { keep: true } });
    const staleOmitted = await host.harness.behavior.callRpc("bot_update", {
      ...editable(renamed), role: "Archivist", expectedStateHashes: { ...renamed.stateHashes, "MEMORY.md": "0".repeat(64), "settings.json": "0".repeat(64) },
    }) as BotMetadata;
    expect(staleOmitted).toMatchObject({ role: "Archivist", memory: "- Keep me.\n", settings: { keep: true } });
    const created = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };
    const ctx = { threadId: created.threadId, projectId: "project" };
    const identity = asJSON(await host.harness.behavior.callAgentTool("bot_read_state", { target: "identity" }, ctx));
    const result = asJSON(await host.harness.behavior.callAgentTool("bot_update_state", { target: "identity", action: "set", expectedRevision: identity.revision, name: "Native" }, ctx));
    expect(result.state.name).toBe("Native");
    expect(host.store.require(bot.id)).toMatchObject({ name: "Native", settings: { keep: true } });
    expect(await memoryFile(host, bot.id)).toBe("- Keep me.\n");
  });

  it("rejects oversized or invalid memory/settings without changing existing files", async () => {
    const host = await setup(); const bot = await host.create();
    const oversizedMemory = "x".repeat(MEMORY_MAX_CHARS + 1);
    const oversizedSettings = { note: "x".repeat(16384) };
    await expect(host.harness.behavior.callRpc("bot_create", {
      name: "Too big", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [], soul: "", memory: oversizedMemory,
    })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_create", {
      name: "Too big", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [], soul: "", settings: oversizedSettings,
    })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_create", {
      name: "Invalid", role: "", hostId: "host-home", avatar, sectionId: null, linkedProjectIds: [], soul: "", settings: [],
    })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_update", { ...editable(bot), memory: oversizedMemory })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_update", { ...editable(bot), settings: oversizedSettings })).rejects.toThrow();
    await expect(host.harness.behavior.callRpc("bot_update", { ...editable(bot), settings: [] })).rejects.toThrow();
    expect(host.store.require(bot.id)).toMatchObject({ memory: "", settings: {}, updatedAt: bot.updatedAt });
    expect(await readFile(join(host.stateDirectory(bot.id), "MEMORY.md"), "utf8")).toBe("");
  });
});

describe("v2 state import", () => {
  it("imports old home files once, preserving main/history and never re-importing stale state", async () => {
    const host = await setup([project(), project("old-home", "host-project", "/legacy/bot-home")]); const old = legacyRecord();
    host.seedLegacy(old); host.store.bind("old-main", old.id);
    host.put(old.hostId, `${old.homePath}/bot.json`, JSON.stringify({ version: 2, id: old.id }));
    host.put(old.hostId, `${old.homePath}/SOUL.md`, "Latest legacy identity"); host.put(old.hostId, `${old.homePath}/AGENTS.md`, "Latest rules");
    host.put(old.hostId, `${old.homePath}/MEMORY.md`, "- Stable fact.\n"); host.put(old.hostId, `${old.homePath}/settings.json`, '{"preference":true}');
    const list = await host.harness.behavior.callRpc("bots_list", null) as { bots: BotMetadata[]; projects: { id: string }[]; warnings: string[] };
    expect(list.bots[0]).toMatchObject({ id: old.id, stateReady: true, soul: "Latest legacy identity", memory: "- Stable fact.\n", settings: { preference: true }, legacyHomeProjectId: "old-home", mainThreadId: "old-main" });
    expect(list.projects.map((project) => project.id)).toEqual(["project"]);
    expect(list.warnings).toEqual([]);
    expect(host.store.owner("old-main")).toBe(old.id);
    host.put(old.hostId, `${old.homePath}/MEMORY.md`, "Stale source changed later");
    await host.reload(); await host.harness.behavior.callRpc("bots_list", null);
    expect(host.store.require(old.id).memory).toBe("- Stable fact.\n");
    expect(host.harness.inspection.sdk.callsTo("files.write")).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toEqual([]);
    const unknown = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "unassigned-legacy-home" }, project: { id: "old-home" } }));
    expect(unknown.tools).toEqual([]);
  });

  it("uses its own cache if the legacy machine is offline, without later replacing newer state", async () => {
    const host = await setup(); const old = legacyRecord(); host.seedLegacy(old); host.offline.add(old.hostId);
    const bot = await host.harness.behavior.callRpc("bot_prepare", { botId: old.id }) as BotMetadata;
    expect(bot.stateReady).toBe(true); expect(bot.soul).toBe("Cached identity");
    await host.harness.behavior.callRpc("state_update", { botId: old.id, file: "MEMORY.md", content: "New private state", expectedSha256: bot.stateHashes["MEMORY.md"] });
    host.offline.delete(old.hostId); host.put(old.hostId, `${old.homePath}/MEMORY.md`, "Old remote state");
    await host.harness.behavior.callRpc("bot_prepare", { botId: old.id });
    expect(await memoryFile(host, old.id)).toBe("New private state");
  });
});

it("injects fixed guidance, SOUL and MEMORY.md from its file, without archived bot AGENTS", async () => {
  const host = await setup(); const bot = await host.create();
  host.store.save({ ...bot, name: "N".repeat(120), role: "R".repeat(80), soul: "Unique soul " + "s".repeat(8180), agents: "Archived instructions must not run", memory: "Frozen row memory" });
  const memory = "- " + "m".repeat(MEMORY_MAX_CHARS - 3) + "\n";
  const read = await host.harness.behavior.callRpc("state_read", { botId: bot.id, file: "MEMORY.md" }) as { sha256: string };
  await host.harness.behavior.callRpc("state_update", { botId: bot.id, file: "MEMORY.md", content: memory, expectedSha256: read.sha256 });
  host.threads.set("configured", makeThreadResponse({ id: "configured", projectId: "project" }));
  host.store.bind("configured", bot.id);
  const configuration = await host.turn("configured");
  expect(configuration.instructions).toContain("Unique soul");
  expect(configuration.instructions).toContain(memory);
  expect(configuration.instructions).not.toContain("Frozen row memory");
  expect(configuration.instructions!.length).toBeLessThanOrEqual(32_768);
  const guidance = host.harness.inspection.registrations.agentTools.find(tool => tool.name === "bot_read_state")!.instructions!;
  expect(guidance).toContain("memory_update");
  expect(configuration.instructions).not.toContain("Archived instructions must not run");
  expect(configuration.instructions).not.toContain("## Bot operating instructions");
  expect(guidance).toContain("Current workspace/project AGENTS.md still applies");
  const before = host.store.require(bot.id);
  for (const method of ["state_read", "state_update"]) await expect(host.harness.behavior.callRpc(method, { botId: bot.id, file: "AGENTS.md", ...(method === "state_update" ? { content: "changed", expectedSha256: hash("") } : {}) })).rejects.toThrow();
  expect(host.store.require(bot.id)).toEqual(before);
});

it("rejects memory over what loads through editor and raw-state RPCs without partial writes", async () => {
  const host = await setup(); const bot = await host.create();
  const row = host.store.require(bot.id);
  const tooLong = "x".repeat(MEMORY_MAX_CHARS + 1);
  await expect(host.harness.behavior.callRpc("bot_create", { name: "Too long", role: "", avatar, hostId: "host-home", sectionId: null, soul: "", linkedProjectIds: [], memory: tooLong })).rejects.toThrow();
  await expect(host.harness.behavior.callRpc("bot_update", { ...editable(bot), name: "Must not save", memory: tooLong })).rejects.toThrow();
  await expect(host.harness.behavior.callRpc("state_update", { botId: bot.id, file: "MEMORY.md", content: tooLong, expectedSha256: hash("") })).rejects.toThrow();
  expect(host.store.require(bot.id)).toEqual(row);
  expect(await memoryFile(host, bot.id)).toBe("");
  expect(host.store.list()).toHaveLength(1);
});

describe("manual harness switching", () => {
  async function switchable(host: Awaited<ReturnType<typeof backend>>, execution: Record<string, unknown> = { model: "source-model", permissionMode: "accept-edits", reasoningLevel: "medium", serviceTier: "standard" }) {
    const bot = await host.create();
    const source = makeThreadResponse({ id: "source", projectId: PERSONAL_ID, providerId: "pi", status: "idle", environmentId: "env-source", queuedMessageCount: 0, title: "Source thread" });
    host.threads.set(source.id, source);
    host.store.bind(source.id, bot.id);
    host.timelines.set(source.id, [{ id: "m1", kind: "conversation", role: "user", text: "Remember the migration", createdAt: 1, messageSeq: 1 }]);
    host.executionOptions.set(source.id, execution);
    return { bot, source };
  }

  it.each([
    ["model", { providerId: "pi", model: "pi-mini", reasoningLevel: "medium", serviceTier: "standard" }],
    ["reasoning level", { providerId: "pi", model: "source-model", reasoningLevel: "high", serviceTier: "standard" }],
  ])("changes a same-provider %s in place, with no new thread or link", async (_label, execution) => {
    const host = await setup();
    const { source } = await switchable(host);
    const result = await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution });
    expect(result).toEqual({ threadId: source.id, inPlace: true });
    expect(host.updates).toEqual([{ threadId: source.id, model: execution.model, reasoningLevel: execution.reasoningLevel }]);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(host.store.harnessLink(source.id, "next")).toBeNull();
    expect((host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM bot_starts").get() as { count: number }).count).toBe(0);
  });

  it("leaves a same-provider service tier change to BB's composer", async () => {
    const host = await setup();
    const { source } = await switchable(host);
    await expect(host.harness.behavior.callRpc("harness_switch", {
      sourceThreadId: source.id,
      execution: { providerId: "pi", model: "source-model", reasoningLevel: "medium", serviceTier: "priority" },
    })).rejects.toThrow(/service tier from the composer/);
    expect(host.updates).toEqual([]);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it.each([
    ["with service tiers", { model: "source-model", permissionMode: "accept-edits", reasoningLevel: "medium", serviceTier: "standard" }, { serviceTier: "standard" }],
    ["when both sides omit the service tier", { model: "source-model", permissionMode: "accept-edits", reasoningLevel: "medium" }, {}],
  ])("rejects a fully identical execution %s without spawning or leaking a start token", async (_label, current, tier) => {
    const host = await setup();
    const { source } = await switchable(host, current);
    await expect(host.harness.behavior.callRpc("harness_switch", {
      sourceThreadId: source.id,
      execution: { providerId: "pi", model: "source-model", reasoningLevel: "medium", ...tier },
    })).rejects.toThrow(/Choose another model, reasoning level or harness/);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(host.updates).toEqual([]);
    expect(host.store.harnessLink(source.id, "next")).toBeNull();
    expect((host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM bot_starts").get() as { count: number }).count).toBe(0);
  });

  it("starts a new segment for another harness with an agent-only handoff, and shows the old one above the new thread's first turn", async () => {
    const host = await setup();
    const { bot, source } = await switchable(host);
    const execution = { providerId: "codex", model: "codex-model", reasoningLevel: "medium" };
    const result = await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution }) as { threadId: string; inPlace?: boolean };
    expect(result.inPlace).toBeUndefined();
    expect(result.threadId).not.toBe(source.id);
    expect(host.store.owner(result.threadId)).toBe(bot.id);
    expect(host.store.harnessLink(source.id, "next")).toMatchObject({ sourceThreadId: source.id, threadId: result.threadId, fromProviderId: "pi", providerId: "codex", reason: "manual" });
    expect(host.spawnInputs.find((entry) => entry.threadId === result.threadId)).toMatchObject({ providerId: "codex", model: "codex-model" });
    // Nothing of the handoff is visible: no "Continue from" bubble under the divider.
    const blocks = host.spawnInputs.find((entry) => entry.threadId === result.threadId)!.input as { visibility?: string }[];
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((block) => block.visibility !== "agent-only")).toEqual([]);
    host.threads.set(result.threadId, { ...host.threads.get(result.threadId)!, createdAt: host.threads.get(source.id)!.createdAt + 1 });
    host.threads.set(source.id, { ...host.threads.get(source.id)!, archivedAt: Date.now(), visibility: "hidden" });
    // The opening turn may fold into the work summary. The next user message can anchor its history.
    host.timelines.set(result.threadId, [
      { id: "opening", kind: "conversation", role: "assistant", text: "Reading the handoff.", createdAt: 2, messageSeq: 2 },
      { id: "ready", kind: "conversation", role: "assistant", text: "Ready to continue.", createdAt: 3, messageSeq: 3 },
      { id: "next", kind: "conversation", role: "user", text: "Carry on.", createdAt: 4, messageSeq: 4 },
    ]);
    const segments = await host.harness.behavior.callRpc("conversation_segments", { threadId: result.threadId });
    expect(segments).toEqual({
      botId: bot.id, anchorMessageId: "opening", anchorMessageIds: ["opening", "ready", "next"], anchorFinal: true, newestThreadId: result.threadId,
      earlier: [{ threadId: source.id, title: "Source thread", divider: { kind: "switch", label: "Pi → Codex · handoff", reason: "manual", at: expect.any(Number) } }],
    });
    const older = await host.harness.behavior.callRpc("conversation_segments", { threadId: source.id });
    expect(older).toMatchObject({ earlier: [], anchorMessageId: null, newestThreadId: result.threadId });
  });
});
