import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata, HarnessLink } from "../contract";
import { buildBotView } from "../lib/bot-view";
import { mainConversationId, toCompletionThread } from "../lib/completion-server";
import { backend } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

// A bot from before one-conversation-per-bot: twelve top-level conversations in two projects,
// one archived, one with a forked child, plus a subagent of another bot's conversation.
async function migrated() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  const other = await host.create("Beryl");
  const roots = Array.from({ length: 12 }, (_, index) => makeThreadResponse({
    id: `root-${String(index).padStart(2, "0")}`, projectId: index % 2 ? "project" : "personal-project", providerId: index < 6 ? "claude-code" : "codex",
    title: `Old conversation ${index}`, createdAt: 1_000 + index * 10, archivedAt: index === 3 ? 5_000 : null,
  }));
  const child = makeThreadResponse({ id: "child", projectId: "project", parentThreadId: "root-05", sourceThreadId: "root-05", createdAt: 1_051 });
  const elsewhere = makeThreadResponse({ id: "elsewhere", projectId: "project", createdAt: 2_000 });
  const adopted = makeThreadResponse({ id: "adopted", projectId: "project", parentThreadId: "elsewhere", createdAt: 2_001 });
  for (const thread of [...roots, child, elsewhere, adopted]) host.threads.set(thread.id, thread);
  for (const thread of [...roots, child]) host.store.bind(thread.id, bot.id);
  host.store.bind(elsewhere.id, other.id);
  host.store.bind(adopted.id, bot.id);
  return { host, bot, other, roots };
}

describe("migrating a bot with several conversations", () => {
  it("lists the newest root as the conversation and every older one as an earlier segment, in time order", async () => {
    const { host, bot, other } = await migrated();
    const result = await host.harness.behavior.runCli(["segments", "--json"]);
    expect(result.exitCode).toBe(0);
    const value = JSON.parse(result.stdout!) as { bots: { id: string; conversationThreadId: string | null; segments: { threadId: string; archived: boolean; dividerAfter: string | null }[] }[]; writes: number };
    const atlas = value.bots.find((entry) => entry.id === bot.id)!;
    // The bot's thread under another bot's conversation counts as a segment of its own; the fork does not.
    expect(atlas.segments.map((segment) => segment.threadId)).toEqual([...Array.from({ length: 12 }, (_, index) => `root-${String(index).padStart(2, "0")}`), "adopted"]);
    expect(atlas.conversationThreadId).toBe("adopted");
    expect(atlas.segments.find((segment) => segment.threadId === "root-03")?.archived).toBe(true);
    expect(atlas.segments[4]!.dividerAfter).toBe("Claude Code · new session");
    expect(atlas.segments[5]!.dividerAfter).toBe("Claude Code → Codex · new session");
    expect(atlas.segments.at(-1)!.dividerAfter).toBeNull();
    expect(value.bots.find((entry) => entry.id === other.id)).toMatchObject({ conversationThreadId: "elsewhere" });
    expect(value.writes).toBe(0);
  });

  it("writes nothing: no binding, link, completion or thread changes", async () => {
    const { host } = await migrated();
    const db = host.bb.storage.database();
    // Every table of the plugin database, row for row.
    const snapshot = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all())]);
    const before = snapshot();
    const threadsBefore = JSON.stringify([...host.threads.values()]);
    const text = await host.harness.behavior.runCli(["segments"]);
    expect(text.stdout).toContain("Read-only: nothing was moved, archived, rebound or written.");
    expect(text.stdout).toMatch(/Atlas \(.+\): 13 segments, conversation adopted/);
    expect(snapshot()).toEqual(before);
    expect(JSON.stringify([...host.threads.values()])).toBe(threadsBefore);
    expect(host.updates).toEqual([]);
    for (const method of ["threads.update", "threads.archive", "threads.spawn", "threads.send"]) expect(host.harness.inspection.sdk.callsTo(method as never)).toHaveLength(0);
  });

  it("opens and messages the newest segment", async () => {
    const { host, bot } = await migrated();
    const listed = JSON.parse((await host.harness.behavior.runCli(["list", "--json"])).stdout!) as { bots: { id: string; mainThreadId: string | null }[] };
    expect(listed.bots.find((entry) => entry.id === bot.id)?.mainThreadId).toBe("adopted");
    const segments = await host.harness.behavior.callRpc("conversation_segments", { threadId: "adopted" }) as { earlier: { threadId: string }[]; newestThreadId: string };
    expect(segments.newestThreadId).toBe("adopted");
    expect(segments.earlier).toHaveLength(12);
  });
});

type BotsList = { bots: BotMetadata[]; threadBindings: { threadId: string; botId: string }[]; detachedThreadIds?: string[]; harnessLinks?: HarnessLink[]; segmentsSince?: number; lateBoundThreadIds?: string[] };
const asSidebar = (host: Awaited<ReturnType<typeof backend>>) => [...host.threads.values()].map((thread) => ({ ...thread, displayTitle: thread.title, isUnread: false, isPinned: false, isHidden: false, isArchived: false, hasPendingInteraction: false, indicator: "none", queuedWork: "none", activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 } })) as never;
// The sidebar builds its view from bots_list exactly like this.
const sidebarRow = (listed: BotsList, threads: never) => buildBotView({
  bots: listed.bots, threads, bindings: listed.threadBindings, detached: new Set(listed.detachedThreadIds ?? []),
  harnessLinks: listed.harnessLinks, segmentsSince: listed.segmentsSince, lateJoins: listed.lateBoundThreadIds,
}).rows[0]!;

describe("after the cutover, only harness switches add segments", () => {
  it("keeps owner-routed and handed-off threads as the bot's own threads, outside the conversation, everywhere", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    const since = Date.now();
    host.store.setState("segments_since", since);
    const at = (id: string, offset: number) => host.threads.set(id, makeThreadResponse({ id, projectId: "project", createdAt: since + offset, updatedAt: since + offset, latestAttentionAt: since + offset }));
    at("first", 10); at("switched", 20); at("owned", 30); at("handoff", 40);
    for (const id of ["first", "owned", "handoff"]) host.store.bind(id, bot.id);
    host.store.recordHarnessSwitch(bot.id, { threadId: "switched", sourceThreadId: "first", fromProviderId: "claude-code", providerId: "codex", fromModel: "a", model: "b", switchedAt: since + 20, reason: "manual" }, "first");

    const listed = await host.harness.behavior.callRpc("bots_list", null) as BotsList;
    expect(listed.segmentsSince).toBe(since);
    const row = sidebarRow(listed, asSidebar(host));
    const cli = JSON.parse((await host.harness.behavior.runCli(["list", "--json"])).stdout!) as { bots: { id: string; mainThreadId: string }[] };
    const listing = JSON.parse((await host.harness.behavior.runCli(["segments", "--json"])).stdout!) as { bots: { id: string; conversationThreadId: string; segments: { threadId: string }[] }[] };
    expect(row.primary?.id).toBe("switched");
    expect(cli.bots.find((entry) => entry.id === bot.id)?.mainThreadId).toBe("switched");
    expect(listing.bots[0]!.segments.map((segment) => segment.threadId)).toEqual(["first", "switched"]);
    // The newer owner-routed and handed-off threads stay listed under the bot, with no history and no "Continued" marker.
    expect(row.roots.map((thread) => thread.id).sort()).toEqual(["handoff", "owned", "switched"]);
    for (const threadId of ["owned", "handoff"]) {
      expect(await host.harness.behavior.callRpc("conversation_segments", { threadId })).toMatchObject({ botId: bot.id, earlier: [], newestThreadId: null });
    }
    expect(await host.harness.behavior.callRpc("conversation_segments", { threadId: "switched" })).toMatchObject({ earlier: [{ threadId: "first" }], newestThreadId: "switched" });
  });

  it("keeps an old chat moved to the bot with the picker out of the timeline, however old it is", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    for (const [id, createdAt] of [["history", 10], ["chat", 20]] as const) host.threads.set(id, makeThreadResponse({ id, projectId: "project", createdAt, updatedAt: createdAt }));
    host.store.bind("history", bot.id);
    host.store.setState("segments_since", Date.now());
    await host.harness.behavior.callRpc("conversation_set_bot", { threadId: "chat", botId: bot.id });
    expect(host.store.owner("chat")).toBe(bot.id);
    const listing = JSON.parse((await host.harness.behavior.runCli(["segments", "--json"])).stdout!) as { bots: { conversationThreadId: string; segments: { threadId: string }[] }[] };
    expect(listing.bots[0]!.segments.map((segment) => segment.threadId)).toEqual(["history"]);
    const row = sidebarRow(await host.harness.behavior.callRpc("bots_list", null) as BotsList, asSidebar(host));
    expect(row.primary?.id).toBe("history");
    expect(row.roots.map((thread) => thread.id).sort()).toEqual(["chat", "history"]);
    expect(await host.harness.behavior.callRpc("conversation_segments", { threadId: "chat" })).toMatchObject({ earlier: [], newestThreadId: null });
  });

  it("keeps a switched-to segment the conversation when the segment before it is archived", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    // Live history from before the cutover, then the conversation moved on through a switch.
    host.threads.set("history", makeThreadResponse({ id: "history", projectId: "project", createdAt: 5 }));
    host.store.bind("history", bot.id);
    const since = Date.now();
    host.store.setState("segments_since", since);
    host.threads.set("first", makeThreadResponse({ id: "first", projectId: "project", createdAt: since + 10, archivedAt: since + 30 }));
    host.threads.set("switched", makeThreadResponse({ id: "switched", projectId: "project", createdAt: since + 20 }));
    host.threads.set("side", makeThreadResponse({ id: "side", projectId: "project", createdAt: since + 25 }));
    host.store.bind("first", bot.id);
    host.store.recordHarnessSwitch(bot.id, { threadId: "switched", sourceThreadId: "first", fromProviderId: "claude-code", providerId: "codex", fromModel: "a", model: "b", switchedAt: since + 20, reason: "manual" }, "first");
    host.store.bind("side", bot.id);
    // The sidebar, bb bots and the completion sweep see live threads only; the archived source is not among them.
    const live = asSidebar(host) as unknown as { isArchived: boolean; archivedAt: number | null }[];
    const row = sidebarRow(await host.harness.behavior.callRpc("bots_list", null) as BotsList, live.filter((thread) => !thread.archivedAt) as never);
    expect(row.primary?.id).toBe("switched");
    const cli = JSON.parse((await host.harness.behavior.runCli(["list", "--json"])).stdout!) as { bots: { mainThreadId: string }[] };
    expect(cli.bots[0]!.mainThreadId).toBe("switched");
    const rows = [...host.threads.values()].filter((thread) => !thread.archivedAt).map((thread) => toCompletionThread(thread as never));
    expect(mainConversationId(rows, host.store.segmentRule())).toBe("switched");
  });
});

describe("the newest segment is the same thread everywhere", () => {
  it("for the sidebar row, the thread view's history and bb bots", async () => {
    const host = await backend(); hosts.push(host);
    const bot = await host.create("Atlas");
    const at = (id: string, createdAt: number, patch: Partial<ReturnType<typeof makeThreadResponse>> = {}) =>
      host.threads.set(id, makeThreadResponse({ id, projectId: "project", createdAt, updatedAt: createdAt, latestAttentionAt: createdAt, ...patch }));
    at("first", 10);
    at("second", 20);
    at("fork", 25, { parentThreadId: "second", sourceThreadId: "second" });
    at("handoff", 30);
    at("dropped", 40);
    for (const id of ["first", "second", "fork", "handoff", "dropped"]) host.store.bind(id, bot.id);
    // "No bot" on the newest-created thread: it leaves the conversation.
    await host.harness.behavior.callRpc("conversation_set_bot", { threadId: "dropped", botId: null });

    const listed = await host.harness.behavior.callRpc("bots_list", null) as BotsList;
    const sidebarThreads = asSidebar(host);
    const row = sidebarRow(listed, sidebarThreads);
    const segments = await host.harness.behavior.callRpc("conversation_segments", { threadId: "first" }) as { newestThreadId: string };
    const cli = JSON.parse((await host.harness.behavior.runCli(["list", "--json"])).stdout!) as { bots: { id: string; mainThreadId: string }[] };
    const listing = JSON.parse((await host.harness.behavior.runCli(["segments", "--json"])).stdout!) as { bots: { id: string; conversationThreadId: string }[] };

    expect(row.primary?.id).toBe("handoff");
    expect(segments.newestThreadId).toBe("handoff");
    expect(cli.bots.find((entry) => entry.id === bot.id)?.mainThreadId).toBe("handoff");
    expect(listing.bots.find((entry) => entry.id === bot.id)?.conversationThreadId).toBe("handoff");
    const history = await host.harness.behavior.callRpc("conversation_segments", { threadId: "handoff" }) as { earlier: { threadId: string }[] };
    expect(history.earlier.map((entry) => entry.threadId)).toEqual(["first", "second"]);
  });
});
