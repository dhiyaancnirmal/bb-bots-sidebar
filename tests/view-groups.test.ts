import { describe, expect, it } from "vitest";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import { applyOrder, buildGroupedView, DEFAULT_VIEW_PREFS, flipDeltas, orderGroupedView, parseViewPrefs, type GroupedView, type GroupedViewInput, type ViewGroupBy, type ViewPrefs } from "../lib/bot-view-groups";

function thread(id: string, patch: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id, projectId: "storefront", title: id, titleFallback: null, displayTitle: id, parentThreadId: null, createdAt: 1, updatedAt: 1,
    latestAttentionAt: patch.latestAttentionAt ?? patch.updatedAt ?? 0, isArchived: false, isHidden: false, isUnread: false, isPinned: false, pinnedAt: null, pinSortKey: null, hasPendingInteraction: false,
    indicator: "none", queuedWork: "none", activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    host: { id: "mac", name: "studio-mac" },
    ...patch,
  } as PluginSidebarThread;
}
const bot = (id: string, patch: Partial<BotMetadata> = {}) => ({ id, name: id, threadOrder: [], linkedProjectIds: [], hostId: "mac", ...patch }) as unknown as BotMetadata;
const projects = [{ id: "storefront", name: "storefront" }, { id: "docs", name: "docs-site" }, { id: "scratch", name: "scratch-notes" }, { id: "me", name: "Personal", isPersonal: true }];
const hosts = [{ id: "mac", name: "studio-mac" }, { id: "box", name: "build-box" }];
const waiting = { hasPendingInteraction: true } as const;
const failed = { isUnread: true, indicator: "unread-error" } as const;
const working = { indicator: "runtime" } as const;

function build(groupBy: ViewGroupBy, input: Partial<GroupedViewInput> & Pick<GroupedViewInput, "threads">, prefs: Partial<ViewPrefs> = {}): GroupedView {
  return buildGroupedView({ bots: [], bindings: [], projects, hosts, ...input, prefs: { ...DEFAULT_VIEW_PREFS, ...prefs, groupBy } });
}
const keys = (view: GroupedView) => view.groups.map((group) => group.key);
const ids = (group: { items: { key: string }[] }) => group.items.map((item) => item.key);
const strip = (view: GroupedView) => view.needsYou.map((item) => item.type === "bot" ? item.key : `thread:${item.thread.id}`);
const counts = (id: string, done = 0, stuck = 0) => [id, { botId: id, done, stuck, doneAt: done ? 100 : 0, stuckAt: stuck ? 100 : 0 }] as const;

// Orion has two segments: o-store, then its conversation o-docs (in docs). Lyra works only in docs. "loose" and "doc-chat" are unassigned chats.
const orion = bot("orion", { linkedProjectIds: ["storefront", "docs"] });
const lyra = bot("lyra", { linkedProjectIds: ["docs"] });
const threads = [
  thread("o-store", { updatedAt: 50 }),
  thread("o-store-child", { updatedAt: 60, parentThreadId: "o-store" }),
  thread("o-docs", { projectId: "docs", createdAt: 2, updatedAt: 40, ...waiting }),
  thread("l-docs", { projectId: "docs", updatedAt: 30 }),
  thread("loose", { updatedAt: 70 }),
  thread("doc-chat", { projectId: "docs", updatedAt: 10, ...failed }),
  thread("diary", { projectId: "me", updatedAt: 5 }),
];
const bindings = [{ threadId: "o-store", botId: "orion" }, { threadId: "o-docs", botId: "orion" }, { threadId: "l-docs", botId: "lyra" }];
const seat = { bots: [orion, lyra], bindings };

describe("view preferences", () => {
  it("falls back field by field, so a stored value from an older client never breaks the list", () => {
    expect(parseViewPrefs(null)).toEqual(DEFAULT_VIEW_PREFS);
    expect(parseViewPrefs({ groupBy: "galaxy", sort: "manual", showNeedsYou: "yes", showHidden: true })).toEqual({ ...DEFAULT_VIEW_PREFS, sort: "manual", showHidden: true });
  });
});

describe("Group by Agent", () => {
  it("is today's view: bots, then chats, no pinned group and nothing split by project", () => {
    const view = build("agent", { ...seat, threads });
    expect(view.agent.rows.map((row) => row.bot.id)).toEqual(["orion", "lyra"]);
    expect(view.agent.chats.map((chat) => chat.id)).toEqual(["loose", "doc-chat", "diary"]);
    expect(view.groups).toEqual([]);
    expect(view.pinned).toEqual([]);
  });
});

describe("hidden bots", () => {
  // Retired bots are hidden with visibility_set and have no live conversation; they showed under Personal.
  const retired = bot("retired", { hiddenUntilActivity: true });
  const all: ViewGroupBy[] = ["agent", "project", "machine", "status", "none"];

  it("leave a hidden bot with no live conversation out of every grouping", () => {
    for (const groupBy of all) {
      const view = build(groupBy, { bots: [orion, lyra, retired], bindings, threads });
      const listed = [...view.agent.rows.map((row) => row.bot.id), ...view.groups.flatMap((group) => group.items.flatMap((item) => item.type === "bot" ? [item.row.bot.id] : []))];
      expect(listed).not.toContain("retired");
    }
  });

  it("show a hidden bot again once it has a live conversation", () => {
    const view = build("agent", { bots: [orion, retired], bindings: [...bindings, { threadId: "loose", botId: "retired" }], threads });
    expect(view.agent.rows.map((row) => row.bot.id)).toContain("retired");
  });

  it("show a hidden bot when the view shows hidden items", () => {
    const view = build("project", { bots: [orion, retired], bindings, threads }, { showHidden: true });
    expect(view.groups.flatMap((group) => group.items.flatMap((item) => item.type === "bot" ? [item.row.bot.id] : []))).toContain("retired");
  });
});

describe("Group by Project", () => {
  it("lists one group per project with its bots and unassigned chats in one list, Personal last", () => {
    const view = build("project", { ...seat, threads });
    expect(keys(view)).toEqual(["project:storefront", "project:docs", "project:personal"]);
    const docs = view.groups[1]!;
    expect(ids(docs).sort()).toEqual(["bot:lyra", "bot:orion", "chat:doc-chat"]);
    expect(view.groups[2]!.items.map((item) => item.type === "chat" && item.thread.id)).toEqual(["diary"]);
  });

  it("shows a bot once, under its conversation's project, with every segment and subagent there", () => {
    const view = build("project", { ...seat, threads });
    const orionIn = (group: number) => view.groups[group]!.items.flatMap((item) => item.type === "bot" && item.row.bot.id === "orion" ? [item.row] : [])[0];
    expect(orionIn(0)).toBeUndefined();
    const docs = orionIn(1)!;
    expect(docs.primary?.id).toBe("o-docs");
    expect(docs.roots.map((t) => t.id)).toEqual(["o-docs"]);
    expect(docs.all.map((t) => t.id).sort()).toEqual(["o-docs", "o-store"]);
    expect(docs.background.map((t) => t.id)).toEqual(["o-store-child"]);
    expect(docs.status).toBe("waiting");
  });

  it("seats a subagent with the conversation it runs under, never in its own project", () => {
    const view = build("project", { ...seat, threads: [...threads, thread("o-docs-child", { projectId: "scratch", parentThreadId: "o-store", updatedAt: 90 })] });
    expect(keys(view)).not.toContain("project:scratch");
    const docs = view.groups[1]!.items.flatMap((item) => item.type === "bot" && item.row.bot.id === "orion" ? [item.row] : [])[0]!;
    expect(docs.background.map((t) => t.id).sort()).toEqual(["o-docs-child", "o-store-child"]);
    expect(view.groups.flatMap((group) => group.items).some((item) => item.type === "chat" && item.thread.id === "o-docs-child")).toBe(false);
  });

  it("a subagent alone never puts its bot in the subagent's project or machine", () => {
    // Lyra's conversation is in docs on the Mac; its subagent runs in scratch on the build box.
    const adopted = thread("adopted", { projectId: "scratch", parentThreadId: "l-docs", host: { id: "box", name: "build-box" }, ...working });
    const byProject = build("project", { ...seat, threads: [...threads, adopted] });
    expect(keys(byProject)).not.toContain("project:scratch");
    const docsLyra = byProject.groups.find((group) => group.key === "project:docs")!.items.find((item) => item.type === "bot" && item.row.bot.id === "lyra");
    expect(docsLyra?.type === "bot" && docsLyra.row.status).toBe("working");
    const byMachine = build("machine", { ...seat, threads: [...threads, adopted] });
    expect(keys(byMachine)).not.toContain("machine:box");
  });

  it("a shown subagent stays in its parent's tree and group, as a plain thread in flat lists", () => {
    const shown = thread("shown", { projectId: "scratch", parentThreadId: "o-docs", updatedAt: 99 });
    const visibleSubagents = new Set(["shown"]);
    const byProject = build("project", { ...seat, threads: [...threads, shown], visibleSubagents });
    expect(keys(byProject)).not.toContain("project:scratch");
    const docsOrion = byProject.groups[1]!.items.flatMap((item) => item.type === "bot" && item.row.bot.id === "orion" ? [item.row] : [])[0]!;
    expect(docsOrion.children.get("o-docs")?.map((t) => t.id)).toEqual(["shown"]);
    const flat = build("none", { ...seat, threads: [...threads, shown], visibleSubagents });
    const rows = flat.groups[0]!.items.flatMap((item) => item.type === "thread" ? [[item.thread.id, item.bot?.id ?? null]] : []);
    expect(rows[0]).toEqual(["shown", null]);
    expect(rows.map(([id]) => id)).not.toContain("o-store-child");
  });

  it("seats a bot with no conversations in its owned project, else a linked one, else Personal", () => {
    const owned = bot("owned", { linkedProjectIds: ["docs"] });
    const linked = bot("linked", { linkedProjectIds: ["storefront"] });
    const nowhere = bot("nowhere");
    const view = build("project", { bots: [owned, linked, nowhere], bindings: [], threads: [], projectOwners: [{ botId: "owned", projectId: "docs" }] as never });
    expect(Object.fromEntries(view.groups.map((group) => [group.key, ids(group)]))).toEqual({ "project:storefront": ["bot:linked"], "project:docs": ["bot:owned"], "project:personal": ["bot:nowhere"] });
  });

  it("moves groups BB hides out of the main list and returns them only for the Hidden reveal", () => {
    const withScratch = [...threads, thread("n1", { projectId: "scratch", updatedAt: 3 })];
    const view = build("project", { ...seat, threads: withScratch, hiddenGroups: ["project:scratch"] });
    expect(keys(view)).not.toContain("project:scratch");
    expect(view.hiddenGroups.map((group) => group.key)).toEqual(["project:scratch"]);
    expect(view.hiddenGroups[0]!.hidden).toBe(true);
  });

  it("names Personal from BB's personal project, so its threads are not an unnamed project", () => {
    const view = build("project", { ...seat, threads, personalProjectId: "me" });
    expect(view.groups.at(-1)).toMatchObject({ key: "project:personal", label: "Personal", id: null });
  });

  it("lists pinned conversations separately, keyed pins first", () => {
    const pins = [thread("p1", { isPinned: true, pinnedAt: 5 }), thread("p2", { isPinned: true, pinnedAt: 9, pinSortKey: "a" }), thread("p3", { isPinned: true, pinnedAt: 8 })];
    expect(build("project", { threads: pins }).pinned.map((item) => item.thread.id)).toEqual(["p2", "p3", "p1"]);
  });

  it("shows a pinned conversation once in the flat Status and None lists", () => {
    const mixed = [thread("pin", { isPinned: true, pinnedAt: 5 }), thread("plain")];
    for (const mode of ["status", "none"] as const) {
      const view = build(mode, { threads: mixed });
      expect(view.pinned.map((item) => item.thread.id)).toEqual(["pin"]);
      const listed = view.groups.flatMap((group) => group.items).map((item) => item.type === "chat" ? item.thread.id : item.type === "thread" ? item.thread.id : "");
      expect(listed).toEqual(["plain"]);
    }
  });
});

describe("Group by Machine", () => {
  it("groups by the thread's machine and keeps threads with no machine apart", () => {
    const view = build("machine", { ...seat, threads: [...threads, thread("remote", { host: { id: "box", name: "build-box" }, updatedAt: 20 }), thread("nowhere", { host: null, updatedAt: 2 })] });
    expect(keys(view)).toEqual(["machine:mac", "machine:box", "machine:none"]);
    expect(view.groups[1]).toMatchObject({ label: "build-box", id: "box" });
    expect(view.groups[2]).toMatchObject({ label: "No machine", id: null });
  });

  it("honours BB's hidden machines", () => {
    const view = build("machine", { threads: [thread("a"), thread("b", { host: { id: "box", name: "build-box" } })], hiddenGroups: ["machine:box"] });
    expect(keys(view)).toEqual(["machine:mac"]);
    expect(view.hiddenGroups.map((group) => group.key)).toEqual(["machine:box"]);
  });
});

describe("Group by Status", () => {
  it("splits conversations into Needs you (waiting before failed), Working and Idle", () => {
    const view = build("status", { ...seat, threads: [...threads, thread("busy", { ...working, updatedAt: 80 }), thread("done", { updatedAt: 1 })] });
    expect(view.groups.map((group) => [group.label, group.items.map((item) => item.type === "thread" && item.thread.id)])).toEqual([
      ["Needs you", ["o-docs", "doc-chat"]],
      ["Working", ["busy"]],
      ["Idle", ["loose", "l-docs", "diary", "done"]],
    ]);
  });

  it("carries the bot of each conversation so a row can show its avatar", () => {
    const view = build("status", { ...seat, threads });
    const row = view.groups[0]!.items[0]!;
    expect(row.type === "thread" && row.bot?.id).toBe("orion");
  });

  it("has no Needs you strip: the first group is that list", () => {
    expect(build("status", { ...seat, threads }).needsYou).toEqual([]);
  });
});

describe("Group by None", () => {
  it("is one flat list, newest activity first, with the bot on bot rows", () => {
    const view = build("none", { ...seat, threads });
    const rows = view.groups[0]!.items.flatMap((item) => item.type === "thread" ? [[item.thread.id, item.bot?.id ?? null]] : []);
    // o-store is an earlier segment of o-docs and o-store-child is a hidden subagent: neither lists.
    expect(rows).toEqual([["loose", null], ["o-docs", "orion"], ["l-docs", "lyra"], ["doc-chat", null], ["diary", null]]);
  });

  it("leaves completed conversations to the completed reveal", () => {
    const view = build("none", { ...seat, threads, completions: new Map([["l-docs", Date.now() + 1000]]) });
    expect(ids(view.groups[0]!)).not.toContain("thread:l-docs");
    expect(view.completed.map((item) => item.thread.id)).toEqual(["l-docs"]);
  });
});

describe("the Needs you strip", () => {
  it("lists red before orange, across projects, in every grouping but Status; a bot stands in for its own question", () => {
    for (const groupBy of ["agent", "project", "machine", "none"] as const) {
      expect(strip(build(groupBy, { ...seat, threads }))).toEqual(["thread:doc-chat", "bot:orion"]);
    }
  });

  it("is empty while nothing waits or failed, and when the Show toggle is off", () => {
    expect(build("project", { ...seat, threads: [thread("a")] }).needsYou).toEqual([]);
    expect(build("project", { ...seat, threads }, { showNeedsYou: false }).needsYou).toEqual([]);
  });

  it("counts a hidden subagent's question on its bot, though no list shows the subagent", () => {
    const asking = thread("asking", { parentThreadId: "o-store", ...waiting, updatedAt: 1 });
    const view = build("none", { ...seat, threads: [...threads, asking] });
    expect(strip(view)).toEqual(["thread:doc-chat", "bot:orion"]);
    const row = view.agent.rows.find((entry) => entry.bot.id === "orion")!;
    expect(row.counts).toEqual({ done: 0, questions: 2, stuck: 0 });
    // The strip opens the newest question first.
    expect(row.asking.map((entry) => entry.id)).toEqual(["o-docs", "asking"]);
    expect(ids(view.groups[0]!)).not.toContain("thread:asking");
    // Status has no strip: the question appears in its Needs you group, and in no other.
    const byStatus = build("status", { ...seat, threads: [...threads, asking] });
    expect(ids(byStatus.groups[0]!)).toEqual(["thread:o-docs", "thread:asking", "thread:doc-chat"]);
    expect(byStatus.groups.slice(1).flatMap(ids)).not.toContain("thread:asking");
  });

  it("carries green, orange and red on one bot: its raises, its own and its agents' questions, and its own failure", () => {
    const agentThreads = [
      thread("o-sub", { parentThreadId: "o-docs", ...waiting }),
      // An agent the board says orion leads: a top-level thread, otherwise a chat.
      thread("o-agent", { ...waiting }),
      thread("o-side", { ...failed }),
    ];
    const view = build("agent", {
      ...seat, bindings: [...bindings, { threadId: "o-side", botId: "orion" }], threads: [...threads, ...agentThreads],
      raiseCounts: new Map([counts("orion", 3, 1)]), agentLeads: new Map([["o-agent", "orion"]]),
    });
    expect(view.agent.rows.find((row) => row.bot.id === "orion")!.counts).toEqual({ done: 3, questions: 3, stuck: 2 });
    // The agent's question counts on its bot, not as a chat of its own in the strip; the chat list still shows it.
    expect(strip(view)).toEqual(["bot:orion", "thread:doc-chat"]);
    expect(view.agent.chats.map((chat) => chat.id)).toContain("o-agent");
  });

  it("keeps an agent's failure as its own row: red on a bot is only its stuck tasks and its own failure", () => {
    const view = build("agent", { ...seat, threads: [...threads, thread("o-sub", { parentThreadId: "o-docs", ...failed, updatedAt: 90 })] });
    expect(view.agent.rows.find((row) => row.bot.id === "orion")!.counts.stuck).toBe(0);
    expect(strip(view)).toEqual(["thread:o-sub", "thread:doc-chat", "bot:orion"]);
  });

  it("sorts bots red, then orange, then green, whatever their activity", () => {
    const red = bot("red"), orange = bot("orange"), green = bot("green");
    const view = build("agent", {
      bots: [green, orange, red],
      bindings: [{ threadId: "g", botId: "green" }, { threadId: "o", botId: "orange" }, { threadId: "r", botId: "red" }],
      threads: [thread("g", { updatedAt: 300 }), thread("o", { updatedAt: 200, ...waiting }), thread("r", { updatedAt: 100 })],
      raiseCounts: new Map([counts("green", 2), counts("red", 1, 1)]),
    });
    expect(strip(view)).toEqual(["bot:red", "bot:orange", "bot:green"]);
    expect(strip(orderGroupedView(view, "recent", null).view)).toEqual(["bot:red", "bot:orange", "bot:green"]);
    // A green alone still lifts its bot to the top of the bot list.
    expect(orderGroupedView(build("agent", { bots: [orange, green], bindings: [{ threadId: "g", botId: "green" }, { threadId: "o", botId: "orange" }],
      threads: [thread("g", { updatedAt: 5 }), thread("o", { updatedAt: 50 })], raiseCounts: new Map([counts("green", 1)]) }), "recent", null).view.agent.rows.map((row) => row.bot.id)).toEqual(["green", "orange"]);
  });

  it("leaves a bot out once its counts clear", () => {
    const view = build("agent", { ...seat, threads: threads.filter((entry) => entry.id !== "o-docs"), raiseCounts: new Map([counts("lyra", 0, 0)]) });
    expect(strip(view)).toEqual(["thread:doc-chat"]);
  });

  it("still lists a conversation that lives in a group BB hides", () => {
    const view = build("project", { threads: [thread("n1", { projectId: "scratch", ...waiting })], hiddenGroups: ["project:scratch"] });
    expect(strip(view)).toEqual(["thread:n1"]);
  });
});

describe("ordering", () => {
  const settle = (view: GroupedView, sort: "recent" | "manual" = "recent", held = null as Parameters<typeof orderGroupedView>[2]) => orderGroupedView(view, sort, held);

  it("puts the newest activity first in a group, and the group first among groups", () => {
    const view = build("project", { ...seat, threads });
    expect(keys(settle(view).view)).toEqual(["project:storefront", "project:docs", "project:personal"]);
    const later = build("project", { ...seat, threads: threads.map((t) => t.id === "doc-chat" ? { ...t, latestAttentionAt: 500 } : t) });
    const sorted = settle(later).view;
    expect(keys(sorted)[0]).toBe("project:docs");
    expect(ids(sorted.groups[0]!)[0]).toBe("chat:doc-chat");
  });

  it("keeps the source order under Manual", () => {
    const later = build("project", { ...seat, threads: threads.map((t) => t.id === "doc-chat" ? { ...t, latestAttentionAt: 500 } : t) });
    const sorted = settle(later, "manual").view;
    expect(keys(sorted)).toEqual(["project:storefront", "project:docs", "project:personal"]);
    expect(ids(sorted.groups[1]!)).toEqual(["bot:orion", "bot:lyra", "chat:doc-chat"]);
  });

  it("holds the previous order while frozen, yet shows live status", () => {
    const first = settle(build("project", { ...seat, threads }));
    const later = build("project", { ...seat, threads: threads.map((t) => t.id === "doc-chat" ? { ...t, latestAttentionAt: 500, indicator: "runtime" as const } : t) });
    const held = settle(later, "recent", first.snapshot).view;
    expect(keys(held)).toEqual(keys(first.view));
    expect(ids(held.groups[1]!)).toEqual(ids(first.view.groups[1]!));
    const live = settle(later).view;
    expect(keys(live)[0]).toBe("project:docs");
    // Frozen order, live content: the chat row carries the new thread object.
    const chat = held.groups[1]!.items.find((item) => item.key === "chat:doc-chat");
    expect(chat?.type === "chat" && chat.thread.indicator).toBe("runtime");
  });

  it("puts a conversation that appears while frozen first, without moving the others", () => {
    const first = settle(build("none", { ...seat, threads }));
    const grown = build("none", { ...seat, threads: [...threads, thread("fresh", { updatedAt: 1 })] });
    expect(ids(settle(grown, "recent", first.snapshot).view.groups[0]!)[0]).toBe("thread:fresh");
  });

  it("opens a bot on its newest segment, whatever order was stored", () => {
    const own = bot("a", { threadOrder: ["old", "new"] });
    const view = build("agent", { bots: [own], bindings: [{ threadId: "old", botId: "a" }, { threadId: "new", botId: "a" }], threads: [thread("old", { updatedAt: 9 }), thread("new", { createdAt: 5, updatedAt: 1 })] });
    for (const sort of ["recent", "manual"] as const) {
      const row = settle(view, sort).view.agent.rows[0]!;
      expect(row.roots.map((t) => t.id)).toEqual(["new"]);
      expect(row.primary?.id).toBe("new");
    }
  });

  it("counts an earlier segment's question on its bot in Needs you", () => {
    const view = build("none", { ...seat, threads: threads.map((t) => t.id === "o-store" ? { ...t, ...waiting } : t) });
    expect(strip(view)).toContain("bot:orion");
    expect(view.agent.rows.find((row) => row.bot.id === "orion")!.asking.map((entry) => entry.id)).toContain("o-store");
    expect(ids(view.groups[0]!)).not.toContain("thread:o-store");
  });

  it("raises a bot when one of its conversations settles, and not before", () => {
    const own = [bot("a"), bot("b")];
    const pair = (aAt: number) => [thread("ta", { updatedAt: aAt }), thread("tb", { updatedAt: 5 })];
    const link = [{ threadId: "ta", botId: "a" }, { threadId: "tb", botId: "b" }];
    expect(settle(build("agent", { bots: own, bindings: link, threads: pair(1) })).view.agent.rows.map((row) => row.bot.id)).toEqual(["b", "a"]);
    expect(settle(build("agent", { bots: own, bindings: link, threads: pair(9) })).view.agent.rows.map((row) => row.bot.id)).toEqual(["a", "b"]);
  });
});

describe("what counts as activity", () => {
  it("is when a conversation finished, failed or asked, so viewing one never lifts it", () => {
    const own = [bot("a"), bot("b")];
    const link = [{ threadId: "ta", botId: "a" }, { threadId: "tb", botId: "b" }];
    // `ta` was only viewed: updatedAt is newest, attention is old. `tb` finished more recently.
    const view = build("agent", { bots: own, bindings: link, threads: [thread("ta", { updatedAt: 900, latestAttentionAt: 10 }), thread("tb", { updatedAt: 50, latestAttentionAt: 50 })] });
    expect(orderGroupedView(view, "recent", null).view.agent.rows.map((row) => row.bot.id)).toEqual(["b", "a"]);
  });

  it("counts a conversation that has not settled yet from its creation", () => {
    const view = build("none", { threads: [thread("old", { updatedAt: 5, latestAttentionAt: 5, createdAt: 5 }), thread("new", { updatedAt: 6, latestAttentionAt: 0, createdAt: 40 })] });
    expect(orderGroupedView(view, "recent", null).view.groups[0]!.items.map((item) => item.key)).toEqual(["thread:new", "thread:old"]);
  });
});

describe("order helpers", () => {
  it("applyOrder keeps the held order for known keys and leads with unknown ones", () => {
    expect(applyOrder(["c", "a", "x", "b"], (key) => key, ["a", "b", "c"])).toEqual(["x", "a", "b", "c"]);
    expect(applyOrder(["c", "a"], (key) => key, undefined)).toEqual(["c", "a"]);
  });

  it("flipDeltas reports only rows that moved, as the offset to animate from", () => {
    const deltas = flipDeltas(new Map([["a", 0], ["b", 30], ["c", 60]]), new Map([["a", 30], ["b", 0], ["c", 60], ["d", 90]]));
    expect([...deltas]).toEqual([["a", -30], ["b", 30]]);
  });
});
