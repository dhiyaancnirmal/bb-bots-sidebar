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
  it("gives each bot one conversation, its newest segment, and leaves unassigned threads as chats", () => {
    const view = buildBotView({
      bots: [bot("a"), bot("b")],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("loose", { updatedAt: 9 })],
      bindings: [{ threadId: "t1", botId: "a" }, { threadId: "t2", botId: "a" }],
    });
    expect(view.rows[0]!.primary?.id).toBe("t1");
    expect(view.rows[0]!.roots.map((t) => t.id)).toEqual(["t1"]);
    expect(view.rows[0]!.total).toBe(1);
    expect(view.rows[1]!.primary).toBeNull();
    expect(view.rows[1]!.roots).toEqual([]);
    expect(view.chats.map((t) => t.id)).toEqual(["loose"]);
  });

  it("picks the newest segment over the old manual order, and leaves archived threads out of the sidebar", () => {
    const view = buildBotView({
      bots: [bot("a", ["t2", "t1"])],
      threads: [thread("t1", { createdAt: 3 }), thread("t2", { createdAt: 2 }), thread("old", { createdAt: 9, isArchived: true })],
      bindings: ["t1", "t2", "old"].map((threadId) => ({ threadId, botId: "a" })),
    });
    expect(view.rows[0]!.primary?.id).toBe("t1");
    expect(view.rows[0]!.roots.map((t) => t.id)).toEqual(["t1"]);
  });

  it("keeps a bot's subagent out of its tree and chats, as background activity only", () => {
    const view = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("child", { parentThreadId: "root", projectId: "elsewhere", indicator: "runtime" }), thread("grandchild", { parentThreadId: "child", isUnread: true })],
      bindings: [{ threadId: "root", botId: "a" }],
    });
    const row = view.rows[0]!;
    expect(row.primary?.id).toBe("root");
    expect(row.roots.map((t) => t.id)).toEqual(["root"]);
    expect(row.children.size).toBe(0);
    expect(row.all.map((t) => t.id)).toEqual(["root"]);
    expect(row.background.map((t) => t.id)).toEqual(["child", "grandchild"]);
    expect(view.chats).toEqual([]);
    expect(view.owners.has("child")).toBe(false);
    // Its work shows on the bot; its unread state does not.
    expect(row.status).toBe("working");
    expect(row.unread).toBe(0);
    expect(row.rowCount).toBe(3);
    expect(botSubtitle(row, [])).toBe("1 running in background");
  });

  it("says how many background threads run, then the bot's own work in short", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [thread("root", { activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 2, planMode: 0 } }), thread("s1", { parentThreadId: "root", indicator: "runtime" }), thread("s2", { parentThreadId: "root", indicator: "runtime" })],
      bindings: [{ threadId: "root", botId: "a" }],
    }).rows[0]!;
    expect(botSubtitle(row, [])).toBe("2 running in background · 2 commands");
  });

  it("nests a subagent the user showed as a plain child of its nearest shown ancestor", () => {
    const view = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("hidden", { parentThreadId: "root" }), thread("shown", { parentThreadId: "hidden" })],
      bindings: [{ threadId: "root", botId: "a" }],
      visibleSubagents: new Set(["shown"]),
    });
    const row = view.rows[0]!;
    expect(row.roots.map((t) => t.id)).toEqual(["root"]);
    expect(row.children.get("root")?.map((t) => t.id)).toEqual(["shown"]);
    expect(row.primary?.id).toBe("root");
    expect(row.subagentIds).toEqual(new Set(["hidden", "shown"]));
    expect(row.rowCount).toBe(3);
  });

  it("opening a hidden subagent selects its bot and reveals the conversation it runs under", () => {
    const view = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("child", { parentThreadId: "root" }), thread("sub", { parentThreadId: "child" })],
      bindings: [{ threadId: "root", botId: "a" }, { threadId: "child", botId: "a" }],
      activeThreadId: "sub",
    });
    expect(view.anchors.get("sub")).toEqual({ botId: "a", conversationId: "child" });
    expect([...view.rows[0]!.activePath].sort()).toEqual(["child", "root"]);
  });

  it("drops completed background threads, and those of a completed conversation, unless busy or open", () => {
    const later = Date.now() + 1000;
    const base = {
      bots: [bot("a")],
      threads: [
        thread("open"), thread("done"),
        thread("done-own", { parentThreadId: "open" }), thread("idle-under-done", { parentThreadId: "done" }),
        thread("busy-under-done", { parentThreadId: "done", indicator: "runtime" }), thread("live", { parentThreadId: "open" }),
      ],
      bindings: [{ threadId: "open", botId: "a" }, { threadId: "done", botId: "a" }],
      completions: new Map([["done", later], ["done-own", later]]),
    };
    expect(buildBotView(base).rows[0]!.background.map((t) => t.id)).toEqual(["busy-under-done", "live"]);
    expect(buildBotView({ ...base, activeThreadId: "idle-under-done" }).rows[0]!.background.map((t) => t.id)).toEqual(["busy-under-done", "idle-under-done", "live"]);
  });

  it("a subagent's question shows on its bot", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [thread("root"), thread("asks", { parentThreadId: "root", hasPendingInteraction: true })],
      bindings: [{ threadId: "root", botId: "a" }],
    }).rows[0]!;
    expect(row.status).toBe("waiting");
    expect(row.background.map((t) => t.id)).toEqual(["asks"]);
  });

  it("folds every segment into the newest, with or without a harness link", () => {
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
    expect(row.roots.map(({ id }) => id)).toEqual(["final"]);
    expect(row.total).toBe(1);
  });

  it("keeps a completed conversation as the bot's one conversation, shown again while in view", () => {
    const completions = new Map([["done", Date.now() + 1000]]);
    const args = { bots: [bot("a")], threads: [thread("done", { createdAt: 3 }), thread("old")], bindings: ["done", "old"].map((threadId) => ({ threadId, botId: "a" })), completions };
    const closed = buildBotView(args).rows[0]!;
    expect(closed.primary?.id).toBe("done");
    expect(closed.roots).toEqual([]);
    const viewing = buildBotView({ ...args, activeThreadId: "done" }).rows[0]!;
    expect(viewing.roots.map((t) => t.id)).toEqual(["done"]);
    expect([...viewing.activePath]).toEqual(["done"]);
  });

  it("hangs the bot's own child threads under the conversation and counts only rows it can show", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [
        thread("parent", { createdAt: 5 }),
        thread("child", { parentThreadId: "parent", createdAt: 4, isUnread: true }),
        thread("grandchild", { parentThreadId: "child", createdAt: 3, isUnread: true }),
        thread("newest", { createdAt: 9 }),
        thread("old-segment", { createdAt: 2, isUnread: true }),
        thread("new-segment", { createdAt: 8 }),
      ],
      bindings: ["parent", "child", "grandchild", "newest", "old-segment", "new-segment"].map((threadId) => ({ threadId, botId: "a" })),
    }).rows[0]!;
    expect(row.roots.map((t) => t.id)).toEqual(["newest"]);
    expect(row.children.get("newest")?.map((t) => t.id)).toEqual(["child"]);
    expect(row.children.get("child")?.map((t) => t.id)).toEqual(["grandchild"]);
    expect(row.rowCount).toBe(3);
    expect(row.unread).toBe(2);
  });

  it("does not show an earlier segment's unread state on the row, so the badge matches its count", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [thread("old", { createdAt: 1, isUnread: true }), thread("live", { createdAt: 2 })],
      bindings: ["old", "live"].map((threadId) => ({ threadId, botId: "a" })),
    }).rows[0]!;
    expect(row.unread).toBe(0);
    expect(row.status).toBe("idle");
    const asking = buildBotView({
      bots: [bot("a")],
      threads: [thread("old", { createdAt: 1, hasPendingInteraction: true }), thread("live", { createdAt: 2 })],
      bindings: ["old", "live"].map((threadId) => ({ threadId, botId: "a" })),
    }).rows[0]!;
    expect(asking.status).toBe("waiting");
  });

  it("treats a thread whose parent is not the bot's as a segment", () => {
    const row = buildBotView({
      bots: [bot("a")],
      threads: [thread("orphan", { parentThreadId: "gone" }), thread("other", { createdAt: 5 })],
      bindings: [{ threadId: "orphan", botId: "a" }, { threadId: "other", botId: "a" }],
    }).rows[0]!;
    expect(row.roots.map((t) => t.id)).toEqual(["other"]);
    expect(row.children.size).toBe(0);
  });

  it("shows a completed child of the conversation only while it or a descendant is in view", () => {
    const later = Date.now() + 1000;
    const base = {
      bots: [bot("a")],
      threads: [thread("done", { createdAt: 5 }), thread("done-child", { parentThreadId: "done", createdAt: 4 }), thread("open", { createdAt: 6 })],
      bindings: ["done", "done-child", "open"].map((threadId) => ({ threadId, botId: "a" })),
      completions: new Map([["done-child", later]]),
    };
    const closed = buildBotView(base).rows[0]!;
    expect(closed.roots.map((t) => t.id)).toEqual(["open"]);
    expect(closed.children.get("open")).toBeUndefined();
    const viewing = buildBotView({ ...base, activeThreadId: "done-child" }).rows[0]!;
    expect(viewing.children.get("open")?.map((t) => t.id)).toEqual(["done-child"]);
    expect([...viewing.activePath].sort()).toEqual(["done-child", "open"]);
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
