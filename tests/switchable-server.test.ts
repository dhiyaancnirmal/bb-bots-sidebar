// Server side of Wave 1: the bots-switchable registration, switch history on both paths, the
// Provider Rail RPCs, and the additive bot fields.
import { afterEach, describe, expect, it } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID, request } from "./backend-fixture";
import { SWITCHABLE_PROVIDER_ID } from "../lib/switchable/harnesses";
import type { BotMetadata } from "../contract";

const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });
async function setup() { const host = await backend(); instances.push(host); return host; }

async function conversation(host: Awaited<ReturnType<typeof setup>>, providerId: string, model: string) {
  const bot = await host.create();
  const source = makeThreadResponse({ id: "source", projectId: PERSONAL_ID, providerId, status: "idle", environmentId: "env-source", queuedMessageCount: 0, title: "Source thread" });
  host.threads.set(source.id, source);
  host.store.bind(source.id, bot.id);
  host.timelines.set(source.id, [{ id: "m1", kind: "conversation", role: "user", text: "Remember the migration", createdAt: 1, messageSeq: 1 }]);
  host.executionOptions.set(source.id, { model, permissionMode: "accept-edits", reasoningLevel: "medium" });
  return { bot, source };
}

// The bridge's own records of the switches it made, as BB stores its extension state.
const record = (clientRequestId: string, from: string, to: string, at: number) => ({
  at, clientRequestId, fromHarness: from.split("::")[0], fromModel: from, fromLabel: from, toHarness: to.split("::")[0], toModel: to, toLabel: to, text: `Switched to ${to}`, noteChars: 120,
});
const bridgeRecords = (host: Awaited<ReturnType<typeof setup>>, threadId: string, switches: unknown[]) =>
  host.extensionStates.set(threadId, { "bots-sidebar/switches": { switches } });

describe("bots-switchable provider", () => {
  it("registers one provider for all four harnesses with ACP-only capabilities and the switches extension", async () => {
    const host = await setup();
    const declaration = host.harness.inspection.registrations.providerRegistrations.find((entry) => entry.id === SWITCHABLE_PROVIDER_ID)!;
    expect(declaration).toMatchObject({
      displayName: "Switchable",
      capabilities: { fork: "none", supportsServiceTier: false, supportsNativeUserQuestion: false, supportsManualCompaction: false },
    });
    expect(Object.keys((declaration.experimental_bridgeOptions as { harnesses: object }).harnesses)).toEqual(["claude", "codex", "antigravity", "devin"]);
    expect(JSON.stringify(declaration)).toContain("switches");
    expect(JSON.stringify(declaration)).not.toMatch(/CLAUDE_CONFIG_DIR|CODEX_HOME/);
  });

  it("launches the same configured command for model discovery, health and sessions, and follows a settings change", async () => {
    const host = await setup();
    const declaration = () => host.harness.inspection.registrations.providerRegistrations.find((entry) => entry.id === SWITCHABLE_PROVIDER_ID)!;
    const sessionless = () => (declaration().experimental_bridgeOptions as { harnesses: Record<string, { acpLaunchSpec: { command: string; args: string[] } }> }).harnesses;
    expect(sessionless().devin!.acpLaunchSpec.command).toBe("devin");
    await host.harness.behavior.setSettings({ switchableDevinCommand: "/opt/devin-custom acp" });
    expect(sessionless().devin!.acpLaunchSpec).toMatchObject({ command: "/opt/devin-custom", args: ["acp"] });
    const derived = declaration().deriveProviderOptions!({ threadId: "t", projectId: "p", model: "devin::x", permissionMode: "full", settings: { switchableDevinCommand: "/opt/devin-custom acp" } }) as { harnesses: unknown };
    expect(derived.harnesses).toEqual(sessionless());
  });

  it("contributes only the spawn guard to bots-switchable: no sign-in, no skill view", async () => {
    const host = await backend(undefined, {
      experimental_callHostRpc(call) {
        if (call.method === "prepareSpawnGuard") return { wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/bb" };
        throw new Error(`unexpected host call ${call.method}`);
      },
    });
    instances.push(host);
    const { source } = await conversation(host, SWITCHABLE_PROVIDER_ID, "claude::claude-sonnet-5-5");
    const env = await host.harness.behavior.resolveProviderEnv(SWITCHABLE_PROVIDER_ID, { threadId: source.id, projectId: PERSONAL_ID, hostId: "host-home" });
    expect(env.map((entry) => [entry.name, entry.value])).toEqual([["BB_CLI", "/host-data/bot-bin/bb"], ["BB_BOT_REAL_CLI", "/opt/bb/bb"]]);
  });
});

describe("switch history", () => {
  it("switches a switchable thread in place, and records it once the bridge has made the switch", async () => {
    const host = await setup();
    const { bot, source } = await conversation(host, SWITCHABLE_PROVIDER_ID, "claude::claude-opus-5-5");
    const result = await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution: { providerId: SWITCHABLE_PROVIDER_ID, model: "codex::gpt-6.2-sol", reasoningLevel: "high" } });
    expect(result).toEqual({ threadId: source.id, inPlace: true });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    // Requested, not yet made: the next turn's bridge does the switch or rolls it back.
    expect(host.store.switchHistory.forThread(source.id)).toEqual([]);
    bridgeRecords(host, source.id, [record("r1", "claude::claude-opus-5-5", "codex::gpt-6.2-sol", Date.now() + 1_000)]);
    const context = await host.harness.behavior.callRpc("provider_rail_context", { threadId: source.id }) as { history: unknown[] };
    expect(context.history).toEqual([expect.objectContaining({
      threadId: source.id, botId: bot.id, fromHarness: "claude", fromModel: "claude::claude-opus-5-5", toHarness: "codex", toModel: "codex::gpt-6.2-sol", reason: "manual", noteChars: 120,
    })]);
  });

  it("records a native cross-provider segment handoff against the new segment", async () => {
    const host = await setup();
    const { source } = await conversation(host, "claude-code", "claude-opus-5-5");
    const { threadId } = await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" } }) as { threadId: string };
    expect(threadId).not.toBe(source.id);
    expect(host.store.harnessLink(source.id, "next")).toMatchObject({ providerId: "codex" });
    expect(host.store.switchHistory.forThread(threadId)).toEqual([expect.objectContaining({ fromHarness: "claude", toHarness: "codex", toModel: "gpt-6.2-sol" })]);
  });

  it("records only the switches the bridge made: a picked harness that failed to start never appears", async () => {
    const host = await setup();
    const { source } = await conversation(host, SWITCHABLE_PROVIDER_ID, "claude::claude-opus-5-5");
    const dispatch = () => host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread: host.threads.get(source.id)!, project: { id: PERSONAL_ID },
      requestedExecution: { providerId: SWITCHABLE_PROVIDER_ID, model: "codex::gpt-6.2-sol", reasoningLevel: "medium", serviceTier: null, permissionMode: null },
    }));
    await dispatch();
    expect(host.store.switchHistory.forThread(source.id)).toEqual([]);
    // Claude → Codex happened; Codex → Antigravity rolled back, so the bridge kept no record of it.
    bridgeRecords(host, source.id, [record("r1", "claude::claude-opus-5-5", "codex::gpt-6.2-sol", 10)]);
    await dispatch();
    await dispatch();
    expect(host.store.switchHistory.forThread(source.id)).toEqual([expect.objectContaining({ fromHarness: "claude", toHarness: "codex", reason: "picker", clientRequestId: "r1" })]);
    bridgeRecords(host, source.id, [record("r1", "claude::claude-opus-5-5", "codex::gpt-6.2-sol", 10), record("r2", "codex::gpt-6.2-sol", "devin::swe-2-1-medium", 20)]);
    await dispatch();
    expect(host.store.switchHistory.forThread(source.id).map((entry) => entry.toHarness)).toEqual(["devin", "codex"]);
  });

  it("never lets a stale Provider Rail request label a later switch as manual", async () => {
    const host = await setup();
    const { source } = await conversation(host, SWITCHABLE_PROVIDER_ID, "claude::claude-opus-5-5");
    const dispatch = (model: string) => host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread: host.threads.get(source.id)!, project: { id: PERSONAL_ID },
      requestedExecution: { providerId: SWITCHABLE_PROVIDER_ID, model, reasoningLevel: "medium", serviceTier: null, permissionMode: null },
    }));
    // The rail asked for Codex, then the composer picked Devin before sending: the rail request is void.
    await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution: { providerId: SWITCHABLE_PROVIDER_ID, model: "codex::gpt-6.2-sol", reasoningLevel: "high" } });
    await dispatch("devin::swe-2-1-medium");
    bridgeRecords(host, source.id, [record("r1", "claude::claude-opus-5-5", "devin::swe-2-1-medium", Date.now() + 1_000)]);
    await dispatch("devin::swe-2-1-medium");
    // Later the user picks Codex in the composer: still the picker, not the old rail request.
    bridgeRecords(host, source.id, [
      record("r1", "claude::claude-opus-5-5", "devin::swe-2-1-medium", Date.now() + 1_000),
      record("r2", "devin::swe-2-1-medium", "codex::gpt-6.2-sol", Date.now() + 2_000),
    ]);
    await dispatch("codex::gpt-6.2-sol");
    expect(host.store.switchHistory.forThread(source.id).map((entry) => `${entry.toHarness}:${entry.reason}`)).toEqual(["codex:picker", "devin:picker"]);
  });

  it("ignores dispatches on native threads", async () => {
    const host = await setup();
    const { source } = await conversation(host, "codex", "gpt-6.2-sol");
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread: host.threads.get(source.id)!, project: { id: PERSONAL_ID },
      requestedExecution: { providerId: "codex", model: "other", reasoningLevel: "medium", serviceTier: null, permissionMode: null },
    }));
    expect(host.harness.inspection.sdk.callsTo("threads.experimental_headState")).toHaveLength(0);
  });
});

describe("Provider Rail RPCs", () => {
  it("describes the thread's path, the bot's pins and default, and recent switches", async () => {
    const host = await setup();
    const { bot, source } = await conversation(host, SWITCHABLE_PROVIDER_ID, "claude::claude-opus-5-5");
    host.store.mutate(bot.id, (current) => ({ ...current, launchPreset: { execution: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", permissionMode: null }, workspace: "checkout", initialPrompt: "" } }));
    await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: source.id, execution: { providerId: SWITCHABLE_PROVIDER_ID, model: "devin::swe-2-1-medium", reasoningLevel: "medium" } });
    bridgeRecords(host, source.id, [record("r1", "claude::claude-opus-5-5", "devin::swe-2-1-medium", 10)]);
    const context = await host.harness.behavior.callRpc("provider_rail_context", { threadId: source.id });
    expect(context).toMatchObject({ botId: bot.id, path: "switchable", favoriteModels: [], botDefault: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" } });
    expect((context as { history: unknown[] }).history).toHaveLength(1);
    host.threads.set("native", makeThreadResponse({ id: "native", projectId: PERSONAL_ID, providerId: "claude-code" }));
    expect(await host.harness.behavior.callRpc("provider_rail_context", { threadId: "native" })).toMatchObject({ botId: null, path: "native", botDefault: null });
  });

  it("pins and unpins favorites on the bot, newest first, at most 12", async () => {
    const host = await setup();
    const bot = await host.create();
    const pin = (key: string, pinned = true) => host.harness.behavior.callRpc("provider_rail_favorite", { botId: bot.id, key, pinned });
    await pin("codex|gpt-6.2-sol");
    expect(await pin("bots-switchable|claude::claude-opus-5-5")).toEqual({ favoriteModels: ["bots-switchable|claude::claude-opus-5-5", "codex|gpt-6.2-sol"] });
    expect(await pin("codex|gpt-6.2-sol", false)).toEqual({ favoriteModels: ["bots-switchable|claude::claude-opus-5-5"] });
    for (let i = 0; i < 11; i++) await pin(`codex|m${i}`);
    await expect(pin("codex|thirteenth")).rejects.toThrow(/at most 12/);
    expect(host.store.require(bot.id).favoriteModels).toHaveLength(12);
  });
});

describe("bot Mode", () => {
  it("defaults to the native provider and saves Switchable when chosen", async () => {
    const host = await setup();
    const native = await host.create("Native");
    expect(native.preferSwitchableProvider).toBeUndefined();
    const created = await host.harness.behavior.callRpc("bot_create", {
      name: "Switcher", role: "", hostId: "host-home", avatar: native.avatar, sectionId: null, linkedProjectIds: [], soul: "", preferSwitchableProvider: true, favoriteModels: ["codex|gpt-6.2-sol"],
    }) as BotMetadata;
    expect(created).toMatchObject({ preferSwitchableProvider: true, favoriteModels: ["codex|gpt-6.2-sol"] });
    // A switchable conversation is an ordinary bot conversation: same binding, same bot prompt.
    const { threadId } = await host.harness.behavior.callRpc("conversation_create", { botId: created.id, request: { ...request(), providerId: SWITCHABLE_PROVIDER_ID, model: "claude::claude-opus-5-5" } }) as { threadId: string };
    expect(host.store.owner(threadId)).toBe(created.id);
    expect(host.spawnInputs.at(-1)).toMatchObject({ providerId: SWITCHABLE_PROVIDER_ID, model: "claude::claude-opus-5-5" });
  });
});

describe("BOT-52 isolation on bots-switchable", () => {
  it("keeps the bot's own conversation the bot across a harness switch, and gives a subagent below it nothing of the bot", async () => {
    const host = await setup();
    const bot = await host.create("Chief");
    const { threadId } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: { ...request(), providerId: SWITCHABLE_PROVIDER_ID, model: "claude::claude-opus-5-5" } }) as { threadId: string };
    host.threads.set(threadId, { ...host.threads.get(threadId)!, providerId: SWITCHABLE_PROVIDER_ID, status: "idle", environmentId: "env-1", queuedMessageCount: 0 });
    host.executionOptions.set(threadId, { model: "claude::claude-opus-5-5", reasoningLevel: "medium" });
    await host.harness.behavior.callRpc("harness_switch", { sourceThreadId: threadId, execution: { providerId: SWITCHABLE_PROVIDER_ID, model: "codex::gpt-6.2-sol", reasoningLevel: "high" } });
    expect(host.store.owner(threadId)).toBe(bot.id);
    expect((await host.turn(threadId)).instructions).toContain("You are Chief.");
    const child = makeThreadResponse({ id: "worker", projectId: "project", providerId: SWITCHABLE_PROVIDER_ID, parentThreadId: threadId, createdAt: Date.now() + 1 });
    host.threads.set(child.id, child);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: child });
    const config = await host.turn(child.id);
    expect(config.instructions ?? "").toBe("");
    expect(config.tools.map((tool: { name: string }) => tool.name)).toEqual(["bot_read_skill"]);
  });
});
