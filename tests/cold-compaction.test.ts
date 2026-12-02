import { afterEach, describe, expect, it } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { COLD_COMPACT_TOKENS, COMPACT_WAIT_MS, shouldCompact, WARM_MS } from "../lib/cold-compaction";
import { backend, PERSONAL_ID } from "./backend-fixture";

const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose?.())); });

describe("the cold-cache rule", () => {
  const now = 10 * WARM_MS;
  it.each([
    ["warm, however large", now - WARM_MS + 1, 500_000, false],
    ["cold but small", now - WARM_MS - 1, COLD_COMPACT_TOKENS, false],
    ["cold and large", now - WARM_MS - 1, COLD_COMPACT_TOKENS + 1, true],
    ["with no usage reading", now - 2 * WARM_MS, null, false],
    ["with no last turn", null, 500_000, false],
  ] as const)("%s → compact: %s", (_label, lastTurnAt, usedTokens, expected) => {
    expect(shouldCompact({ lastTurnAt, usedTokens, now })).toBe(expected);
  });

  it.each([
    ["before the provider's reported cache expiry, even long after the last turn", now + 1, false],
    ["once the provider's cache has expired, even minutes after the last turn", now - 1, true],
  ] as const)("uses the provider cache expiry when BB reports it: %s", (_label, cacheExpiresAt, expected) => {
    expect(shouldCompact({ lastTurnAt: expected ? now - 60_000 : now - 3 * WARM_MS, cacheExpiresAt, usedTokens: 200_000, now })).toBe(expected);
    expect(shouldCompact({ lastTurnAt: now - 3 * WARM_MS, cacheExpiresAt, usedTokens: COLD_COMPACT_TOKENS, now })).toBe(false);
  });
});

describe("compaction before a bot conversation's next turn", () => {
  async function bound(patch: Partial<ReturnType<typeof makeThreadResponse>> = {}) {
    const host = await backend(); instances.push(host);
    const bot = await host.create();
    const thread = makeThreadResponse({ id: "conversation", projectId: PERSONAL_ID, status: "idle", ...patch });
    host.threads.set(thread.id, thread);
    host.store.bind(thread.id, bot.id);
    const dispatch = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) =>
      host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: host.threads.get(thread.id)!, project: { id: PERSONAL_ID } as never, ...overrides }));
    return { host, bot, thread, dispatch };
  }

  it("resumes a warm conversation, however large, without compacting", async () => {
    const { host, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 400_000, capturedAt: Date.now() - 5 * 60_000 });
    expect(await dispatch()).toEqual({ action: "proceed" });
    expect(host.compactions).toEqual([]);
  });

  it("resumes a cold conversation under the threshold", async () => {
    const { host, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 90_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toEqual({ action: "proceed" });
    expect(host.compactions).toEqual([]);
  });

  it("compacts a cold, large conversation first, holds the turn, then sends it once compaction is done", async () => {
    const { host, thread, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    const first = await dispatch();
    expect(first).toMatchObject({ action: "wait", reason: expect.stringContaining("about 180k tokens") });
    expect(host.compactions).toEqual(["conversation"]);
    // The fake compaction already shrank the context; the turn goes once the thread is idle again.
    host.threads.set(thread.id, { ...host.threads.get(thread.id)!, status: "active" });
    expect(await dispatch()).toMatchObject({ action: "wait" });
    host.threads.set(thread.id, { ...host.threads.get(thread.id)!, status: "idle" });
    expect(await dispatch()).toEqual({ action: "proceed" });
    // It is not compacted again on the next turn, even if the reading has not caught up.
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toEqual({ action: "proceed" });
    expect(host.compactions).toEqual(["conversation"]);
  });

  it("lets BB's own compaction turn through while the user's turn waits on it", async () => {
    const { host, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toMatchObject({ action: "wait" });
    // BB's compactThreadContext dispatches the builtin /compact command as a user turn, before the context shrinks.
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch({ input: { blocks: [{ type: "text", text: "/compact", mentions: [] }], text: "/compact" } as never })).toEqual({ action: "proceed" });
  });

  it("sends the held turn once the compaction turn has finished, even before usage is read again", async () => {
    const { host, thread, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toMatchObject({ action: "wait" });
    // The provider has not reported new usage yet; the reading still says 180k.
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toMatchObject({ action: "wait" });
    host.threads.set(thread.id, { ...host.threads.get(thread.id)!, status: "idle", latestAttentionAt: Date.now() + 1 });
    expect(await dispatch()).toEqual({ action: "proceed" });
  });

  it("never holds a turn longer than the compaction wait", async () => {
    const { host, thread, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch()).toMatchObject({ action: "wait" });
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    host.threads.set(thread.id, { ...host.threads.get(thread.id)!, status: "active" });
    const realNow = Date.now;
    Date.now = () => realNow() + COMPACT_WAIT_MS + 1;
    try { expect(await dispatch()).toEqual({ action: "proceed" }); } finally { Date.now = realNow; }
  });

  it.each([
    ["a system turn (BB's own compaction or retry)", { initiator: "system" as const }],
    ["a message joining a running turn", { attempt: "join-turn" as const }],
  ])("leaves %s alone", async (_label, overrides) => {
    const { host, dispatch } = await bound();
    host.contexts.set("conversation", { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS });
    expect(await dispatch(overrides)).toEqual({ action: "proceed" });
    expect(host.compactions).toEqual([]);
  });

  it("leaves unassigned chats and a bot's subagents alone", async () => {
    const { host, dispatch } = await bound();
    const cold = { usedTokens: 180_000, capturedAt: Date.now() - 2 * WARM_MS };
    for (const thread of [makeThreadResponse({ id: "chat", projectId: PERSONAL_ID }), makeThreadResponse({ id: "sub", projectId: PERSONAL_ID, parentThreadId: "conversation" })]) {
      host.threads.set(thread.id, thread);
      host.contexts.set(thread.id, cold);
      expect(await dispatch({ thread })).toEqual({ action: "proceed" });
    }
    expect(host.compactions).toEqual([]);
  });
});
