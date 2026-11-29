import { describe, expect, it } from "vitest";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import { buildBotView, sidebarTime, strongestStatus, threadStatus } from "../lib/bot-view";

function thread(id: string, patch: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id, projectId: "p", title: id, titleFallback: null, displayTitle: id, parentThreadId: null, createdAt: 1, updatedAt: 1,
    latestAttentionAt: 0, isArchived: false, isHidden: false, isUnread: false, isPinned: false, hasPendingInteraction: false,
    indicator: "none", queuedWork: "none", activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    ...patch,
  } as PluginSidebarThread;
}
const bot = (id: string, threadOrder: string[] = []) => ({ id, name: id, threadOrder }) as unknown as BotMetadata;

describe("bot view", () => {
  it("puts bound threads under their bot and leaves the rest as chats", () => {
    const view = buildBotView({
      bots: [bot("a"), bot("b")],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("loose", { updatedAt: 9 })],
      bindings: [{ threadId: "t1", botId: "a" }, { threadId: "t2", botId: "a" }],
    });
    expect(view.rows[0]!.threads.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(view.rows[1]!.threads).toEqual([]);
    expect(view.chats.map((t) => t.id)).toEqual(["loose"]);
  });

  it("honors the bot's manual order and hides archived threads", () => {
    const view = buildBotView({
      bots: [bot("a", ["t2", "t1"])],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("old", { isArchived: true })],
      bindings: ["t1", "t2", "old"].map((threadId) => ({ threadId, botId: "a" })),
    });
    expect(view.rows[0]!.threads.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(view.rows[0]!.total).toBe(2);
  });

  it("lets a child inherit its parent's bot and keeps only roots inline", () => {
    const view = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("child", { parentThreadId: "root" })],
      bindings: [{ threadId: "root", botId: "a" }],
    });
    expect(view.rows[0]!.threads.map((t) => t.id)).toEqual(["root"]);
    expect(view.rows[0]!.childrenByParent.get("root")?.map((t) => t.id)).toEqual(["child"]);
  });

  it("shows successive harnesses in the same sidebar conversation", () => {
    const threads = [thread("root"), thread("a", { parentThreadId: "root" }), thread("b"), thread("c")];
    const row = buildBotView({
      bots: [bot("bot")], threads,
      bindings: ["root", "b", "c"].map((threadId) => ({ threadId, botId: "bot" })),
      harnessLinks: [
        { sourceThreadId: "a", threadId: "b", fromProviderId: "alpha", providerId: "beta", fromModel: "alpha-model", model: "beta-model", switchedAt: 1 },
        { sourceThreadId: "b", threadId: "c", fromProviderId: "beta", providerId: "alpha", fromModel: "beta-model", model: "alpha-model", switchedAt: 2 },
      ],
      activeThreadId: "a",
    }).rows[0]!;
    expect(row.threads.map(({ id }) => id)).toEqual(["root"]);
    expect(row.childrenByParent.get("root")?.map(({ id }) => id)).toEqual(["c"]);
    expect(row.childrenByParent.get("c")?.map(({ id }) => id)).toEqual(["b"]);
    expect(row.activePath).toEqual(new Set(["a", "b", "c", "root"]));
    expect(threads[2]!.parentThreadId).toBeNull();
  });

  it("hides completed threads except the one in view", () => {
    const completions = new Map([["done", Date.now() + 1000]]);
    const args = { bots: [bot("a")], threads: [thread("done"), thread("open")], bindings: ["done", "open"].map((threadId) => ({ threadId, botId: "a" })), completions };
    expect(buildBotView(args).rows[0]!.threads.map((t) => t.id)).toEqual(["open"]);
    expect(buildBotView({ ...args, activeThreadId: "done" }).rows[0]!.threads.map((t) => t.id).sort()).toEqual(["done", "open"]);
  });

  it("ranks status waiting > error > working > unread", () => {
    const waiting = thread("w", { hasPendingInteraction: true });
    const error = thread("e", { isUnread: true, indicator: "unread-error" });
    const working = thread("r", { indicator: "runtime" });
    const unread = thread("u", { isUnread: true });
    expect([waiting, error, working, unread, thread("i")].map(threadStatus)).toEqual(["waiting", "error", "working", "unread", "idle"]);
    expect(strongestStatus(["unread", "working"])).toBe("working");
    expect(strongestStatus(["error", "waiting", "working"])).toBe("waiting");
  });

  it("draws today as a clock time and earlier days as a date", () => {
    const now = new Date(2026, 10, 28, 15, 0);
    expect(sidebarTime(new Date(2026, 10, 28, 9, 5).getTime(), now)).toMatch(/9:05/);
    expect(sidebarTime(new Date(2026, 10, 27, 9, 5).getTime(), now)).toMatch(/Nov\s*27|27/);
    expect(sidebarTime(0, now)).toBe("");
  });
});
