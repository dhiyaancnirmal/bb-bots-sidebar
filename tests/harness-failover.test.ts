import { afterEach, describe, expect, it } from "vitest";
import { makeQueueEntry, makeThreadResponse, makeTurnFailedEvent } from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID } from "./backend-fixture";
import { canFailOver, failoverReason, failoverReasonFromMessage } from "../lib/harness-failover";
import { lanePlan } from "../lib/message-lanes";

const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });

const failed = (patch: Parameters<typeof makeTurnFailedEvent>[0] = {}) => makeTurnFailedEvent({
  threadId: "source", requestId: "req-1",
  errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: null },
  rateLimits: null, ...patch,
});

describe("failover classification", () => {
  it("classifies rate limits, removed models, and provider errors", () => {
    expect(failoverReason(failed())).toBe("usage-limit");
    expect(failoverReason(failed({ errorInfo: { category: "unknown", httpStatusCode: 429, providerCode: null } }))).toBe("usage-limit");
    expect(failoverReason(failed({ errorInfo: { category: "bad-request", httpStatusCode: 400, providerCode: "model_not_found" } }))).toBe("model-removed");
    expect(failoverReason(failed({ errorInfo: { category: "overloaded", httpStatusCode: null, providerCode: null } }))).toBe("provider-error");
    expect(failoverReason(failed({ errorInfo: { category: "unknown", httpStatusCode: 503, providerCode: null } }))).toBe("provider-error");
    expect(failoverReason(failed({ rateLimits: { kind: "spend-control" } as never }))).toBeNull();
    expect(failoverReason(failed({ errorInfo: null }))).toBeNull();
    expect(failoverReason(failed({ errorInfo: { category: "unauthorized", httpStatusCode: 401, providerCode: null } }))).toBeNull();
  });

  it("classifies unstructured provider/ACP error messages without errorInfo", () => {
    expect(failoverReasonFromMessage("HTTP 429 Too Many Requests: rate limit exceeded")).toBe("usage-limit");
    expect(failoverReasonFromMessage("You have hit your usage limit for this window")).toBe("usage-limit");
    expect(failoverReasonFromMessage("model_not_found: gpt-x")).toBe("model-removed");
    expect(failoverReasonFromMessage("503 Service Unavailable: upstream overloaded")).toBe("provider-error");
    expect(failoverReasonFromMessage("HTTP 401 Unauthorized: invalid API key")).toBeNull();
    expect(failoverReasonFromMessage("Spend limit reached for workspace")).toBeNull();
    expect(failoverReasonFromMessage("Syntax error in prompt")).toBeNull();
  });
});

describe("provider-retry coordination", () => {
  it("fails over immediately outside codex/claude or when provider-retry is absent", async () => {
    const host = await backend(); instances.push(host);
    expect(await canFailOver(host.bb, failed(), "pi", new AbortController().signal)).toBe(true);
    expect(await canFailOver(host.bb, failed(), "codex", new AbortController().signal)).toBe(true);
  });

  it("fails over only after provider-retry declines and survives RPC failures safely", async () => {
    const host = await backend(); instances.push(host);
    host.installedPlugins.push({ id: "provider-retry", enabled: true, status: "running" });
    host.pluginRpcHandlers.set("provider-retry/decision.get", () => ({ requestId: "req-1", decision: { kind: "decline" } }));
    expect(await canFailOver(host.bb, failed(), "codex", new AbortController().signal)).toBe(true);
    host.pluginRpcHandlers.set("provider-retry/decision.get", () => ({ requestId: "req-1", decision: { kind: "retry" } }));
    expect(await canFailOver(host.bb, failed(), "codex", new AbortController().signal)).toBe(false);
    host.pluginRpcHandlers.set("provider-retry/decision.get", () => { throw new Error("plugin restarted"); });
    expect(await canFailOver(host.bb, failed(), "codex", new AbortController().signal)).toBe(false);
    const aborted = new AbortController(); aborted.abort();
    expect(await canFailOver(host.bb, failed(), "codex", aborted.signal)).toBe(false);
  });
});

async function failoverSetup(providerId = "pi") {
  const host = await backend(); instances.push(host);
  const bot = await host.create();
  const fallback = { providerId: "claude-code", model: "Claude Sonnet", reasoningLevel: "high", serviceTier: "priority", permissionMode: "full" as const };
  host.store.mutate(bot.id, (current) => ({ ...current, fallback }));
  const source = makeThreadResponse({ id: "source", projectId: PERSONAL_ID, providerId, status: "error", environmentId: "env-source", queuedMessageCount: 0, title: "Secret thread" });
  host.threads.set(source.id, source);
  host.store.bind(source.id, bot.id);
  host.turnEvents.set(source.id, [{ seq: 10, type: "client/turn/requested", data: { requestId: "req-1", retryOfRequestId: null, initiator: "user", senderThreadId: null, input: [
    { type: "text", text: "Run the migration", mentions: [] },
    { type: "localFile", path: "notes/migration.md", name: "migration.md" },
  ] } }]);
  host.timelines.set(source.id, [{ id: "m1", kind: "conversation", role: "user", text: "Remember the migration", createdAt: 1, messageSeq: 1 }]);
  host.executionOptions.set(source.id, { model: "Source Model", permissionMode: "accept-edits", reasoningLevel: "medium", serviceTier: "standard" });
  return { host, bot, source, fallback };
}

describe("automatic harness failover", () => {
  it("spawns one linked fallback thread with the replayed prompt, attachment, execution choices, and marker metadata", async () => {
    const { host, source, fallback } = await failoverSetup();
    const emitted = await host.harness.behavior.emitThreadEvent("turn.failed", failed());
    expect(emitted.errors).toEqual([]);
    const link = host.store.harnessLink(source.id, "next");
    expect(link).toMatchObject({ sourceThreadId: source.id, fromProviderId: "pi", providerId: fallback.providerId, fromModel: "Source Model", model: fallback.model, reason: "usage-limit" });
    expect(link!.switchedAt).toBeGreaterThan(0);
    const spawned = host.threads.get(link!.threadId)!;
    expect(spawned.providerId).toBe(fallback.providerId);
    const spawn = host.spawnInputs.find((entry) => entry.threadId === spawned.id)!;
    expect(spawn).toMatchObject({ providerId: fallback.providerId, model: fallback.model, reasoningLevel: "high", serviceTier: "priority", permissionMode: "full" });
    expect(spawn.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text", text: "Run the migration" }),
      expect.objectContaining({ type: "localFile", path: "notes/migration.md" }),
    ]));
    const packet = spawn.input.find((block) => (block as { visibility?: string }).visibility === "agent-only" && String((block as { text?: string }).text).includes("previous transcript")) as { text: string };
    expect(packet.text).toContain("[@thread:source#msg=1]");
    expect(packet.text).toContain("Remember the migration");
  });

  it("keeps the resent prompt in his lane, ahead of agent and plugin messages", async () => {
    const { host, source } = await failoverSetup();
    await host.harness.behavior.emitThreadEvent("turn.failed", failed());
    const spawned = host.store.harnessLink(source.id, "next")!.threadId;
    const resend = makeQueueEntry({ id: "resend", threadId: spawned, origin: "plugin", originPluginId: "bots-sidebar", content: host.spawnInputs.find((entry) => entry.threadId === spawned)!.input as never });
    const agent = makeQueueEntry({ id: "agent", threadId: spawned, initiator: "agent", senderThreadId: "thr_worker" });
    const board = makeQueueEntry({ id: "board", threadId: spawned, origin: "plugin", originPluginId: "bots-sidebar", content: [{ type: "text", text: "[worker board] Holding", mentions: [], visibility: "agent-only" }] });
    expect(lanePlan([agent, board, resend], "bots-sidebar", Date.now())).toEqual([{ kind: "move", queuedMessageId: "resend", previousQueuedMessageId: null, nextQueuedMessageId: "agent" }]);
    // The same input sent by another plugin is that plugin's message, not his: nothing moves.
    expect(lanePlan([agent, { ...resend, originPluginId: "another-plugin" }], "bots-sidebar", Date.now())).toEqual([]);
  });
  it("creates only one failover thread for duplicate events", async () => {
    const { host, source } = await failoverSetup();
    const first = await host.harness.behavior.emitThreadEvent("turn.failed", failed());
    const second = await host.harness.behavior.emitThreadEvent("turn.failed", failed());
    expect(first.errors).toEqual([]); expect(second.errors).toEqual([]);
    expect(host.spawnInputs).toHaveLength(1);
    expect(host.store.harnessLinks().filter((link) => link.sourceThreadId === source.id)).toHaveLength(1);
  });

  it("skips spend-control, queued work, same-provider fallbacks, stale requests, and missing fallbacks", async () => {
    for (const kind of ["spend-control", "queued", "same-provider", "stale", "no-fallback"] as const) {
      const { host, source } = await failoverSetup(kind === "same-provider" ? "claude-code" : "pi");
      if (kind === "queued") host.threads.set(source.id, { ...source, queuedMessageCount: 1 });
      if (kind === "no-fallback") host.store.mutate(host.store.owner(source.id)!, (current) => ({ ...current, fallback: null }));
      const emitted = await host.harness.behavior.emitThreadEvent("turn.failed", failed({
        requestId: kind === "stale" ? "old-request" : "req-1",
        ...(kind === "spend-control" ? { rateLimits: { kind: "spend-control" } as never } : {}),
      }));
      expect(emitted.errors).toEqual([]);
      expect(host.spawnInputs, kind).toEqual([]);
      expect(host.store.harnessLink(source.id, "next")).toBeNull();
      await host.harness.lifecycle.dispose();
      instances.splice(instances.indexOf(host), 1);
    }
  });

  it("falls back to provider/error messages for ACP threads that omit errorInfo", async () => {
    const { host, source, fallback } = await failoverSetup("acp-devin");
    const existing = host.turnEvents.get(source.id) ?? [];
    host.turnEvents.set(source.id, [
      ...existing,
      { seq: 11, type: "provider/error", data: { message: "HTTP 429 rate limit exceeded" } } as never,
    ]);
    const emitted = await host.harness.behavior.emitThreadEvent("turn.failed", failed({ errorInfo: null }));
    expect(emitted.errors).toEqual([]);
    const link = host.store.harnessLink(source.id, "next");
    expect(link).toMatchObject({ sourceThreadId: source.id, fromProviderId: "acp-devin", providerId: fallback.providerId, reason: "usage-limit" });
    expect(host.spawnInputs).toHaveLength(1);
  });

  it("does not fail over ACP threads on auth errors when errorInfo is null", async () => {
    const { host, source } = await failoverSetup("acp-devin");
    const existing = host.turnEvents.get(source.id) ?? [];
    host.turnEvents.set(source.id, [
      ...existing,
      { seq: 11, type: "provider/error", data: { message: "HTTP 401 Unauthorized" } } as never,
    ]);
    const emitted = await host.harness.behavior.emitThreadEvent("turn.failed", failed({ errorInfo: null }));
    expect(emitted.errors).toEqual([]);
    expect(host.spawnInputs).toEqual([]);
    expect(host.store.harnessLink(source.id, "next")).toBeNull();
  });
});
