import { afterEach, describe, expect, it } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { handoffSourceFromText, handoffSourceThreadId } from "../lib/handoff-source";
import { backend, PERSONAL_ID, request } from "./backend-fixture";

describe("handoff detection", () => {
  it("recognises BB's native continue prefix and the handoff plugin's attachment only", () => {
    expect(handoffSourceFromText("Continue from @thread:thr_abc123\n\nnext steps")).toBe("thr_abc123");
    expect(handoffSourceFromText("Continue from @thread:thr_5fhe5jfeey (Roundhouse integrator). `bb handoff` co...")).toBe("thr_5fhe5jfeey");
    expect(handoffSourceFromText("Please look at @thread:thr_abc123")).toBeNull();
    const file = { type: "localFile", path: "handoff-thr_5ytzpvkkbt-1788792949255-1788792949258-bhccc2.md", name: "handoff-thr_5ytzpvkkbt-1788792949255.md" };
    expect(handoffSourceThreadId([{ type: "text", text: "You are continuing YOUR OWN in-progress session" }, file], "handoff")).toBe("thr_5ytzpvkkbt");
    expect(handoffSourceThreadId([{ type: "text", text: "Read this" }, file], null)).toBeNull();
  });
});

const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });

describe("handoffs of bot conversations", () => {
  async function setup() {
    const host = await backend(); instances.push(host);
    const bot = await host.create();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) ids.push(((await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request(PERSONAL_ID) })) as { threadId: string }).threadId);
    // New conversations are unordered (newest first) until the user reorders them.
    host.store.mutate(bot.id, (current) => ({ ...current, threadOrder: [ids[1]!, ids[0]!] }));
    const order = () => (host.store.require(bot.id).threadOrder ?? []);
    const dispatch = (thread: ReturnType<typeof makeThreadResponse>, blocks: { type: string; text?: string; path?: string; name?: string; mentions?: [] }[]) =>
      host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, input: { blocks: blocks as never, text: "" } }));
    return { host, bot, ids, order, dispatch };
  }

  it("joins the continued bot in the continued conversation's place, so a handoff of the main becomes main", async () => {
    const { host, bot, order, dispatch } = await setup();
    const main = order()[0]!;
    const handoff = makeThreadResponse({ id: "handoff", projectId: PERSONAL_ID, status: "pending", titleFallback: `Continue from @thread:${main}` });
    host.threads.set(handoff.id, handoff);
    await dispatch(handoff, [{ type: "text", text: `Continue from @thread:${main}\n\nkeep going`, mentions: [] }]);
    expect(host.store.owner("handoff")).toBe(bot.id);
    expect(host.store.harnessLinkBySource(main)?.threadId).toBe("handoff");
    expect(order().slice(0, 2)).toEqual(["handoff", main]);
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: handoff.id }, project: { id: PERSONAL_ID } }));
    expect(config.instructions).toContain("You are Atlas.");
  });

  it("adopts at creation from the fallback title and handles the handoff plugin's attachment", async () => {
    const { host, bot, ids, order, dispatch } = await setup();
    const created = makeThreadResponse({ id: "native", projectId: PERSONAL_ID, titleFallback: `Continue from @thread:${ids[0]}` });
    host.threads.set(created.id, created);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: created });
    expect(host.store.owner("native")).toBe(bot.id);
    const plugin = makeThreadResponse({ id: "plugin", projectId: PERSONAL_ID, status: "pending", originPluginId: "handoff" });
    host.threads.set(plugin.id, plugin);
    await dispatch(plugin, [{ type: "text", text: "You are continuing YOUR OWN session" }, { type: "localFile", path: `handoff-${ids[1]}-1788792949255-1788792949258-x.md`, name: `handoff-${ids[1]}-1788792949255.md` }]);
    expect(host.store.owner("plugin")).toBe(bot.id);
    expect(order().indexOf("plugin")).toBe(order().indexOf(ids[1]!) - 1);
  });

  it("ignores later mentions, running threads, and handoffs of unassigned chats", async () => {
    const { host, ids, dispatch } = await setup();
    const running = makeThreadResponse({ id: "running", projectId: PERSONAL_ID, status: "idle" });
    host.threads.set(running.id, running);
    await dispatch(running, [{ type: "text", text: `Continue from @thread:${ids[0]}` }]);
    expect(host.store.owner("running")).toBeNull();
    host.threads.set("chat", makeThreadResponse({ id: "chat", projectId: PERSONAL_ID }));
    const fromChat = makeThreadResponse({ id: "from-chat", projectId: PERSONAL_ID, status: "pending" });
    host.threads.set(fromChat.id, fromChat);
    await dispatch(fromChat, [{ type: "text", text: "Continue from @thread:chat" }]);
    expect(host.store.owner("from-chat")).toBeNull();
  });

  it("keeps handoffs of side threads out of the conversation and tolerates a second handoff of a switched segment", async () => {
    const host = await backend(); instances.push(host);
    const bot = await host.create("Atlas");
    const since = Date.now();
    host.store.setState("segments_since", since);
    for (const [id, createdAt] of [["first", since + 10], ["side", since + 20]] as const) {
      host.threads.set(id, makeThreadResponse({ id, projectId: PERSONAL_ID, createdAt, providerId: "claude-code" }));
      host.store.bind(id, bot.id);
    }
    const dispatchNative = async (id: string, source: string, createdAt: number) => {
      const thread = makeThreadResponse({ id, projectId: PERSONAL_ID, status: "pending", createdAt, providerId: "codex", titleFallback: `Continue from @thread:${source}` });
      host.threads.set(id, thread);
      await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread, input: { blocks: [{ type: "text", text: `Continue from @thread:${source}`, mentions: [] }] as never, text: "" } }));
    };
    await dispatchNative("handoff-1", "first", since + 30);
    await dispatchNative("handoff-2", "first", since + 40);
    await dispatchNative("side-handoff", "side", since + 50);

    expect(host.store.harnessLinkBySource("first")?.threadId).toBe("handoff-1");
    expect(host.store.harnessLink("handoff-2", "previous")).toBeNull();
    expect(host.store.harnessLink("side-handoff", "previous")).toBeNull();
    expect(host.store.owner("handoff-2")).toBe(bot.id);
    expect(host.store.owner("side-handoff")).toBe(bot.id);
    const listing = JSON.parse((await host.harness.behavior.runCli(["segments", "--json"])).stdout!) as { bots: { segments: { threadId: string }[] }[] };
    expect(listing.bots[0]!.segments.map((segment) => segment.threadId)).toEqual(["first", "handoff-1"]);
  });

  it("backfills an already-bound native handoff once, even when its source segment is archived", async () => {
    const host = await backend(); instances.push(host);
    const bot = await host.create("Atlas");
    const since = Date.now();
    host.store.setState("segments_since", since);
    host.threads.set("first", makeThreadResponse({ id: "first", projectId: PERSONAL_ID, createdAt: since + 10, archivedAt: since + 25, providerId: "claude-code" }));
    host.threads.set("handoff", makeThreadResponse({ id: "handoff", projectId: PERSONAL_ID, createdAt: since + 20, providerId: "codex", titleFallback: "Continue from @thread:first\n\nkeep going" }));
    host.store.bind("first", bot.id);
    host.store.bind("handoff", bot.id);

    const result = await host.harness.behavior.callRpc("conversation_segments", { threadId: "handoff" }) as { newestThreadId: string; earlier: { threadId: string; divider: { label: string } }[] };
    expect(result.newestThreadId).toBe("handoff");
    expect(result.earlier).toHaveLength(1);
    expect(result.earlier[0]).toMatchObject({ threadId: "first", divider: { label: "Claude Code → Codex · handoff" } });
    expect(host.store.harnessLinkBySource("first")?.threadId).toBe("handoff");
    const before = host.store.harnessLinks().length;
    await host.harness.behavior.callRpc("conversation_segments", { threadId: "handoff" });
    expect(host.store.harnessLinks()).toHaveLength(before);
  });


  it("writes non-empty harness ids and keeps bots_list valid when the source lookup fails", async () => {
    const host = await backend(); instances.push(host);
    const bot = await host.create("Atlas");
    const since = Date.now();
    host.store.setState("segments_since", since);
    host.threads.set("first", makeThreadResponse({ id: "first", projectId: PERSONAL_ID, createdAt: since + 10, providerId: "claude-code" }));
    host.store.bind("first", bot.id);
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "first") throw new Error("source unavailable");
      const found = host.threads.get(threadId);
      if (!found) throw new Error("Thread missing");
      return found;
    });
    const handoff = makeThreadResponse({ id: "handoff-missing-source", projectId: PERSONAL_ID, status: "pending", createdAt: since + 20, providerId: "codex", titleFallback: "Continue from @thread:first" });
    host.threads.set(handoff.id, handoff);
    await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: handoff, input: { blocks: [{ type: "text", text: "Continue from @thread:first", mentions: [] }] as never, text: "" } }));

    expect(host.store.harnessLinkBySource("first")).toMatchObject({ threadId: handoff.id, fromProviderId: "unknown", providerId: "codex" });
    const listed = await host.harness.behavior.callRpc("bots_list", null) as { harnessLinks?: { fromProviderId: string; providerId: string }[] };
    expect(listed.harnessLinks?.at(-1)).toMatchObject({ fromProviderId: "unknown", providerId: "codex" });
  });

});
