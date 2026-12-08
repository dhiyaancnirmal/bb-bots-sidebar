// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type BotSection, type ProjectOwner } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null };
const lyra: BotMetadata = { ...bot, id: "lyra", name: "Lyra", role: "Release manager", mainThreadId: null };
const rows = [
  thread("o1", 300, { title: "Plan the empty state" }),
  thread("o1-child", 250, { title: "Fork the plan", parentThreadId: "o1", sourceThreadId: "o1" }),
  thread("o2", 200, { title: "Tidy the settings page" }),
  thread("l1", 100, { title: "Draft release notes", isUnread: true }),
  thread("l1-child", 90, { title: "Release worker", parentThreadId: "l1" }),
  thread("loose", 50, { title: "Loose chat" }),
];
const bindings = [{ botId: "orion", threadId: "o1" }, { botId: "orion", threadId: "o2" }, { botId: "lyra", threadId: "l1" }];

async function mount(options: {
  compact?: boolean;
  activeThreadId?: string | null;
  bots?: BotMetadata[];
  sections?: BotSection[];
  threads?: PluginSidebarThread[];
  bindings?: { botId: string; threadId: string }[];
  projectOwners?: ProjectOwner[];
  visibleSubagentIds?: string[];
  rpc?: Record<string, (raw: unknown) => unknown>;
} = {}) {
  const onNavigate = vi.fn();
  let created: BotMetadata | null = null;
  const baseBots = options.bots ?? [orion, lyra];
  const currentBots = () => [...baseBots, ...(created ? [created] : [])];
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: options.activeThreadId ?? null, activeProjectId: "project", isCompactViewport: options.compact ?? false, onNavigate, experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: options.threads ?? rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: currentBots(), hosts: [{ id: "host", name: "Local", connected: true }], sections: options.sections ?? [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: options.bindings ?? bindings, warnings: [], personalProjectId, projectOwners: options.projectOwners ?? [], visibleSubagentIds: options.visibleSubagentIds ?? [] }),
      bot_prepare: (raw: unknown) => currentBots().find((entry) => entry.id === rpcContract.bot_prepare.input.parse(raw).botId) ?? orion,
      bot_create: (raw: unknown) => {
        const input = rpcContract.bot_create.input.parse(raw);
        created = { ...bot, id: "created", name: input.name, role: input.role, hostId: input.hostId, avatar: input.avatar, sectionId: input.sectionId, linkedProjectIds: input.linkedProjectIds, soul: input.soul, memory: input.memory ?? "", settings: input.settings ?? {}, mainThreadId: null, updatedAt: 2 };
        return created;
      },
      section_create: (raw: unknown) => ({ id: "created-section", name: rpcContract.section_create.input.parse(raw).name, order: 0 }),
      conversation_create: () => ({ threadId: "created" }),
      ...options.rpc,
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return { slot, onNavigate };
}

async function mountWithCompletions(completions: { threadId: string; completedAt: number }[], calls: unknown[], activeThreadId: string | null = null) {
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [], completions }),
      conversation_complete: (raw: unknown) => { const input = rpcContract.conversation_complete.input.parse(raw); calls.push(input); return { ok: true as const, threadIds: [input.threadId] }; },
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

it("registers only BB's Home thread list, and the Team panel as its only nav panel", () => {
  expect(app.threadLists.map((registration) => registration.id)).toEqual(["bot-projects"]);
  expect(app.navPanels.map((panel) => [panel.id, panel.path])).toEqual([["team", "team"]]);
});

it("keeps a project draft open when a slow bot launch finishes behind it", async () => {
  const empty: BotMetadata = { ...lyra, id: "empty", name: "Empty", role: "Researcher" };
  let release = () => {};
  const { slot } = await mount({ bots: [empty], rpc: { bot_prepare: () => new Promise((resolve) => { release = () => resolve(empty); }) } });
  fireEvent.click(slot.getByRole("button", { name: /^Empty, Researcher/ }));
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_prepare")).toBe(true));
  fireEvent.click(within(slot.container.querySelector(".ob-view-row") as HTMLElement).getByRole("button", { name: "New project" }));
  const name = within(await slot.findByRole("dialog", { name: "Create project" })).getByRole("textbox", { name: /name/i });
  fireEvent.change(name, { target: { value: "Draft project" } });
  release();
  await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "bots_list").length).toBeGreaterThan(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(slot.queryByRole("dialog", { name: /New conversation/ })).toBeNull();
  expect((within(slot.getByRole("dialog", { name: "Create project" })).getByRole("textbox", { name: /name/i }) as HTMLInputElement).value).toBe("Draft project");
});

it("has no New bot or New thread row above the lists, and the Bots header plus opens Create bot with no menu in between", async () => {
  const { slot } = await mount();
  const nav = slot.getByRole("navigation", { name: "Bots and threads" });
  expect(slot.queryByRole("button", { name: "New thread" })).toBeNull();
  expect(nav.querySelector(".ob-new-bot")).toBeNull();
  expect(nav.firstElementChild?.className).not.toContain("ob-new-bot");
  const plus = slot.getByRole("button", { name: "New bot" });
  expect(plus.closest(".ob-section-head")?.textContent).toContain("Bots");
  expect(plus.getAttribute("aria-haspopup")).toBeNull();
  fireEvent.click(plus);
  expect(await slot.findByRole("dialog", { name: "Create bot" })).toBeTruthy();
  expect(slot.queryByRole("menu")).toBeNull();
});

it("opens the first-message composer for a bot with no conversation instead of an empty inline list", async () => {
  const empty: BotMetadata = { ...lyra, id: "empty", name: "Empty", role: "Researcher" };
  const { slot } = await mount({ bots: [empty] });
  fireEvent.click(slot.getByRole("button", { name: /^Empty, Researcher/ }));
  // A member of the project, so its first chat starts there rather than in Personal.
  await slot.findByRole("dialog", { name: "New conversation in project" });
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(slot.queryByText("No conversations yet.")).toBeNull();
  expect(slot.queryByRole("button", { name: "New conversation with Empty" })).toBeNull();
  expect(slot.queryByRole("button", { name: /Empty’s conversations/ })).toBeNull();
});

it("keeps bots collapsed by default and shows a chevron only for a bot with threads under its conversation", async () => {
  const { slot } = await mount();
  const toggle = slot.getByRole("button", { name: "Show Orion’s threads" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(slot.getByRole("button", { name: "Show Lyra’s threads" })).toBeTruthy();
  expect(slot.queryByText("Fork the plan")).toBeNull();
  expect(slot.queryByText("Release worker")).toBeNull();
  const row = slot.getByRole("button", { name: /^Orion, Frontend designer/ });
  expect(row.parentElement?.classList.contains("agent-row-top")).toBe(true);
  expect(toggle.parentElement).toBe(row.parentElement);
  expect(toggle.classList.contains("agent-row-toggle")).toBe(true);
  cleanup();
  const single = await mount({ threads: [thread("solo", 10, { title: "Only conversation" })], bindings: [{ botId: "orion", threadId: "solo" }], bots: [orion] });
  expect(single.slot.queryByRole("button", { name: "Show Orion’s threads" })).toBeNull();
});

it("expands the threads under a bot's one conversation, never its earlier segments", async () => {
  const { slot } = await mount();
  const before = slot.inspection.navigateCalls.length;
  fireEvent.click(slot.getByRole("button", { name: "Show Orion’s threads" }));
  expect(slot.inspection.navigateCalls).toHaveLength(before);
  expect(slot.getByRole("button", { name: "Hide Orion’s threads" }).getAttribute("aria-expanded")).toBe("true");
  const list = slot.getByRole("list", { name: "Threads under Orion" });
  // o2 is an earlier segment of o1: it shows above o1's first message, not as a row.
  expect(within(list).queryByText("Tidy the settings page")).toBeNull();
  expect(within(list).queryByText("Plan the empty state")).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: /^Fork the plan/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o1-child" });
  fireEvent.click(slot.getByRole("button", { name: "Hide Orion’s threads" }));
  expect(slot.queryByText("Fork the plan")).toBeNull();
});

it("lists a later thread that joined the bot without a harness switch under it, not as its conversation", async () => {
  // o2 predates the cutover, so it is the conversation; o1 came later (an owned-project default or a BB handoff).
  const list = () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [], segmentsSince: 250 });
  const { slot } = await mount({ rpc: { bots_list: list } });
  fireEvent.click(slot.getByRole("button", { name: /^Orion, Frontend designer/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o2" });
  fireEvent.click(slot.getByRole("button", { name: "Show Orion’s threads" }));
  const threads = slot.getByRole("list", { name: "Threads under Orion" });
  fireEvent.click(within(threads).getByRole("button", { name: /^Plan the empty state/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o1" });
});

it("shows a bot's subagents only as background activity on its row, and opens them from the expanded list", async () => {
  const working = rows.map((row) => row.id === "l1-child" ? { ...row, indicator: "runtime" as const } : row);
  const calls: unknown[] = [];
  const { slot } = await mount({ threads: working, rpc: { subagent_visibility_set: (raw) => { calls.push(rpcContract.subagent_visibility_set.input.parse(raw)); return { ok: true }; } } });
  const lyraRow = slot.getByRole("button", { name: /^Lyra, Release manager/ });
  expect(lyraRow.textContent).toContain("1 running in background");
  // Not a chat, and not one of Lyra's threads.
  expect(slot.queryByText("Release worker")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Show Lyra’s threads" }));
  const list = slot.getByRole("list", { name: "Threads under Lyra" });
  expect(within(list).queryByRole("button", { name: /Release worker/ })).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: "1 background thread" }));
  const worker = within(list).getByRole("button", { name: /Release worker/ });
  fireEvent.contextMenu(worker);
  fireEvent.click(await slot.findByRole("menuitem", { name: "Show in sidebar" }));
  await waitFor(() => expect(calls).toEqual([{ threadId: "l1-child", visible: true }]));
  fireEvent.click(await within(list).findByRole("button", { name: /Release worker/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "l1-child" });
});

it("lists a subagent shown in the sidebar under the conversation as a plain thread that can be hidden again", async () => {
  const { slot } = await mount({ visibleSubagentIds: ["l1-child"], activeThreadId: "l1-child" });
  fireEvent.click(slot.getByRole("button", { name: "Show Lyra’s threads" }));
  const list = slot.getByRole("list", { name: "Threads under Lyra" });
  const worker = within(list).getByRole("button", { name: /^Release worker/ });
  expect(within(list).queryByRole("button", { name: /background thread/ })).toBeNull();
  fireEvent.contextMenu(worker);
  expect(await slot.findByRole("menuitem", { name: "Hide from sidebar" })).toBeTruthy();
  expect(slot.queryByRole("menuitem", { name: "Complete" })).toBeNull();
  // Viewing the subagent selects its bot.
  expect(slot.getByRole("button", { name: /^Lyra, Release manager/ }).getAttribute("aria-pressed")).toBe("true");
});

it("offers Reopen, not Complete, for a completed thread under the conversation that stays listed because it is viewed", async () => {
  const calls: unknown[] = [];
  const mounted = await mountWithCompletions([{ threadId: "o1-child", completedAt: Date.now() + 1000 }], calls, "o1-child");
  fireEvent.click(mounted.getByRole("button", { name: "Show Orion’s threads" }));
  const list = mounted.getByRole("list", { name: "Threads under Orion" });
  fireEvent.contextMenu(within(list).getByRole("button", { name: /^Fork the plan/ }));
  fireEvent.click(await mounted.findByRole("menuitem", { name: "Reopen" }));
  expect(mounted.queryByRole("menuitem", { name: "Complete" })).toBeNull();
  await waitFor(() => expect(calls).toEqual([{ threadId: "o1-child", completed: false }]));
});

it("reveals nested threads of a deep tree and the viewed one's ancestors", async () => {
  const nested = [...rows, thread("o1-grand", 240, { title: "Fix the retry case", parentThreadId: "o1-child" })];
  const { slot } = await mount({ threads: nested, activeThreadId: "o1-grand" });
  fireEvent.click(slot.getByRole("button", { name: "Show Orion’s threads" }));
  const list = slot.getByRole("list", { name: "Threads under Orion" });
  expect(within(list).getByRole("button", { name: /^Fork the plan/ })).toBeTruthy();
  expect(within(list).getByRole("button", { name: /^Fix the retry case/ }).getAttribute("aria-current")).toBe("page");
});

it("does not auto-expand for an active or working thread under the conversation", async () => {
  const working = rows.map((item) => item.id === "o1-child" ? { ...item, indicator: "runtime" as const } : item);
  const { slot } = await mount({ activeThreadId: "o1-child", threads: working });
  expect(slot.getByRole("button", { name: "Show Orion’s threads" }).getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText("Fork the plan")).toBeNull();
});

it("opens a bot's primary thread from its row and a chat from its own row", async () => {
  const { slot, onNavigate } = await mount();
  fireEvent.click(slot.getByRole("button", { name: /^Orion, Frontend designer/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o1" });
  fireEvent.click(slot.getByRole("button", { name: /^Loose chat/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "loose" });
  expect(onNavigate).toHaveBeenCalledTimes(2);
});

it("keeps generated thread titles out of bot subtitles and uses owned project names", async () => {
  const { slot } = await mount({ projectOwners: [{ projectId: "project", botId: "lyra" }] });
  const orionPreview = slot.getByRole("button", { name: /^Orion, Frontend designer/ }).querySelector(".agent-row-preview");
  const lyraPreview = slot.getByRole("button", { name: /^Lyra, Release manager/ }).querySelector(".agent-row-preview");
  expect(orionPreview?.textContent).toBe("");
  expect(lyraPreview?.textContent).toBe("Synthetic");
  expect(orionPreview?.textContent).not.toBe("Plan the empty state");
  expect(lyraPreview?.textContent).not.toBe("Draft release notes");
});

it("has no New conversation in the bot context menu: a bot has one conversation", async () => {
  const { slot } = await mount();
  fireEvent.contextMenu(slot.getByText("Orion"));
  await slot.findByRole("menuitem", { name: "Edit bot…" });
  expect(slot.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "Pin bot", "Mark as unread", "Edit bot…", "Memory & journal…", "Add / manage projects…",
    "Branch conversation", "Pause bot", "Pause routines", "Pause every bot", "Copy bot ID", "Copy conversation ID", "Duplicate bot", "Delete bot…",
  ]);
  expect(slot.queryByRole("menuitem", { name: /New conversation/ })).toBeNull();
});

it("opens the first-message composer immediately after creating a bot", async () => {
  const { slot } = await mount();
  fireEvent.click(slot.getByRole("button", { name: "New bot" }));
  const editor = await slot.findByRole("dialog", { name: "Create bot" });
  fireEvent.change(within(editor).getByLabelText("Bot name"), { target: { value: "Nova" } });
  fireEvent.click(within(editor).getByRole("button", { name: "Create bot" }));
  await slot.findByRole("dialog", { name: "New conversation" });
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_create" && (call.input as { name?: string }).name === "Nova")).toBe(true);
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_prepare" && (call.input as { botId?: string }).botId === "created")).toBe(true);
});

const chatThreads = [
  ...rows,
  thread("chat-parent", 75, { title: "Orchestrator", projectId: "project" }),
  thread("chat-worker-cross", 74, { title: "Cross project worker", projectId: "other-project", parentThreadId: "chat-parent" }),
  thread("chat-worker-same", 73, { title: "Same project worker", projectId: "project", parentThreadId: "chat-parent" }),
  thread("chat-grandchild", 72, { title: "Nested worker", projectId: "project", parentThreadId: "chat-worker-cross" }),
];

it("shows and expands a real disclosure for same-project and cross-project chat children", async () => {
  const { slot } = await mount({ threads: chatThreads });
  const disclosure = slot.getByRole("button", { name: "Show 2 child conversations for Orchestrator" });
  expect(disclosure.className).toContain("ob-chat-disclosure");
  expect(disclosure.querySelector("svg")).toBeTruthy();
  const before = slot.inspection.navigateCalls.length;
  fireEvent.click(disclosure);
  expect(slot.inspection.navigateCalls).toHaveLength(before);
  expect(slot.getByRole("button", { name: /^Cross project worker/ })).toBeTruthy();
  expect(slot.getByRole("button", { name: /^Same project worker/ })).toBeTruthy();
  expect(slot.queryByText("Nested worker")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Show 1 child conversation for Cross project worker" }));
  expect(slot.getByRole("button", { name: /^Nested worker/ })).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: /^Cross project worker/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "chat-worker-cross" });
});

it("reveals the active chat child's ancestor path", async () => {
  const { slot } = await mount({ threads: chatThreads, activeThreadId: "chat-grandchild" });
  expect(slot.getByRole("button", { name: "Hide 2 child conversations for Orchestrator" }).getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByRole("button", { name: "Hide 1 child conversation for Cross project worker" }).getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByRole("button", { name: /^Nested worker/ }).getAttribute("aria-current")).toBe("page");
});

it("creates a section and a project from the View row's buttons", async () => {
  const { slot } = await mount();
  const row = slot.container.querySelector(".ob-view-row") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "New project" }));
  expect(await slot.findByRole("dialog", { name: "Create project" })).toBeTruthy();
  fireEvent.keyDown(slot.getByRole("dialog", { name: "Create project" }), { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("dialog", { name: "Create project" })).toBeNull());
  fireEvent.click(within(row).getByRole("button", { name: "New section" }));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByRole("textbox", { name: "New section name" })));
  fireEvent.change(slot.getByRole("textbox", { name: "New section name" }), { target: { value: "Operations" } });
  fireEvent.click(slot.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "section_create" && (call.input as { name?: string }).name === "Operations")).toBe(true));
});

it("keeps explicitly sectioned bots under their custom section", async () => {
  const sections: BotSection[] = [{ id: "release", name: "Release", order: 0 }];
  const { slot } = await mount({ bots: [orion, { ...lyra, sectionId: "release" }], sections });
  expect(slot.getByRole("button", { name: /^Orion, Frontend designer/ })).toBeTruthy();
  const release = slot.getByRole("region", { name: "Release" });
  expect(within(release).getByRole("button", { name: /^Lyra, Release manager/ })).toBeTruthy();
  expect(within(release).queryByRole("button", { name: /^Orion, Frontend designer/ })).toBeNull();
});

it("draws OpenBot's row anatomy: avatar, name, role badge, clean subtitle, unread status", async () => {
  const { slot } = await mount({ projectOwners: [{ projectId: "project", botId: "lyra" }] });
  const row = slot.getByRole("button", { name: /^Lyra, Release manager/ });
  expect(row.querySelector(".agent-row-avatar .bot-avatar")).toBeTruthy();
  expect(row.querySelector(".agent-row-title strong")?.textContent).toBe("Lyra");
  const badge = row.querySelector(".agent-role-badge");
  expect(badge?.outerHTML).toBe('<span class="agent-role-badge" title="Release manager"><span dir="auto">Release manager</span></span>');
  expect(badge?.previousElementSibling?.className).toBe("agent-row-name");
  expect(row.querySelector(".agent-row-preview")?.textContent).toBe("Synthetic");
  expect(row.querySelector(".agent-row-agent-status")?.getAttribute("data-state")).toBe("unread");
  expect(slot.getByRole("button", { name: /^Orion, Frontend designer/ }).querySelector(".agent-row-agent-status")).toBeNull();
});

it("draws no role badge for a bot without a role", async () => {
  const { slot } = await mount({ bots: [{ ...orion, role: "" }, lyra] });
  expect(slot.getByText("Orion").closest(".agent-row")?.querySelector(".agent-role-badge")).toBeNull();
  expect(slot.getByText("Lyra").closest(".agent-row")?.querySelector(".agent-role-badge")).toBeTruthy();
});

it("offers Edit bot from the row's context menu without changing anything", async () => {
  const { slot } = await mount();
  fireEvent.contextMenu(slot.getByText("Orion"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit bot…" }));
  await slot.findByRole("dialog", { name: "Edit bot" });
  expect(slot.inspection.rpcCalls.every((call) => ["bots_list", "bot_prepare", "workflow_runs", "thread_last_messages"].includes(call.method))).toBe(true);
});

const media = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches, media: query, addEventListener() {}, removeEventListener() {} }));

it("uses OpenBot's phone row metrics only on a phone-width screen", async () => {
  media(true);
  const phone = await mount({ compact: true });
  expect(phone.slot.container.querySelector(".ob")?.hasAttribute("data-compact")).toBe(true);
  cleanup();
  media(false);
  const tablet = await mount({ compact: true });
  expect(tablet.slot.container.querySelector(".ob")?.hasAttribute("data-compact")).toBe(false);
  vi.unstubAllGlobals();
});

it("explains an empty bot list", async () => {
  const { slot } = await (async () => {
    const onNavigate = vi.fn();
    const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate, experimental_scrollElement: document.body }, {
      sidebarThreads: { projects: [], threads: [thread("loose", 1, { title: "Loose chat" })] },
      rpc: { bots_list: () => rpcContract.bots_list.output.parse({ bots: [], hosts: [], sections: [], projects: [], threadBindings: [], warnings: [], personalProjectId }) },
    });
    await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
    return { slot };
  })();
  expect(slot.getByText(/No bots yet/)).toBeTruthy();
  expect(slot.getByRole("button", { name: /Loose chat/ })).toBeTruthy();
});

it("shows an idle bot's last message as its subtitle, and what it is doing while it works", async () => {
  const working = rows.map((row) => row.id === "l1" ? { ...row, indicator: "runtime" as const } : row);
  const { slot } = await mount({ threads: working, rpc: { thread_last_messages: () => [{ threadId: "o1", text: "Shipped the empty state." }, { threadId: "l1", text: "Old reply" }] } });
  const orionRow = slot.getByRole("button", { name: /^Orion, Frontend designer/ });
  await waitFor(() => expect(orionRow.querySelector(".agent-row-preview")?.textContent).toBe("Shipped the empty state."));
  expect(orionRow.getAttribute("aria-label")).toBe("Orion, Frontend designer. Shipped the empty state.");
  expect(slot.getByRole("button", { name: /^Lyra, Release manager/ }).querySelector(".agent-row-preview")?.textContent).toBe("Working…");
  // Only idle conversations are read; a working one says what it is doing instead.
  const asked = slot.inspection.rpcCalls.filter((call) => call.method === "thread_last_messages").flatMap((call) => (call.input as { threads: { threadId: string }[] }).threads.map((entry) => entry.threadId));
  expect(asked).toContain("o1");
  expect(asked).not.toContain("l1");
});

it("lists a completed thread under the conversation while View shows completed, with Reopen", async () => {
  const calls: unknown[] = [];
  const mounted = await mountWithCompletions([{ threadId: "o1-child", completedAt: Date.now() + 1000 }], calls);
  fireEvent.click(mounted.getByRole("button", { name: "Show Orion’s threads" }));
  const list = mounted.getByRole("list", { name: "Threads under Orion" });
  fireEvent.contextMenu(within(list).getByRole("button", { name: /^Fork the plan/ }));
  expect(await mounted.findByRole("menuitem", { name: "Reopen" })).toBeTruthy();
});
