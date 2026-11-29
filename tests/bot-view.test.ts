import { describe, expect, it } from "vitest";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import { botSubtitle, buildBotView, ownedProjectNames, sidebarTime, strongestStatus, threadStatus } from "../lib/bot-view";

function thread(id: string, patch: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id, projectId: "p", title: id, titleFallback: null, displayTitle: id, parentThreadId: null, createdAt: 1, updatedAt: 1,
    latestAttentionAt: 0, isArchived: false, isHidden: false, isUnread: false, isPinned: false, hasPendingInteraction: false,
    indicator: "none", queuedWork: "none", activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    ...patch,
  } as PluginSidebarThread;
}
const bot = (id: string, threadOrder: string[] = [], linkedProjectIds: string[] = []) => ({ id, name: id, threadOrder, linkedProjectIds }) as unknown as BotMetadata;

describe("bot view", () => {
  it("puts one primary root and secondary roots on their bot and leaves the rest as chats", () => {
    const view = buildBotView({
      bots: [bot("a"), bot("b")],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("loose", { updatedAt: 9 })],
      bindings: [{ threadId: "t1", botId: "a" }, { threadId: "t2", botId: "a" }],
    });
    expect(view.rows[0]!.primary?.id).toBe("t1");
    expect(view.rows[0]!.secondary.map((t) => t.id)).toEqual(["t2"]);
    expect(view.rows[1]!.primary).toBeNull();
    expect(view.rows[1]!.secondary).toEqual([]);
    expect(view.chats.map((t) => t.id)).toEqual(["loose"]);
  });

  it("honors the bot's manual order and hides archived threads", () => {
    const view = buildBotView({
      bots: [bot("a", ["t2", "t1"])],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("old", { isArchived: true })],
      bindings: ["t1", "t2", "old"].map((threadId) => ({ threadId, botId: "a" })),
    });
    expect(view.rows[0]!.primary?.id).toBe("t2");
    expect(view.rows[0]!.secondary.map((t) => t.id)).toEqual(["t1"]);
    expect(view.rows[0]!.total).toBe(2);
  });

  it("lets a child inherit its parent's bot without making it a sidebar root", () => {
    const view = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("child", { parentThreadId: "root" })],
      bindings: [{ threadId: "root", botId: "a" }],
    });
    expect(view.rows[0]!.primary?.id).toBe("root");
    expect(view.rows[0]!.secondary).toEqual([]);
    expect(view.rows[0]!.all.map((t) => t.id)).toEqual(["root", "child"]);
  });

  it("uses the latest harness thread as the primary conversation for its chain", () => {
    const row = buildBotView({
      bots: [bot("bot", ["main", "final", "next", "side"])],
      threads: [
        thread("main", { createdAt: 10 }),
        thread("side", { createdAt: 9 }),
        thread("next", { createdAt: 11 }),
        thread("final", { createdAt: 12 }),
      ],
      bindings: ["main", "side", "next", "final"].map((threadId) => ({ threadId, botId: "bot" })),
      harnessLinks: [
        { sourceThreadId: "main", threadId: "next", fromProviderId: "alpha", providerId: "beta", fromModel: "alpha-model", model: "beta-model", switchedAt: 1 },
        { sourceThreadId: "next", threadId: "final", fromProviderId: "beta", providerId: "alpha", fromModel: "beta-model", model: "alpha-model", switchedAt: 2 },
      ],
    }).rows[0]!;
    expect(row.primary?.id).toBe("final");
    expect(row.secondary.map(({ id }) => id)).toEqual(["side"]);
    expect(row.secondary.some(({ id }) => id === "main" || id === "next")).toBe(false);
  });

  it("hides completed threads except the one in view", () => {
    const completions = new Map([["done", Date.now() + 1000]]);
    const args = { bots: [bot("a")], threads: [thread("done"), thread("open")], bindings: ["done", "open"].map((threadId) => ({ threadId, botId: "a" })), completions };
    expect(buildBotView(args).rows[0]!.primary?.id).toBe("open");
    const active = buildBotView({ ...args, activeThreadId: "done" }).rows[0]!;
    expect(active.primary?.id).toBe("done");
    expect(active.secondary.map((t) => t.id)).toEqual(["open"]);
  });

  it("builds a recursive chat tree across projects and records the active ancestor path", () => {
    const view = buildBotView({
      bots: [],
      threads: [
        thread("parent", { projectId: "project-a", createdAt: 10, updatedAt: 10 }),
        thread("child-cross", { projectId: "project-b", parentThreadId: "parent", createdAt: 9, updatedAt: 9 }),
        thread("grandchild", { projectId: "project-c", parentThreadId: "child-cross", createdAt: 8, updatedAt: 8 }),
        thread("child-same", { projectId: "project-a", parentThreadId: "parent", createdAt: 7, updatedAt: 7 }),
        thread("loose", { projectId: "project-b", createdAt: 6, updatedAt: 6 }),
      ],
      bindings: [],
      activeThreadId: "grandchild",
    });
    expect(view.chats.map((t) => t.id)).toEqual(["parent", "loose"]);
    expect(view.chatChildrenByParent.get("parent")?.map((t) => t.id)).toEqual(["child-cross", "child-same"]);
    expect(view.chatChildrenByParent.get("child-cross")?.map((t) => t.id)).toEqual(["grandchild"]);
    expect(view.chatActivePath).toEqual(new Set(["grandchild", "child-cross", "parent"]));
  });

  it("keeps generated thread titles out of the bot subtitle", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [thread("root", { displayTitle: "Generated BB title" })],
      bindings: [{ threadId: "root", botId: "a" }],
    }).rows[0]!;
    expect(botSubtitle(row, [])).toBe("");
    expect(botSubtitle(row, ["Project One", "Project Two"])).toBe("Project One, Project Two");
    expect(botSubtitle(buildBotView({ bots: [bot("empty")], threads: [], bindings: [] }).rows[0]!, [])).toBe("Ready to chat");
  });

  it("prioritizes waiting and live activity in the bot subtitle", () => {
    const makeRow = (item: PluginSidebarThread) => buildBotView({ bots: [bot("a")], threads: [item], bindings: [{ threadId: item.id, botId: "a" }] }).rows[0]!;
    const waiting = makeRow(thread("waiting", { hasPendingInteraction: true, activity: { workflows: 0, backgroundAgents: 2, backgroundCommands: 0, planMode: 0 } }));
    expect(botSubtitle(waiting, ["Project"])).toBe("Waiting for input");
    const working = makeRow(thread("working", { activity: { workflows: 0, backgroundAgents: 2, backgroundCommands: 1, planMode: 0 } }));
    expect(botSubtitle(working, ["Project"])).toBe("2 background agents");
    const oneCommand = makeRow(thread("command", { activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 1, planMode: 0 } }));
    expect(botSubtitle(oneCommand, [])).toBe("1 background command");
    const running = makeRow(thread("running", { indicator: "runtime" }));
    expect(botSubtitle(running, [])).toBe("Working…");
  });

  it("lists owned project names in linked order and never member-only projects", () => {
    const owned = ownedProjectNames(
      bot("a", [], ["p2", "p1"]),
      [{ id: "p1", name: "Project One" }, { id: "p2", name: "Project Two" }, { id: "p3", name: "Member only" }],
      [{ projectId: "p1", botId: "a" }, { projectId: "p2", botId: "a" }, { projectId: "p3", botId: "other" }],
    );
    expect(owned).toEqual(["Project Two", "Project One"]);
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
