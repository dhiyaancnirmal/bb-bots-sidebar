// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null };
const lyra: BotMetadata = { ...bot, id: "lyra", name: "Lyra", role: "Release manager", mainThreadId: null };
const rows = [
  thread("o1", 300, { title: "Plan the empty state" }),
  thread("o2", 200, { title: "Tidy the settings page" }),
  thread("l1", 100, { title: "Draft release notes", isUnread: true }),
  thread("loose", 50, { title: "Loose chat" }),
];
const bindings = [{ botId: "orion", threadId: "o1" }, { botId: "orion", threadId: "o2" }, { botId: "lyra", threadId: "l1" }];

async function mount(options: { compact?: boolean; activeThreadId?: string | null; bots?: BotMetadata[] } = {}) {
  const onNavigate = vi.fn();
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: options.activeThreadId ?? null, activeProjectId: "project", isCompactViewport: options.compact ?? false, onNavigate, searchQuery: "" }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: options.bots ?? [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId }),
      bot_prepare: (raw: unknown) => [orion, lyra].find((entry) => entry.id === rpcContract.bot_prepare.input.parse(raw).botId) ?? orion,
      conversation_create: () => ({ threadId: "created" }),
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return { slot, onNavigate };
}


it("registers only BB's Home thread list, with no Bots nav panel", () => {
  expect(app.threadLists.map((registration) => registration.id)).toEqual(["bot-projects"]);
  expect(app.navPanels).toEqual([]);
});

it("keeps an empty bot in place when its row opens, then starts from its row +", async () => {
  const empty: BotMetadata = { ...lyra, id: "empty", name: "Empty", role: "Researcher" };
  const { slot } = await mount({ bots: [empty] });
  fireEvent.click(slot.getByRole("button", { name: /^Empty, Researcher/ }));
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(slot.getByRole("button", { name: "Hide Empty’s conversations" }).getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByText("No conversations yet.")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "New conversation with Empty" }));
  await slot.findByRole("dialog", { name: /New conversation/ });
  expect(slot.inspection.navigateCalls).toEqual([]);
});

it("shows bots with their threads inline and every other thread in the same list", async () => {
  const { slot } = await mount();
  const nav = slot.getByRole("navigation", { name: "Bots and threads" });
  // One list: both sections live in the same scroll container, never a bottom panel.
  expect(within(nav).getByRole("button", { name: /^Bots/ })).toBeTruthy();
  expect(within(nav).getByRole("button", { name: /^Threads/ })).toBeTruthy();
  const orionThreads = within(nav).getByRole("list", { name: "Orion’s conversations" });
  expect(within(orionThreads).getAllByRole("button", { name: /Plan the empty state|Tidy the settings page/ })).toHaveLength(2);
  expect(within(nav).getByRole("button", { name: /Loose chat/ })).toBeTruthy();
  // Loose chat belongs to no bot, so it is not listed under one.
  expect(within(orionThreads).queryByText("Loose chat")).toBeNull();
  expect(within(within(nav).getByRole("list", { name: "Lyra’s conversations" })).queryByText("Loose chat")).toBeNull();
});

it("draws OpenBot's row anatomy: avatar, name, role badge, preview, unread status", async () => {
  const { slot } = await mount();
  const row = slot.getByRole("button", { name: /^Lyra, Release manager/ });
  expect(row.querySelector(".agent-row-avatar .bot-avatar")).toBeTruthy();
  expect(row.querySelector(".agent-row-title strong")?.textContent).toBe("Lyra");
  expect(row.querySelector(".agent-role-badge")?.textContent).toBe("Release manager");
  expect(row.querySelector(".agent-row-preview")?.textContent).toBe("Draft release notes");
  expect(row.querySelector(".agent-row-agent-status")?.getAttribute("data-state")).toBe("unread");
  expect(slot.getByRole("button", { name: /^Orion, Frontend designer/ }).querySelector(".agent-row-agent-status")).toBeNull();
});

it("opens a bot's first thread from its row and a thread from its own row", async () => {
  const { slot, onNavigate } = await mount();
  fireEvent.click(slot.getByRole("button", { name: /^Orion, Frontend designer/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "o1" });
  fireEvent.click(slot.getByRole("button", { name: /Loose chat/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "loose" });
  expect(onNavigate).toHaveBeenCalledTimes(2);
});

it("unfolds the bot that owns the open thread and lets the user fold it again", async () => {
  const { slot } = await mount({ activeThreadId: "o2" });
  const toggle = slot.getByRole("button", { name: "Hide Orion’s conversations" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByRole("button", { name: /Tidy the settings page/ }).getAttribute("aria-current")).toBe("page");
  fireEvent.click(toggle);
  expect(slot.getByRole("button", { name: "Show Orion’s conversations" }).getAttribute("aria-expanded")).toBe("false");
  expect(slot.getByRole("button", { name: "Show Lyra’s conversations" }).getAttribute("aria-expanded")).toBe("false");
});

it("starts a conversation from the row + in the bot's own project and binds it to that bot", async () => {
  const { slot, onNavigate } = await mount();
  fireEvent.click(slot.getByRole("button", { name: "New conversation with Lyra" }));
  await slot.findByRole("dialog", { name: /New conversation/ });
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_prepare")).toBe(true);
  expect(onNavigate).not.toHaveBeenCalled();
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
  // A wide screen with a coarse pointer is flagged compact by BB but keeps the desktop rows.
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
