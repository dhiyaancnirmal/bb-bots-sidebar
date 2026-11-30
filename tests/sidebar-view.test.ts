import { describe, expect, it } from "vitest";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, HarnessLink } from "../contract";
import {
  DEFAULT_SIDEBAR_VIEW_PREFERENCES,
  SIDEBAR_VIEW_PREFERENCES_KEY,
  buildSidebarView,
  parseSidebarViewPreferences,
  readSidebarViewPreferences,
  writeSidebarViewPreferences,
  type SidebarBotItem,
  type SidebarChatItem,
  type SidebarItem,
  type SidebarViewInput,
  type SidebarViewModel,
} from "../lib/sidebar-view";
import { bot as baseBot, thread as fixtureThread } from "./fixtures";

function thread(id: string, patch: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return fixtureThread(id, patch.createdAt ?? 100, patch);
}

function bot(id: string, patch: Partial<BotMetadata> = {}): BotMetadata {
  return { ...baseBot, id, name: id, mainThreadId: null, linkedProjectIds: [], ...patch };
}

function bind(botId: string, threadIds: readonly string[]) {
  return threadIds.map((threadId) => ({ threadId, botId }));
}

function view(input: Partial<SidebarViewInput>): SidebarViewModel {
  return buildSidebarView({ bots: [], threads: [], bindings: [], ...input });
}

function items(result: SidebarViewModel): SidebarItem[] {
  return result.groups.flatMap((group) => group.items);
}

function botItem(result: SidebarViewModel, botId: string): SidebarBotItem {
  const item = items(result).find((candidate): candidate is SidebarBotItem => candidate.type === "bot" && candidate.botId === botId);
  expect(item, `bot item ${botId}`).toBeTruthy();
  return item!;
}

function chatItems(result: SidebarViewModel): SidebarChatItem[] {
  return items(result).filter((item): item is SidebarChatItem => item.type === "chat");
}

function itemKeys(result: SidebarViewModel): string[] {
  return items(result).map((item) => item.type === "bot" ? item.botId : item.conversation.id);
}

function harnessLink(sourceThreadId: string, threadId: string, switchedAt: number): HarnessLink {
  return { sourceThreadId, threadId, fromProviderId: "alpha", providerId: "beta", fromModel: "alpha-model", model: "beta-model", switchedAt };
}

describe("sidebar view model", () => {
  it("keeps bots and standalone chats distinct in the default unified manual view", () => {
    const alpha = bot("alpha", { threadOrder: ["old-root"] });
    const beta = bot("beta");
    const result = view({
      bots: [alpha, beta],
      threads: [
        thread("new-root", { createdAt: 30, updatedAt: 900, latestAttentionAt: 900, isUnread: true }),
        thread("unplaced", { createdAt: 40, updatedAt: 40 }),
        thread("old-root", { createdAt: 10, updatedAt: 10 }),
        thread("loose", { createdAt: 50, updatedAt: 50 }),
      ],
      bindings: [...bind("alpha", ["new-root", "unplaced", "old-root"])],
      filter: "all",
    });

    expect(itemKeys(result)).toEqual(["alpha", "beta", "loose"]);
    expect(botItem(result, "alpha").conversations.map(({ id }) => id)).toEqual(["old-root", "unplaced", "new-root"]);
    expect(chatItems(result)).toHaveLength(1);
    expect(chatItems(result)[0]!.recencyBucket).toBe("recent");
    expect(result.counts.all).toBe(3);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("ignores archived and hidden threads, including their activity", () => {
    const result = view({
      bots: [bot("alpha")],
      threads: [
        thread("visible", { createdAt: 100 }),
        thread("archived-worker", { parentThreadId: "visible", createdAt: 90, isArchived: true, indicator: "runtime" }),
        thread("hidden-root", { createdAt: 110, isHidden: true, hasPendingInteraction: true }),
      ],
      bindings: bind("alpha", ["visible", "archived-worker", "hidden-root"]),
    });

    const alpha = botItem(result, "alpha");
    expect(alpha.conversations.map(({ id }) => id)).toEqual(["visible"]);
    expect(alpha.status).toBe("idle");
    expect(alpha.threadCount).toBe(1);
  });

  it("inherits bot ownership through parents and aggregates nested crew states", () => {
    const result = view({
      bots: [bot("alpha", { threadOrder: ["error-worker", "runner"] })],
      threads: [
        thread("root", { createdAt: 100 }),
        thread("runner", { parentThreadId: "root", createdAt: 90, activity: { workflows: 0, backgroundAgents: 1, backgroundCommands: 0, planMode: 0 } }),
        thread("idle-worker", { parentThreadId: "root", createdAt: 80 }),
        thread("waiting-grandchild", { parentThreadId: "idle-worker", createdAt: 70, hasPendingInteraction: true }),
        thread("error-worker", { parentThreadId: "root", createdAt: 60, isUnread: true, indicator: "unread-error" }),
      ],
      bindings: bind("alpha", ["root"]),
    });

    const item = botItem(result, "alpha");
    expect(item.conversations.map(({ id }) => id)).toEqual(["root"]);
    const root = item.conversations[0]!;
    expect(root.children.map(({ id }) => id)).toEqual(["error-worker", "runner", "idle-worker"]);
    expect(root.children.every((child) => child.parentRelation === "parent")).toBe(true);
    expect(root.descendantCounts).toEqual({ running: 1, waiting: 1, error: 1, idle: 1, total: 4 });
    expect(root.crewSummary).toBe("1 running · 1 needs you · 1 error");
    const idleWorker = root.children.find(({ id }) => id === "idle-worker")!;
    expect(idleWorker.descendantCounts).toEqual({ running: 0, waiting: 1, error: 0, idle: 0, total: 1 });
    expect(item.crewCounts).toEqual(root.descendantCounts);
    expect(item.status).toBe("waiting");
    expect(chatItems(result)).toEqual([]);
  });

  it("treats source threads as fork context and honors detached inheritance stops", () => {
    const result = view({
      bots: [bot("alpha")],
      threads: [
        thread("root"),
        thread("fork", { sourceThreadId: "root", createdAt: 90 }),
        thread("detached-fork", { sourceThreadId: "root", createdAt: 80 }),
      ],
      bindings: bind("alpha", ["root"]),
      detached: ["detached-fork"],
    });

    const root = botItem(result, "alpha").conversations[0]!;
    expect(root.children.map(({ id }) => id)).toEqual(["fork"]);
    expect(root.children[0]!.parentRelation).toBe("fork");
    expect(chatItems(result).map((item) => item.conversation.id)).toEqual(["detached-fork"]);
  });

  it("lets explicit reassignment win over inherited parent ownership without cross-bot nesting", () => {
    const result = view({
      bots: [bot("alpha"), bot("beta")],
      threads: [
        thread("root", { createdAt: 100 }),
        thread("moved-child", { parentThreadId: "root", createdAt: 90 }),
      ],
      bindings: [...bind("alpha", ["root"]), ...bind("beta", ["moved-child"])],
    });

    expect(botItem(result, "alpha").conversations[0]!.children).toEqual([]);
    expect(botItem(result, "beta").conversations.map(({ id }) => id)).toEqual(["moved-child"]);
    expect(botItem(result, "beta").conversations[0]!.parentRelation).toBeNull();
  });

  it("collapses a harness chain to its latest live representative while preserving manual placement", () => {
    const result = view({
      bots: [bot("alpha", { threadOrder: ["main"] })],
      threads: [
        thread("main", { createdAt: 10 }),
        thread("side", { createdAt: 50 }),
        thread("next", { createdAt: 30 }),
        thread("final", { createdAt: 40, displayTitle: "Final harness" }),
        thread("worker", { parentThreadId: "main", createdAt: 35 }),
      ],
      bindings: bind("alpha", ["main", "side", "next", "final"]),
      harnessLinks: [harnessLink("main", "next", 1), harnessLink("next", "final", 2)],
      activeThreadId: "next",
    });

    const conversations = botItem(result, "alpha").conversations;
    expect(conversations.map(({ id }) => id)).toEqual(["final", "side"]);
    const representative = conversations[0]!;
    expect(representative.title).toBe("Final harness");
    expect(representative.threadIds).toEqual(["main", "next", "final"]);
    expect(representative.children.map(({ id }) => id)).toEqual(["worker"]);
    expect(representative.active).toBe(true);
    expect(result.activePath).toEqual(["final"]);
    expect(result.activeBotId).toBe("alpha");
  });

  it("reveals active paths inside standalone chat trees", () => {
    const result = view({
      threads: [
        thread("chat-root", { createdAt: 100 }),
        thread("chat-child", { parentThreadId: "chat-root", createdAt: 90 }),
      ],
      activeThreadId: "chat-child",
    });

    expect(chatItems(result)).toHaveLength(1);
    expect(chatItems(result)[0]!.conversation.children.map(({ id }) => id)).toEqual(["chat-child"]);
    expect(result.activePath).toEqual(["chat-root", "chat-child"]);
    expect(result.activeBotId).toBeNull();
  });

  it("reveals the active descendant path without reordering or reparenting rows", () => {
    const result = view({
      bots: [bot("alpha")],
      threads: [
        thread("root", { createdAt: 100 }),
        thread("child", { parentThreadId: "root", createdAt: 90 }),
        thread("grandchild", { parentThreadId: "child", createdAt: 80 }),
      ],
      bindings: bind("alpha", ["root"]),
      activeThreadId: "grandchild",
    });

    const root = botItem(result, "alpha").conversations[0]!;
    const child = root.children[0]!;
    const grandchild = child.children[0]!;
    expect(root.active).toBe(false);
    expect(root.activeAncestor).toBe(true);
    expect(child.activeAncestor).toBe(true);
    expect(grandchild.active).toBe(true);
    expect(result.activePath).toEqual(["root", "child", "grandchild"]);
  });

  it("filters Needs You to input waits and unread errors while retaining ancestor context", () => {
    const result = view({
      bots: [bot("alpha"), bot("empty")],
      threads: [
        thread("root", { createdAt: 100 }),
        thread("waiting-child", { parentThreadId: "root", createdAt: 90, hasPendingInteraction: true }),
        thread("waiting-grandchild", { parentThreadId: "waiting-child", createdAt: 85, hasPendingInteraction: true }),
        thread("idle-root", { createdAt: 95 }),
        thread("error-chat", { createdAt: 80, isUnread: true, indicator: "unread-error" }),
        thread("read-error-chat", { createdAt: 75, indicator: "unread-error" }),
        thread("plain-unread-chat", { createdAt: 70, isUnread: true }),
      ],
      bindings: bind("alpha", ["root", "idle-root"]),
      filter: "needs-you",
      pendingDecisionCount: 2,
    });

    expect(itemKeys(result)).toEqual(["alpha", "error-chat"]);
    const root = botItem(result, "alpha").conversations[0]!;
    expect(root.id).toBe("root");
    expect(root.matchesFilter).toBe(false);
    expect(root.children.map(({ id }) => id)).toEqual(["waiting-child"]);
    expect(root.children[0]!.matchesFilter).toBe(true);
    expect(root.children[0]!.children.map(({ id }) => id)).toEqual(["waiting-grandchild"]);
    expect(root.descendantCounts).toEqual({ running: 0, waiting: 2, error: 0, idle: 0, total: 2 });
    expect(result.counts).toEqual({ all: 5, needsYou: 5, running: 0, pendingDecisions: 2 });
  });

  it("filters Running to live foreground and crew/background activity", () => {
    const result = view({
      bots: [bot("alpha"), bot("empty")],
      threads: [
        thread("root", { createdAt: 100 }),
        thread("crew", { parentThreadId: "root", createdAt: 90, activity: { workflows: 1, backgroundAgents: 2, backgroundCommands: 0, planMode: 0 } }),
        thread("idle-bot-root", { createdAt: 95 }),
        thread("runtime-chat", { createdAt: 80, indicator: "runtime" }),
        thread("waiting-active-chat", { createdAt: 75, hasPendingInteraction: true, activity: { workflows: 0, backgroundAgents: 1, backgroundCommands: 0, planMode: 0 } }),
        thread("idle-chat", { createdAt: 70 }),
      ],
      bindings: bind("alpha", ["root", "idle-bot-root"]),
      filter: "running",
    });

    expect(itemKeys(result)).toEqual(["alpha", "runtime-chat", "waiting-active-chat"]);
    const root = botItem(result, "alpha").conversations[0]!;
    expect(root.children.map(({ id }) => id)).toEqual(["crew"]);
    expect(root.children[0]!.status).toBe("working");
    expect(result.counts.running).toBe(3);
  });

  it("groups real projects and reports owned-project pills without promoting member-only projects", () => {
    const projects = [
      { id: "owned-project", name: "Owned Project" },
      { id: "member-project", name: "Member Project" },
      { id: "chat-project", name: "Chat Project" },
      { id: "personal-project", name: "Personal" },
    ];
    const result = view({
      bots: [
        bot("alpha", { linkedProjectIds: ["member-project", "owned-project"] }),
        bot("beta", { linkedProjectIds: ["member-project"] }),
      ],
      threads: [
        thread("alpha-root", { projectId: "chat-project" }),
        thread("chat", { projectId: "chat-project" }),
      ],
      bindings: bind("alpha", ["alpha-root"]),
      projects,
      projectOwners: [{ projectId: "owned-project", botId: "alpha" }, { projectId: "personal-project", botId: "alpha" }],
      personalProjectId: "personal-project",
      group: "project",
    });

    expect(result.groups.map((group) => [group.key, group.label])).toEqual([
      ["project:owned-project", "Owned Project"],
      ["project:chat-project", "Chat Project"],
      ["project:none", "No project"],
    ]);
    const alpha = botItem(result, "alpha");
    expect(alpha.projectBadge).toMatchObject({
      primaryOwnedProjectId: "owned-project",
      label: "Owned Project",
      ownedProjectCount: 1,
      linkedProjectCount: 2,
      linkedProjectIds: ["member-project", "owned-project"],
      tooltip: "Owner: Owned Project\nMember: Member Project",
    });
    const beta = botItem(result, "beta");
    expect(beta.projectBadge.label).toBeNull();
    expect(beta.projectBadge.ownedProjectCount).toBe(0);
    expect(beta.projectBadge.tooltip).toBe("Member: Member Project");
    expect(result.groups.find((group) => group.key === "project:none")?.items.some((item) => item.type === "bot" && item.botId === "beta")).toBe(true);
  });

  it("keeps project grouping stable when recent sorting reorders a bot's conversations", () => {
    const result = view({
      bots: [bot("alpha")],
      threads: [
        thread("project-a-root", { projectId: "project-a", createdAt: 20, updatedAt: 10, latestAttentionAt: 10 }),
        thread("project-b-root", { projectId: "project-b", createdAt: 10, updatedAt: 999, latestAttentionAt: 999 }),
      ],
      bindings: bind("alpha", ["project-a-root", "project-b-root"]),
      projects: [{ id: "project-a", name: "Project A" }, { id: "project-b", name: "Project B" }],
      group: "project",
      sort: "recent",
    });

    const alpha = botItem(result, "alpha");
    expect(alpha.conversations.map(({ id }) => id)).toEqual(["project-b-root", "project-a-root"]);
    expect(alpha.groupProjectId).toBe("project-a");
    expect(result.groups.find((group) => group.key === "project:project-a")?.items.some((item) => item.type === "bot" && item.botId === "alpha")).toBe(true);
    expect(result.groups.some((group) => group.key === "project:project-b")).toBe(false);
  });

  it("chooses the primary owned project pill in linked-project order", () => {
    const result = view({
      bots: [bot("alpha", { linkedProjectIds: ["second-owned", "first-owned"] })],
      threads: [],
      bindings: [],
      projects: [{ id: "first-owned", name: "First Owned" }, { id: "second-owned", name: "Second Owned" }],
      projectOwners: [{ projectId: "first-owned", botId: "alpha" }, { projectId: "second-owned", botId: "alpha" }],
    });

    expect(botItem(result, "alpha").projectBadge).toMatchObject({
      primaryOwnedProjectId: "second-owned",
      label: "Second Owned",
      ownedProjectCount: 2,
      linkedProjectCount: 2,
      tooltip: "Owner: Second Owned, First Owned",
    });
  });

  it("groups rows by configured machine identity rather than project ownership", () => {
    const result = view({
      bots: [bot("alpha", { hostId: "host-a" })],
      threads: [
        thread("bot-root", { host: { id: "host-b", name: "Soji" } }),
        thread("remote-chat", { host: { id: "host-b", name: "Soji" } }),
        thread("unknown-chat", { host: null }),
      ],
      bindings: bind("alpha", ["bot-root"]),
      hosts: [{ id: "host-a", name: "Dahj" }, { id: "host-b", name: "Soji" }],
      group: "machine",
    });

    expect(result.groups.map((group) => [group.key, group.label])).toEqual([
      ["machine:host-a", "Dahj"],
      ["machine:host-b", "Soji"],
      ["machine:none", "No machine"],
    ]);
    expect(result.groups[0]!.items[0]).toMatchObject({ type: "bot", botId: "alpha" });
    expect(result.groups[1]!.items[0]).toMatchObject({ type: "chat" });
  });

  it("sorts mixed bots and chats by recent activity in recent mode", () => {
    const result = view({
      bots: [bot("alpha"), bot("beta")],
      threads: [
        thread("alpha-root", { createdAt: 10, updatedAt: 100, latestAttentionAt: 100 }),
        thread("beta-root", { createdAt: 11, updatedAt: 300, latestAttentionAt: 300 }),
        thread("chat", { createdAt: 12, updatedAt: 200, latestAttentionAt: 200 }),
      ],
      bindings: [...bind("alpha", ["alpha-root"]), ...bind("beta", ["beta-root"])],
      sort: "recent",
    });

    expect(itemKeys(result)).toEqual(["beta", "chat", "alpha"]);
  });

  it("keeps manual placements authoritative even when another sort mode is selected", () => {
    const alpha = bot("alpha", { threadOrder: ["manual-first", "active-second"] });
    const input = {
      bots: [alpha],
      threads: [
        thread("manual-first", { createdAt: 100, updatedAt: 10, latestAttentionAt: 10 }),
        thread("active-second", { createdAt: 90, updatedAt: 999, latestAttentionAt: 999 }),
      ],
      bindings: bind("alpha", ["manual-first", "active-second"]),
    } satisfies Partial<SidebarViewInput>;

    expect(botItem(view({ ...input, sort: "manual" }), "alpha").conversations.map(({ id }) => id)).toEqual(["manual-first", "active-second"]);
    expect(botItem(view({ ...input, sort: "recent" }), "alpha").conversations.map(({ id }) => id)).toEqual(["manual-first", "active-second"]);
  });

  it("sorts attention and active work before idle rows in active-first mode", () => {
    const result = view({
      bots: [bot("waiting-bot"), bot("running-bot"), bot("idle-bot")],
      threads: [
        thread("waiting", { createdAt: 10, updatedAt: 10, latestAttentionAt: 10, hasPendingInteraction: true }),
        thread("running", { createdAt: 11, updatedAt: 50, latestAttentionAt: 50, indicator: "runtime" }),
        thread("idle", { createdAt: 12, updatedAt: 999, latestAttentionAt: 999 }),
      ],
      bindings: [...bind("waiting-bot", ["waiting"]), ...bind("running-bot", ["running"]), ...bind("idle-bot", ["idle"])],
      sort: "active-first",
    });

    expect(itemKeys(result)).toEqual(["waiting-bot", "running-bot", "idle-bot"]);
  });

  it("keeps only the first four quiet unassigned chats recent and preserves older-chat compatibility", () => {
    const threads = [1, 2, 3, 4, 5, 6].map((index) => thread(`chat-${index}`, { createdAt: index, updatedAt: index, latestAttentionAt: index }));
    const first = view({ threads });
    const buckets = new Map(chatItems(first).map((item) => [item.conversation.id, item.recencyBucket]));
    expect([3, 4, 5, 6].map((index) => buckets.get(`chat-${index}`))).toEqual(["recent", "recent", "recent", "recent"]);
    expect([1, 2].map((index) => buckets.get(`chat-${index}`))).toEqual(["other", "other"]);

    const activeOlder = view({
      threads: [
        ...threads,
        thread("crew-child", { parentThreadId: "chat-1", createdAt: 7, updatedAt: 1, latestAttentionAt: 1, activity: { workflows: 0, backgroundAgents: 1, backgroundCommands: 0, planMode: 0 } }),
      ],
    });
    const activeBuckets = new Map(chatItems(activeOlder).map((item) => [item.conversation.id, item.recencyBucket]));
    expect(activeBuckets.get("chat-1")).toBe("recent");
    expect(activeBuckets.get("chat-2")).toBe("other");
  });

  it("hides completed bot conversations while keeping the active one visible without navigation reordering", () => {
    const input = {
      bots: [bot("alpha")],
      threads: [
        thread("done", { createdAt: 10, updatedAt: 10 }),
        thread("open", { createdAt: 20, updatedAt: 20 }),
      ],
      bindings: bind("alpha", ["done", "open"]),
      completions: [{ threadId: "done", completedAt: 1000 }],
    } satisfies Partial<SidebarViewInput>;

    expect(botItem(view(input), "alpha").conversations.map(({ id }) => id)).toEqual(["open"]);
    const active = view({ ...input, activeThreadId: "done" });
    expect(botItem(active, "alpha").conversations.map(({ id }) => id)).toEqual(["open", "done"]);
    expect(active.activePath).toEqual(["done"]);
  });

  it("falls back safely for malformed or unsupported persisted preferences", () => {
    expect(parseSidebarViewPreferences("not json")).toEqual(DEFAULT_SIDEBAR_VIEW_PREFERENCES);
    expect(parseSidebarViewPreferences({ filter: "bogus", group: "project", sort: "sideways" })).toEqual({
      filter: "all",
      group: "project",
      sort: "manual",
    });
    expect(parseSidebarViewPreferences({ version: 2, filter: "needs-you", group: "project", sort: "recent" })).toEqual(DEFAULT_SIDEBAR_VIEW_PREFERENCES);

    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
    const written = writeSidebarViewPreferences(storage, { group: "machine", sort: "recent" });
    expect(written).toEqual({ filter: "all", group: "machine", sort: "recent" });
    expect(values.has(SIDEBAR_VIEW_PREFERENCES_KEY)).toBe(true);
    expect(JSON.parse(values.get(SIDEBAR_VIEW_PREFERENCES_KEY)!)).toEqual({ version: 1, filter: "all", group: "machine", sort: "recent" });
    expect(readSidebarViewPreferences(storage)).toEqual(written);
    expect(writeSidebarViewPreferences(storage, { filter: "needs-you" })).toEqual({ filter: "needs-you", group: "machine", sort: "recent" });

    values.set(SIDEBAR_VIEW_PREFERENCES_KEY, "{\"filter\":\"needs-you\",\"group\":\"bad\",\"sort\":\"active-first\"}");
    expect(readSidebarViewPreferences(storage)).toEqual({ filter: "needs-you", group: "bots-chats", sort: "active-first" });
    expect(readSidebarViewPreferences({ getItem: () => { throw new Error("denied"); }, setItem: () => {} })).toEqual(DEFAULT_SIDEBAR_VIEW_PREFERENCES);
    expect(writeSidebarViewPreferences({ getItem: () => null, setItem: () => { throw new Error("full"); } }, { filter: "running" })).toEqual({ filter: "running", group: "bots-chats", sort: "manual" });
    expect(writeSidebarViewPreferences(null, { filter: "running" })).toEqual({ filter: "running", group: "bots-chats", sort: "manual" });
  });
});
