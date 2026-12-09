// BOT-117: a bot's conversation is the newest segment of its chain, and every reader agrees on it:
// `bb bots list`, `bb bots segments`, the sidebar row and `bb bots message`. `bb bots thread new` (main) and
// `bb bots thread attach` move it by linking the thread into that chain; bots from before this heal on start.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata, HarnessLink } from "../contract";
import { buildBotView } from "../lib/bot-view";
import { backend } from "./backend-fixture";

type Host = Awaited<ReturnType<typeof backend>>;
const hosts: Host[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

const SINCE = 1_000_000;
type BotsList = { bots: BotMetadata[]; threadBindings: { threadId: string; botId: string }[]; detachedThreadIds?: string[]; harnessLinks?: HarnessLink[]; segmentsSince?: number; lateBoundThreadIds?: string[] };

async function setup() {
  const host = await backend(); hosts.push(host);
  // Live bots run after the one-conversation-per-bot cutover.
  host.store.setState("segments_since", SINCE);
  const thread = (id: string, createdAt: number, extra: Parameters<typeof makeThreadResponse>[0] = {}) => {
    host.threads.set(id, makeThreadResponse({ id, projectId: "project", environmentId: "env", providerId: "acp-antigravity", createdAt, updatedAt: createdAt, latestAttentionAt: createdAt, ...extra }));
  };
  const link = (botId: string, sourceThreadId: string, threadId: string, at: number) => host.store.recordHarnessSwitch(botId, { threadId, sourceThreadId, fromProviderId: "acp-antigravity", providerId: "acp-antigravity", fromModel: "", model: "", switchedAt: at, reason: "manual" }, sourceThreadId);
  // Messages come from an unbound agent thread.
  thread("thr_caller", SINCE + 1);
  const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  host.harness.inspection.sdk.stub("threads.send", send);
  const run = host.harness.behavior.runCli.bind(host.harness.behavior);
  return { host, thread, link, send, run };
}

/** Taro on 2026-12-09: an old live first segment, then a switch into a segment a handoff has since archived. */
async function taro(host: Host, thread: Awaited<ReturnType<typeof setup>>["thread"], link: Awaited<ReturnType<typeof setup>>["link"]) {
  const bot = await host.create("Taro");
  thread("thr_old", SINCE + 10);
  host.store.bind("thr_old", bot.id);
  thread("thr_current", SINCE + 20, { archivedAt: SINCE + 100 });
  link(bot.id, "thr_old", "thr_current", SINCE + 20);
  return bot;
}

/** The bot's conversation as each reader sees it. */
async function readers(host: Host, botId: string) {
  const run = host.harness.behavior.runCli.bind(host.harness.behavior);
  const list = JSON.parse((await run(["list", "--json"])).stdout!).bots.find((bot: { id: string }) => bot.id === botId) as { mainThreadId: string | null; conversationArchived: boolean };
  const segments = JSON.parse((await run(["segments", "--json"])).stdout!).bots.find((bot: { id: string }) => bot.id === botId) as { conversationThreadId: string | null };
  // The sidebar builds its rows from bots_list and BB's live threads, exactly like this.
  const listed = await host.harness.behavior.callRpc("bots_list", null) as BotsList;
  const live = [...host.threads.values()].filter((thread) => !thread.archivedAt).map((thread) => ({ ...thread, displayTitle: thread.title, isUnread: false, isPinned: false, isHidden: false, isArchived: false, hasPendingInteraction: false, indicator: "none", queuedWork: "none", activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 } }));
  const row = buildBotView({
    bots: listed.bots, threads: live as never, bindings: listed.threadBindings, detached: new Set(listed.detachedThreadIds ?? []),
    harnessLinks: listed.harnessLinks, segmentsSince: listed.segmentsSince, lateJoins: listed.lateBoundThreadIds,
  }).rows.find((entry) => entry.bot.id === botId)!;
  const sent = await run(["message", botId, "[flush] routing check, no action needed", "--json"], { threadId: "thr_caller" });
  return {
    list: list.mainThreadId, listArchived: list.conversationArchived, segments: segments.conversationThreadId, sidebar: row.primary?.id ?? null,
    message: sent.exitCode === 0 ? JSON.parse(sent.stdout!).threadId as string : `refused: ${sent.stderr}`,
  };
}
const everywhere = (threadId: string) => ({ list: threadId, listArchived: false, segments: threadId, sidebar: threadId, message: threadId });

describe("bb bots thread new as the bot's main", () => {
  it("moves the conversation to the new thread for list, segments, the sidebar and bb bots message", async () => {
    const { host, thread, link, run } = await setup();
    const bot = await taro(host, thread, link);
    const before = await readers(host, bot.id);
    // The conversation is the archived segment; nothing stands in for it (before BOT-117 list and message used "thr_old").
    expect(before).toMatchObject({ list: "thr_current", listArchived: true, segments: "thr_current", message: expect.stringContaining("conversation thr_current is archived") });

    const started = await run(["thread", "new", "Taro", "--provider", "claude-code", "--title", "Taro (Opus)", "--prompt", "Continue from @thread:thr_current", "--json"], { threadId: "thr_caller" });
    expect(started.exitCode).toBe(0);
    const { threadId, main } = JSON.parse(started.stdout!);
    expect(main).toBe(true);
    expect(await readers(host, bot.id)).toEqual(everywhere(threadId));
    // One structural link from the segment it continues, shown as one divider.
    expect(host.store.harnessLink(threadId, "previous")).toMatchObject({ sourceThreadId: "thr_current", fromProviderId: "acp-antigravity", providerId: "claude-code" });
    const segments = JSON.parse((await run(["segments", "--json"])).stdout!).bots.find((entry: { id: string }) => entry.id === bot.id).segments as { threadId: string; dividerAfter: string | null }[];
    expect(segments.map((segment) => segment.threadId)).toEqual(["thr_old", "thr_current", threadId]);
    expect(segments[1]!.dividerAfter).toBe("Antigravity → Claude Code · handoff");
  });

  it("leaves the conversation where it is with --no-main, and says so", async () => {
    const { host, thread, link, run } = await setup();
    const bot = await taro(host, thread, link);
    thread("thr_live", SINCE + 30);
    link(bot.id, "thr_current", "thr_live", SINCE + 30);
    const started = JSON.parse((await run(["thread", "new", bot.id, "--prompt", "Side task", "--no-main", "--json"])).stdout!);
    expect(started.main).toBe(false);
    expect(await readers(host, bot.id)).toEqual(everywhere("thr_live"));
  });
});

describe("bb bots thread attach", () => {
  it("makes a thread already bound to the bot its conversation (attached: false, main: true)", async () => {
    const { host, thread, link, run } = await setup();
    const bot = await taro(host, thread, link);
    // Bound to Taro but outside the chain: what `bb bots thread new` left behind before BOT-117.
    thread("thr_fresh", SINCE + 50, { providerId: "claude-code" });
    host.store.bind("thr_fresh", bot.id);
    const result = JSON.parse((await run(["thread", "attach", "Taro", "thr_fresh", "--json"])).stdout!);
    expect(result).toEqual({ botId: bot.id, threadId: "thr_fresh", attached: false, movedFrom: null, threadIds: [], main: true });
    expect(await readers(host, bot.id)).toEqual(everywhere("thr_fresh"));
    // Attaching it again changes nothing.
    const links = host.store.harnessLinks().length;
    expect(JSON.parse((await run(["thread", "attach", "Taro", "thr_fresh", "--force", "--json"])).stdout!)).toMatchObject({ attached: false, main: true });
    expect(host.store.harnessLinks()).toHaveLength(links);
  });

  it("is a no-op for the bot's current conversation, even with a later side chat", async () => {
    const { host, thread, run } = await setup();
    // One conversation that never switched, and a newer chat started from the sidebar's "+".
    const bot = await host.create("Flint");
    thread("thr_main", SINCE + 10); host.store.bind("thr_main", bot.id);
    thread("thr_side", SINCE + 20); host.store.bind("thr_side", bot.id);
    expect(JSON.parse((await run(["thread", "attach", bot.id, "thr_main", "--json"])).stdout!)).toMatchObject({ attached: false, main: true });
    expect(host.store.harnessLinks()).toEqual([]);
    const segments = JSON.parse((await run(["segments", "--json"])).stdout!).bots.find((entry: { id: string }) => entry.id === bot.id).segments as { threadId: string }[];
    expect(segments.map((segment) => segment.threadId)).toEqual(["thr_main"]);
    expect(await readers(host, bot.id)).toEqual(everywhere("thr_main"));
  });

  it("makes an older thread the conversation, after the newest segment", async () => {
    const { host, thread, link, run } = await setup();
    const bot = await taro(host, thread, link);
    thread("thr_live", SINCE + 30);
    link(bot.id, "thr_current", "thr_live", SINCE + 30);
    thread("thr_older", SINCE + 5);
    expect(JSON.parse((await run(["thread", "attach", bot.id, "thr_older", "--json"])).stdout!)).toMatchObject({ attached: true, main: true });
    expect(await readers(host, bot.id)).toEqual(everywhere("thr_older"));
  });

  it("refuses to make a bot's agent or an earlier segment its conversation, and reports main: false honestly", async () => {
    const { host, thread, link, run } = await setup();
    const bot = await taro(host, thread, link);
    thread("thr_live", SINCE + 30);
    link(bot.id, "thr_current", "thr_live", SINCE + 30);
    thread("thr_worker", SINCE + 40, { parentThreadId: "thr_live" });
    expect(await run(["thread", "attach", bot.id, "thr_worker"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("is the bot's agent, not its conversation") });
    expect(await run(["thread", "attach", bot.id, "thr_old"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("is an earlier segment") });
    expect(await readers(host, bot.id)).toEqual(everywhere("thr_live"));
  });
});

describe("list and segments agree for every bot", () => {
  it("whatever shape its conversation has", async () => {
    const { host, thread, link, run } = await setup();
    const switched = await host.create("Matcha");
    thread("thr_m1", SINCE + 10, { archivedAt: SINCE + 90 }); host.store.bind("thr_m1", switched.id);
    thread("thr_m2", SINCE + 20); link(switched.id, "thr_m1", "thr_m2", SINCE + 20);
    thread("thr_side", SINCE + 30); host.store.bind("thr_side", switched.id);
    const closed = await taro(host, thread, link);
    const empty = await host.create("Kestrel");
    const list = JSON.parse((await run(["list", "--json"])).stdout!).bots as { id: string; mainThreadId: string | null }[];
    const segments = JSON.parse((await run(["segments", "--json"])).stdout!).bots as { id: string; conversationThreadId: string | null }[];
    expect(list.map((bot) => [bot.id, bot.mainThreadId])).toEqual(segments.map((bot) => [bot.id, bot.conversationThreadId]));
    expect(new Map(list.map((bot) => [bot.id, bot.mainThreadId]))).toEqual(new Map([[switched.id, "thr_m2"], [closed.id, "thr_current"], [empty.id, null]]));
    expect((await run(["list"])).stdout).toContain("thr_current (archived)");
  });
});

describe("on plugin start", () => {
  it("moves each bot's conversation to the main thread it recorded, once, and leaves the rest alone", async () => {
    const { host, thread, link } = await setup();
    // Taro's broken state on 2026-12-09: the new main bound and recorded, but never linked into the chain.
    const broken = await taro(host, thread, link);
    thread("thr_fresh", SINCE + 50, { providerId: "claude-code" });
    host.store.bind("thr_fresh", broken.id);
    host.store.save({ ...host.store.require(broken.id), mainThreadId: "thr_fresh" });
    // Matcha: a recorded main that a harness switch has moved past (an earlier segment) stays history.
    const moved = await host.create("Matcha");
    thread("thr_m1", SINCE + 10, { archivedAt: SINCE + 90 }); host.store.bind("thr_m1", moved.id);
    thread("thr_m2", SINCE + 20); link(moved.id, "thr_m1", "thr_m2", SINCE + 20);
    host.store.save({ ...host.store.require(moved.id), mainThreadId: "thr_m1" });
    // Saffron: a recorded main older than its live conversation is not brought back.
    const stale = await host.create("Saffron");
    thread("thr_s0", SINCE + 15); thread("thr_s1", SINCE + 10); host.store.bind("thr_s1", stale.id);
    thread("thr_s2", SINCE + 20); link(stale.id, "thr_s1", "thr_s2", SINCE + 20);
    host.store.bind("thr_s0", stale.id);
    host.store.save({ ...host.store.require(stale.id), mainThreadId: "thr_s0" });

    await host.reload();
    host.harness.inspection.sdk.stub("threads.send", async () => ({ ok: true as const, delivery: "sent" as const }));
    await vi.waitFor(async () => expect((await readers(host, broken.id)).segments).toBe("thr_fresh"));
    expect(await readers(host, broken.id)).toEqual(everywhere("thr_fresh"));
    expect(await readers(host, moved.id)).toEqual(everywhere("thr_m2"));
    expect(await readers(host, stale.id)).toEqual(everywhere("thr_s2"));

    const links = JSON.stringify(host.store.harnessLinks());
    await host.reload();
    host.harness.inspection.sdk.stub("threads.send", async () => ({ ok: true as const, delivery: "sent" as const }));
    await vi.waitFor(async () => expect((await readers(host, broken.id)).segments).toBe("thr_fresh"));
    expect(JSON.stringify(host.store.harnessLinks())).toBe(links);
  });
});
