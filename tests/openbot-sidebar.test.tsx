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
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: options.activeThreadId ?? null, activeProjectId: "project", isCompactViewport: options.compact ?? false, onNavigate, searchQuery: "" }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: options.threads ?? rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: currentBots(), hosts: [{ id: "host", name: "Local", connected: true }], sections: options.sections ?? [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: options.bindings ?? bindings, warnings: [], personalProjectId, projectOwners: options.projectOwners ?? [], visibleSubagentIds: options.visibleSubagentIds ?? [] }),
      ...options.rpc,
      bot_prepare: (raw: unknown) => currentBots().find((entry) => entry.id === rpcContract.bot_prepare.input.parse(raw).botId) ?? orion,
      bot_create: (raw: unknown) => {
        const input = rpcContract.bot_create.input.parse(raw);
        created = { ...bot, id: "created", name: input.name, role: input.role, hostId: input.hostId, avatar: input.avatar, sectionId: input.sectionId, linkedProjectIds: input.linkedProjectIds, soul: input.soul, memory: input.memory ?? "", settings: input.settings ?? {}, mainThreadId: null, updatedAt: 2 };
        return created;
      },
      section_create: (raw: unknown) => ({ id: "created-section", name: rpcContract.section_create.input.parse(raw).name, order: 0 }),
      conversation_create: () => ({ threadId: "created" }),
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return { slot, onNavigate };
}

async function mountWithCompletions(completions: { threadId: string; completedAt: number }[], calls: unknown[], activeThreadId: string | null = null) {
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), searchQuery: "" }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [], completions }),
      conversation_complete: (raw: unknown) => { const input = rpcContract.conversation_complete.input.parse(raw); calls.push(input); return { ok: true as const, threadIds: [input.threadId] }; },
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

it("registers only BB's Home thread list, with no Bots nav panel", () => {
  expect(app.threadLists.map((registration) => registration.id)).toEqual(["bot-projects"]);
  expect(app.navPanels).toEqual([]);
});

it("has no New bot or New thread row above the lists, and creates a bot from the Bots header plus", async () => {
  const { slot } = await mount();
  const nav = slot.getByRole("navigation", { name: "Bots and threads" });
  expect(slot.queryByRole("button", { name: "New bot" })).toBeNull();
  expect(slot.queryByRole("button", { name: "New thread" })).toBeNull();
  expect(nav.querySelector(".ob-new-bot")).toBeNull();
  expect(nav.firstElementChild?.className).not.toContain("ob-new-bot");
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Bot" }));
  expect(await slot.findByRole("dialog", { name: "Create bot" })).toBeTruthy();
});

it("opens the first-message composer for a bot with no conversation instead of an empty inline list", async () => {
  const empty: BotMetadata = { ...lyra, id: "empty", name: "Empty", role: "Researcher" };
  const { slot } = await mount({ bots: [empty] });
  fireEvent.click(slot.getByRole("button", { name: /^Empty, Researcher/ }));
  await slot.findByRole("dialog", { name: "New conversation" });
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(slot.queryByText("No conversations yet.")).toBeNull();
  expect(slot.queryByRole("button", { name: "New conversation with Empty" })).toBeNull();
  expect(slot.queryByRole("button", { name: /Empty’s conversations/ })).toBeNull();
});

it("keeps bots collapsed by default and shows a chevron for every bot that has conversations", async () => {
  const { slot } = await mount();
  const toggle = slot.getByRole("button", { name: "Show Orion’s conversations" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(slot.getByRole("button", { name: "Show Lyra’s conversations" })).toBeTruthy();
  expect(slot.queryByText("Tidy the settings page")).toBeNull();
  expect(slot.queryByText("Plan the empty state")).toBeNull();
  expect(slot.queryByText("Release worker")).toBeNull();
  const row = slot.getByRole("button", { name: /^Orion, Frontend designer/ });
  expect(row.parentElement?.classList.contains("agent-row-top")).toBe(true);
  expect(toggle.parentElement).toBe(row.parentElement);
  expect(toggle.classList.contains("agent-row-toggle")).toBe(true);
  expect(toggle.classList.contains("agent-row-new")).toBe(false);
});

it("expands every conversation of a bot as a tree from the explicit chevron, children closed", async () => {
  const { slot } = await mount();
  const before = slot.inspection.navigateCalls.length;
  fireEvent.click(slot.getByRole("button", { name: "Show Orion’s conversations" }));
  expect(slot.inspection.navigateCalls).toHaveLength(before);
  expect(slot.getByRole("button", { name: "Hide Orion’s conversations" }).getAttribute("aria-expanded")).toBe("true");
  const list = slot.getByRole("list", { name: "Orion’s conversations" });
  expect(within(list).getByRole("button", { name: /^Plan the empty state/ })).toBeTruthy();
  expect(within(list).getByRole("button", { name: /^Tidy the settings page/ })).toBeTruthy();
  expect(within(list).queryByText("Fork the plan")).toBeNull();
  const disclosure = within(list).getByRole("button", { name: /^Show 1 child conversation for Plan the empty state/ });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(list.querySelectorAll(".ob-thread-disclosure-slot")).toHaveLength(1);
  fireEvent.click(disclosure);
  expect(within(list).getByRole("button", { name: /^Fork the plan/ })).toBeTruthy();
  fireEvent.click(within(list).getByRole("button", { name: /^Tidy the settings page/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o2" });
  fireEvent.click(slot.getByRole("button", { name: "Hide Orion’s conversations" }));
  expect(slot.queryByText("Tidy the settings page")).toBeNull();
});

it("shows a bot's subagents only as background activity on its row, and opens them from the expanded list", async () => {
  const working = rows.map((row) => row.id === "l1-child" ? { ...row, indicator: "runtime" as const } : row);
  const calls: unknown[] = [];
  const { slot } = await mount({ threads: working, rpc: { subagent_visibility_set: (raw) => { calls.push(rpcContract.subagent_visibility_set.input.parse(raw)); return { ok: true }; } } });
  const lyraRow = slot.getByRole("button", { name: /^Lyra, Release manager/ });
  expect(lyraRow.textContent).toContain("1 background thread");
  // Not a chat, and not one of Lyra's conversations.
  expect(slot.queryByText("Release worker")).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Show Lyra’s conversations" }));
  const list = slot.getByRole("list", { name: "Lyra’s conversations" });
  expect(within(list).queryByRole("button", { name: /Release worker/ })).toBeNull();
  expect(within(list).queryByRole("button", { name: /child conversation/ })).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: "1 background thread, 1 running" }));
  const worker = within(list).getByRole("button", { name: /Release worker/ });
  fireEvent.contextMenu(worker);
  fireEvent.click(await slot.findByRole("menuitem", { name: "Show in sidebar" }));
  await waitFor(() => expect(calls).toEqual([{ threadId: "l1-child", visible: true }]));
  fireEvent.click(await within(list).findByRole("button", { name: /Release worker/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "l1-child" });
});

it("nests a subagent shown in the sidebar under its parent as a plain thread that can be hidden again", async () => {
  const { slot } = await mount({ visibleSubagentIds: ["l1-child"], activeThreadId: "l1-child" });
  fireEvent.click(slot.getByRole("button", { name: "Show Lyra’s conversations" }));
  const list = slot.getByRole("list", { name: "Lyra’s conversations" });
  const worker = within(list).getByRole("button", { name: /^Release worker/ });
  expect(worker.closest(".ob-thread-children")).toBeTruthy();
  expect(within(list).queryByRole("button", { name: /background thread/ })).toBeNull();
  fireEvent.contextMenu(worker);
  expect(await slot.findByRole("menuitem", { name: "Hide from sidebar" })).toBeTruthy();
  expect(slot.queryByRole("menuitem", { name: "Complete" })).toBeNull();
  // Viewing the subagent selects its bot.
  expect(slot.getByRole("button", { name: /^Lyra, Release manager/ }).getAttribute("aria-pressed")).toBe("true");
});

it("offers Reopen, not Complete, for a completed conversation that stays listed because it is viewed", async () => {
  const calls: unknown[] = [];
  const mounted = await mountWithCompletions([{ threadId: "o2", completedAt: Date.now() + 1000 }], calls, "o2");
  fireEvent.click(mounted.getByRole("button", { name: "Show Orion’s conversations" }));
  const list = mounted.getByRole("list", { name: "Orion’s conversations" });
  expect(within(list).queryByRole("button", { name: /completed$/ })).toBeNull();
  fireEvent.contextMenu(within(list).getByRole("button", { name: /^Tidy the settings page/ }));
  expect(await mounted.findByRole("menuitem", { name: "Reopen" })).toBeTruthy();
  expect(mounted.queryByRole("menuitem", { name: "Complete" })).toBeNull();
});

it("reveals nested conversations of a deep tree and the viewed one's ancestors", async () => {
  const nested = [...rows, thread("o1-grand", 240, { title: "Fix the retry case", parentThreadId: "o1-child" })];
  const { slot } = await mount({ threads: nested, activeThreadId: "o1-grand" });
  fireEvent.click(slot.getByRole("button", { name: "Show Orion’s conversations" }));
  const list = slot.getByRole("list", { name: "Orion’s conversations" });
  expect(within(list).getByRole("button", { name: /^Fork the plan/ })).toBeTruthy();
  expect(within(list).getByRole("button", { name: /^Fix the retry case/ }).getAttribute("aria-current")).toBe("page");
});

it("keeps completed conversations behind an N completed toggle with Complete and Reopen actions", async () => {
  const completions = [{ threadId: "o2", completedAt: Date.now() + 1000 }];
  const calls: unknown[] = [];
  const mounted = await mountWithCompletions(completions, calls);
  fireEvent.click(mounted.getByRole("button", { name: "Show Orion’s conversations" }));
  const list = mounted.getByRole("list", { name: "Orion’s conversations" });
  expect(within(list).queryByText("Tidy the settings page")).toBeNull();
  const toggle = within(list).getByRole("button", { name: "1 completed" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  const done = within(list).getByRole("button", { name: /^Tidy the settings page/ });
  fireEvent.contextMenu(done);
  fireEvent.click(await mounted.findByRole("menuitem", { name: "Reopen" }));
  await waitFor(() => expect(calls).toEqual([{ threadId: "o2", completed: false }]));
  fireEvent.contextMenu(within(list).getByRole("button", { name: /^Plan the empty state/ }));
  fireEvent.click(await mounted.findByRole("menuitem", { name: "Complete" }));
  await waitFor(() => expect(calls.at(-1)).toEqual({ threadId: "o1", completed: true }));
});

it("does not auto-expand for an active or working secondary conversation", async () => {
  const working = rows.map((item) => item.id === "o2" ? { ...item, indicator: "runtime" as const } : item);
  const { slot } = await mount({ activeThreadId: "o2", threads: working });
  expect(slot.getByRole("button", { name: "Show Orion’s conversations" }).getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText("Tidy the settings page")).toBeNull();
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

it("keeps New conversation in the bot context menu", async () => {
  const { slot } = await mount();
  fireEvent.contextMenu(slot.getByText("Orion"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "New conversation…" }));
  await slot.findByRole("dialog", { name: /New conversation/ });
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_prepare")).toBe(true);
});

it("opens the first-message composer immediately after creating a bot", async () => {
  const { slot } = await mount();
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Bot" }));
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

it("creates a section explicitly from the one header plus menu", async () => {
  const { slot } = await mount();
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Section" }));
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

it("draws the row anatomy: avatar, name with no role chip, clean subtitle, unread status", async () => {
  const { slot } = await mount({ projectOwners: [{ projectId: "project", botId: "lyra" }] });
  const row = slot.getByRole("button", { name: /^Lyra, Release manager/ });
  expect(row.querySelector(".agent-row-avatar .bot-avatar")).toBeTruthy();
  expect(row.querySelector(".agent-row-title strong")?.textContent).toBe("Lyra");
  expect(row.querySelector(".agent-role-badge")).toBeNull();
  expect(row.querySelector(".agent-row-preview")?.textContent).toBe("Synthetic");
  expect(row.querySelector(".agent-row-agent-status")?.getAttribute("data-state")).toBe("unread");
  expect(slot.getByRole("button", { name: /^Orion, Frontend designer/ }).querySelector(".agent-row-agent-status")).toBeNull();
});

it("offers Edit bot from the row's context menu without changing anything", async () => {
  const { slot } = await mount();
  fireEvent.contextMenu(slot.getByText("Orion"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit bot…" }));
  await slot.findByRole("dialog", { name: "Edit bot" });
  expect(slot.inspection.rpcCalls.every((call) => ["bots_list", "bot_prepare", "workflow_runs"].includes(call.method))).toBe(true);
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
    const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate, searchQuery: "" }, {
      sidebarThreads: { projects: [], threads: [thread("loose", 1, { title: "Loose chat" })] },
      rpc: { bots_list: () => rpcContract.bots_list.output.parse({ bots: [], hosts: [], sections: [], projects: [], threadBindings: [], warnings: [], personalProjectId }) },
    });
    await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
    return { slot };
  })();
  expect(slot.getByText(/No bots yet/)).toBeTruthy();
  expect(slot.getByRole("button", { name: /Loose chat/ })).toBeTruthy();
});
