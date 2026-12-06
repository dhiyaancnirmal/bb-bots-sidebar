// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

const app = await loadPluginApp(() => import("../app"));
beforeEach(() => localStorage.clear());
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null, linkedProjectIds: ["store", "docs"] };
const lyra: BotMetadata = { ...bot, id: "lyra", name: "Lyra", role: "Release manager", mainThreadId: null, linkedProjectIds: ["docs"] };
const projects = [
  { id: "store", name: "storefront", isPersonal: false, href: "/projects/store", settingsHref: "/projects/store/settings" },
  { id: "docs", name: "docs-site", isPersonal: false, href: "/projects/docs", settingsHref: "/projects/docs/settings" },
  { id: "scratch", name: "scratch-notes", isPersonal: false, href: "/projects/scratch", settingsHref: "/projects/scratch/settings" },
];
const rows = (patch: Record<string, Partial<PluginSidebarThread>> = {}): PluginSidebarThread[] => [
  thread("o-store", 300, { title: "Redesign the cart drawer", projectId: "store" }),
  thread("o-docs", 200, { title: "Docs sidebar audit", projectId: "docs", hasPendingInteraction: true }),
  thread("l-docs", 100, { title: "Cut release 2.14", projectId: "docs" }),
  thread("chat", 50, { title: "Which license?", projectId: "docs" }),
  thread("hidden-chat", 40, { title: "Regex for slugs", projectId: "scratch" }),
].map((row) => ({ ...row, ...patch[row.id] }));
const bindings = [{ botId: "orion", threadId: "o-store" }, { botId: "orion", threadId: "o-docs" }, { botId: "lyra", threadId: "l-docs" }];

async function mount(options: { threads?: PluginSidebarThread[]; bindings?: typeof bindings; hidden?: string[]; raiseCounts?: { botId: string; done: number; stuck: number; doneAt: number; stuckAt: number }[] } = {}) {
  let current = options.bindings ?? bindings;
  let raiseCounts = options.raiseCounts ?? [];
  const markedSeen: string[] = [];
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: "store", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    sidebarThreads: { projects, threads: options.threads ?? rows() },
    sdk: { system: { uiPreferences: { list: async () => ({ preferences: { "sidebar.hiddenGroups": { revision: 1, value: options.hidden ?? [] } } }) } } } as never,
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: projects.map(({ id, name }) => ({ id, name })), threadBindings: current, warnings: [], personalProjectId, projectOwners: [], raiseCounts }),
      raises_mark_seen: (input: unknown) => { const { botId } = input as { botId: string }; markedSeen.push(botId); raiseCounts = raiseCounts.filter((entry) => entry.botId !== botId); return { cleared: 1 }; },
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return { slot, markedSeen, rebind: async (next: typeof bindings) => { current = next; await slot.emitRealtime("project-bots-changed", {}); } };
}
const chooseView = async (slot: Awaited<ReturnType<typeof mount>>["slot"], name: string | RegExp, role: "menuitemradio" | "menuitemcheckbox" = "menuitemradio") => {
  fireEvent.keyDown(slot.getByRole("button", { name: /^View/ }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole(role, { name }));
};
const labels = (slot: Awaited<ReturnType<typeof mount>>["slot"]) => Array.from(slot.container.querySelectorAll(".ob-section-name")).map((node) => node.textContent);

it("starts grouped by agent: Bots, then Chats, each with its own plus", async () => {
  const { slot } = await mount();
  expect(labels(slot)).toEqual(["Bots", "Chats", "Archived"]);
  expect(slot.getByRole("button", { name: "New bot" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "New chat" })).toBeTruthy();
});

it("Group by Project lists each project with its bots and chats together and no Bots or Chats labels", async () => {
  const { slot } = await mount();
  await chooseView(slot, "Project");
  expect(labels(slot)).toEqual(["storefront", "docs-site", "scratch-notes", "Archived"]);
  expect(slot.getByRole("region", { name: "Needs you" })).toBeTruthy();
  const docs = slot.getByRole("region", { name: "docs-site" });
  // Orion's conversation is its newest segment, in storefront; it shows there only.
  expect(within(docs).queryByRole("button", { name: /^Orion/ })).toBeNull();
  expect(within(docs).getByRole("button", { name: /^Lyra/ })).toBeTruthy();
  expect(within(docs).getByRole("button", { name: /^Which license\?/ })).toBeTruthy();
  expect(within(slot.getByRole("region", { name: "storefront" })).getByRole("button", { name: /^Orion/ })).toBeTruthy();
  expect(slot.queryByText("Bots")).toBeNull();
  expect(slot.queryByText("Chats")).toBeNull();
});

it("remembers the View choice for this client", async () => {
  const first = await mount();
  await chooseView(first.slot, "Project");
  expect(JSON.parse(localStorage.getItem("bots:view-prefs")!)).toMatchObject({ groupBy: "project", sort: "recent" });
  cleanup();
  const second = await mount();
  expect(second.slot.getByRole("region", { name: "docs-site" })).toBeTruthy();
  expect(second.slot.getByRole("button", { name: "View: grouped by Project" })).toBeTruthy();
});

it("Group by Status shows Needs you, then Idle, as one-line conversations", async () => {
  const { slot } = await mount();
  await chooseView(slot, "Status");
  expect(labels(slot)).toEqual(["Needs you", "Idle", "Archived"]);
  const needs = slot.getByRole("region", { name: "Needs you" });
  expect(within(needs).getByRole("button", { name: /^Docs sidebar audit/ })).toBeTruthy();
});

it("Group by None is one flat list, newest first", async () => {
  const { slot } = await mount();
  await chooseView(slot, "None");
  const titles = Array.from(slot.container.querySelectorAll(".ob-thread-title")).map((node) => node.textContent);
  // The strip lists Orion first: "Docs sidebar audit" is an earlier segment of its conversation, and its
  // question counts on the bot; the flat list follows in activity order.
  expect(titles).toEqual(["Orion", "Redesign the cart drawer", "Cut release 2.14", "Which license?", "Regex for slugs"]);
});

it("shows the Needs you strip above the Agent grouping while something waits, and the Show toggle turns it off", async () => {
  const { slot } = await mount();
  const strip = slot.getByRole("region", { name: "Needs you" });
  // The bot stands in for its question, and opens it.
  fireEvent.click(within(strip).getByRole("button", { name: "Orion. 1 question" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o-docs" });
  expect(strip.compareDocumentPosition(slot.getByRole("button", { name: "New bot" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await chooseView(slot, "Needs you", "menuitemcheckbox");
  await waitFor(() => expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull());
});

it("shows no Needs you strip when nothing waits or failed", async () => {
  const { slot } = await mount({ threads: rows({ "o-docs": { hasPendingInteraction: false } }) });
  expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull();
});

it("keeps groups BB hides out of the list until Show > Hidden bots and groups", async () => {
  const { slot } = await mount({ hidden: ["project:scratch"] });
  await chooseView(slot, "Project");
  await waitFor(() => expect(slot.getByRole("region", { name: "docs-site" })).toBeTruthy());
  expect(slot.queryByRole("region", { name: "scratch-notes" })).toBeNull();
  await chooseView(slot, "Hidden bots and groups", "menuitemcheckbox");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(await slot.findByRole("region", { name: "scratch-notes" })).toBeTruthy();
});

it("starts a chat from the Chats header and from a project group header, in the native composer", async () => {
  const { slot } = await mount();
  fireEvent.click(slot.getByRole("button", { name: "New chat" }));
  expect(await slot.findByRole("dialog", { name: "New chat" })).toBeTruthy();
  fireEvent.keyDown(slot.getByRole("dialog", { name: "New chat" }), { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("dialog", { name: "New chat" })).toBeNull());
  await chooseView(slot, "Project");
  fireEvent.click(await slot.findByRole("button", { name: "New chat in docs-site" }));
  const dialog = await slot.findByRole("dialog", { name: "New chat" });
  expect(within(dialog).getByText(/Start a chat in docs-site/)).toBeTruthy();
});

it("holds the order while the pointer is over the list and applies it when the pointer leaves", async () => {
  const { slot, rebind } = await mount({ threads: rows({ "o-docs": { hasPendingInteraction: false } }) });
  const names = () => Array.from(slot.container.querySelectorAll(".agent-row-title strong")).map((node) => node.textContent);
  expect(names()).toEqual(["Orion", "Lyra"]);
  const list = slot.container.querySelector(".ob-list")!;
  fireEvent.pointerEnter(list, { pointerType: "mouse" });
  await rebind([{ botId: "lyra", threadId: "o-store" }, { botId: "orion", threadId: "o-docs" }, { botId: "lyra", threadId: "l-docs" }]);
  expect(names()).toEqual(["Orion", "Lyra"]);
  await act(async () => { fireEvent.pointerLeave(list); });
  expect(names()).toEqual(["Lyra", "Orion"]);
});

it("never holds the order for a touch pointer", async () => {
  const { slot, rebind } = await mount({ threads: rows({ "o-docs": { hasPendingInteraction: false } }) });
  const names = () => Array.from(slot.container.querySelectorAll(".agent-row-title strong")).map((node) => node.textContent);
  fireEvent.pointerEnter(slot.container.querySelector(".ob-list")!, { pointerType: "touch" });
  await rebind([{ botId: "lyra", threadId: "o-store" }, { botId: "orion", threadId: "o-docs" }, { botId: "lyra", threadId: "l-docs" }]);
  expect(names()).toEqual(["Lyra", "Orion"]);
});

it("keeps today's bot order under Manual even when another bot has newer activity", async () => {
  const { slot } = await mount({ bindings: [{ botId: "lyra", threadId: "o-store" }, { botId: "orion", threadId: "l-docs" }] });
  expect(Array.from(slot.container.querySelectorAll(".agent-row-title strong")).map((node) => node.textContent)).toEqual(["Lyra", "Orion"]);
  await chooseView(slot, "Manual");
  await waitFor(() => expect(Array.from(slot.container.querySelectorAll(".agent-row-title strong")).map((node) => node.textContent)).toEqual(["Orion", "Lyra"]));
});

it("walks the rows with the arrow keys", async () => {
  const { slot } = await mount();
  const first = slot.getAllByRole("button", { name: /^Orion/ }).find((button) => !button.closest(".ob-needs"))!;
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(document.activeElement).toBe(slot.getByRole("button", { name: /^Lyra/ }));
});

it("puts a bot with a stuck task above one with a question, reads its counts out, and Mark seen clears them", async () => {
  const { slot, markedSeen } = await mount({ raiseCounts: [{ botId: "lyra", done: 2, stuck: 1, doneAt: 10, stuckAt: 10 }] });
  const strip = slot.getByRole("region", { name: "Needs you" });
  expect(within(strip).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Lyra. 2 done, 1 stuck", "Orion. 1 question"]);
  // The bot list row carries the same markers, for when the strip is off.
  const row = slot.getAllByRole("button", { name: /^Lyra/ }).find((button) => !button.closest(".ob-needs"))!;
  expect(row.getAttribute("aria-label")).toMatch(/2 done, 1 stuck$/);
  expect(Array.from(row.querySelectorAll(".ob-count")).map((marker) => [marker.getAttribute("data-kind"), marker.textContent])).toEqual([["stuck", "1"], ["done", "2"]]);
  fireEvent.contextMenu(within(strip).getByRole("button", { name: "Lyra. 2 done, 1 stuck" }));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Mark seen" }));
  await waitFor(() => expect(markedSeen).toEqual(["lyra"]));
  await waitFor(() => expect(within(slot.getByRole("region", { name: "Needs you" })).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Orion. 1 question"]));
});
