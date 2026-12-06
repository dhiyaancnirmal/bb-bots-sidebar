// @vitest-environment jsdom
// Wave 5 UI: the bot menu, the pinned strip, the Memory panel's conflict banner and gauge, and the Team panel.
import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot as renderSdkSlot } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type MemoryPanelDoc, type TeamItemView } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import { BotMemoryPanel, memoryGauge } from "../components/bot-memory-panel";
import { TeamPanel } from "../components/team-panel";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); vi.restoreAllMocks(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null };
const lyra: BotMetadata = { ...bot, id: "lyra", name: "Lyra", role: "Release manager", mainThreadId: null };
const rows = [thread("o1", 300, { title: "Plan the empty state" }), thread("l1", 100, { title: "Draft release notes" })];
const bindings = [{ botId: "orion", threadId: "o1" }, { botId: "lyra", threadId: "l1" }];

async function mountSidebar(pinned: string[] = [], rpc: Record<string, (raw: unknown) => unknown> = {}) {
  let pins = [...pinned];
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: rows },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [{ id: "design", name: "Design", order: 0 }], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [], pinnedBotIds: pins }),
      bot_pin_set: (raw: unknown) => { const input = rpcContract.bot_pin_set.input.parse(raw); pins = input.pinned ? [...pins, input.botId] : pins.filter((id) => id !== input.botId); return { pinnedBotIds: pins }; },
      ...rpc,
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

it("offers the bot actions from the row's overflow button, and Move to section when there are sections", async () => {
  const slot = await mountSidebar();
  const more = slot.getByRole("button", { name: "More actions for Orion" });
  fireEvent.pointerDown(more, { button: 0, ctrlKey: false, pointerType: "mouse" });
  await slot.findByRole("menuitem", { name: "Edit bot…" });
  const labels = slot.getAllByRole("menuitem").map((item) => item.textContent?.replace("›", ""));
  expect(labels).toEqual(expect.arrayContaining(["Pin bot", "Move to section", "Memory & journal…", "Branch conversation", "Copy bot ID", "Duplicate bot", "Delete bot…"]));
  expect(labels.indexOf("Delete bot…")).toBe(labels.length - 1);
});

it("pins a bot from its context menu into the Pinned strip, and copies its ID", async () => {
  const slot = await mountSidebar();
  expect(slot.queryByRole("region", { name: "Pinned bots" })).toBeNull();
  fireEvent.contextMenu(slot.getByText("Lyra"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Pin bot" }));
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_pin_set")).toBe(true));
  await slot.emitRealtime("project-bots-changed", {});
  const strip = await slot.findByRole("region", { name: "Pinned bots" });
  expect(within(strip).getByText("Lyra")).toBeTruthy();
  // Pinned bots are not listed twice.
  expect(slot.getAllByText("Lyra")).toHaveLength(1);
  fireEvent.contextMenu(within(strip).getByText("Lyra"));
  expect(await slot.findByRole("menuitem", { name: "Unpin bot" })).toBeTruthy();
  fireEvent.click(slot.getByRole("menuitem", { name: "Copy bot ID" }));
  await waitFor(() => expect(slot.inspection.experimental_clipboardWrites.at(-1)).toMatchObject({ text: "lyra" }));
});

it("moves a bot to a section from the menu through bot_section_set", async () => {
  const calls: unknown[] = [];
  const slot = await mountSidebar([], { bot_section_set: (raw) => { const input = rpcContract.bot_section_set.input.parse(raw); calls.push(input); return { ...orion, sectionId: input.sectionId }; } });
  fireEvent.contextMenu(slot.getByText("Orion"));
  const sub = await slot.findByRole("menuitem", { name: "Move to section" });
  fireEvent.keyDown(sub, { key: "ArrowRight" });
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Design" }));
  await waitFor(() => expect(calls).toEqual([{ botId: "orion", sectionId: "design" }]));
});

it("measures the memory budget against the real limits", () => {
  expect(memoryGauge("a\nb", 200, 18_000)).toMatchObject({ lines: 2, chars: 3, tone: "calm" });
  expect(memoryGauge("x".repeat(15_000), 200, 18_000).tone).toBe("near");
  expect(memoryGauge(Array.from({ length: 201 }, () => "x").join("\n"), 200, 18_000).tone).toBe("over");
});

function memoryDoc(text: string): MemoryPanelDoc {
  return { path: "MEMORY.md", kind: "index", text, hash: hash(text), exists: true, editable: true, maxChars: 18_000, maxLines: 200 };
}

it("shows a conflict banner when the bot wrote first, and Overwrite with mine saves against the bot's hash", async () => {
  let stored = memoryDoc("- likes tea\n");
  const writes: { text: string; expectedHash: string }[] = [];
  const slot = renderSdkSlot({ component: BotMemoryPanel }, { botId: "orion" }, {
    rpc: {
      memory_overview: () => ({ botId: "orion", index: { lines: 1, chars: 12, maxLines: 200, maxChars: 18_000, loadedLines: 1, loadedChars: 12, truncated: false, hash: stored.hash }, topics: [], logs: [], threads: [] }),
      memory_file_read: () => stored,
      memory_journal_list: () => ({ entries: [], liveHashes: {} }),
      memory_file_write: (raw: unknown) => {
        const input = rpcContract.memory_file_write.input.parse(raw);
        writes.push({ text: input.text, expectedHash: input.expectedHash });
        if (input.expectedHash !== stored.hash) return { status: "conflict", doc: stored };
        stored = memoryDoc(input.text);
        return { status: "saved", doc: stored };
      },
    },
  });
  const box = await slot.findByRole("textbox", { name: "MEMORY.md text" }) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe("- likes tea\n"));
  expect(slot.getByRole("meter", { name: "Loaded memory" }).getAttribute("aria-valuetext")).toMatch(/of 200 lines/);
  // The bot writes while the person edits.
  stored = memoryDoc("- likes tea\n- ships on Fridays\n");
  fireEvent.change(box, { target: { value: "- likes coffee\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  const banner = await slot.findByRole("alert");
  expect(banner.textContent).toMatch(/Not saved/);
  expect(box.value).toBe("- likes coffee\n");
  fireEvent.click(within(banner).getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(writes.at(-1)).toEqual({ text: "- likes coffee\n", expectedHash: hash("- likes tea\n- ships on Fridays\n") }));
  await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
  expect(stored.text).toBe("- likes coffee\n");
});

const item = (overrides: Partial<TeamItemView>): TeamItemView => ({
  id: "worker:t:w1", source: "worker", status: "working", taskKey: "BOT-7", threadId: "w1", botId: "orion", botName: "Orion", title: "Polish the empty state",
  label: "Working", detail: "", prNumber: null, at: Date.now() - 5 * 60_000, ...overrides,
});

it("lists the Team board by status and opens an item's thread", async () => {
  const team = app.navPanels.find((panel) => panel.id === "team")!;
  const slot = renderSdkSlot(team, { subPath: "" }, {
    rpc: {
      team_board: () => ({ items: [item({}), item({ id: "raise:r1", source: "raise", status: "needs-you", taskKey: "BOT-9", threadId: "r1", label: "Stuck", detail: "Needs a staging key", title: null })] }),
      team_files_list: () => ({ path: "", entries: [], truncated: false }),
    },
  });
  const needs = await slot.findByRole("region", { name: /Needs you/ });
  expect(within(needs).getByText(/Needs a staging key/)).toBeTruthy();
  expect(within(slot.getByRole("region", { name: /Done this week/ })).getByText("Nothing landed this week yet.")).toBeTruthy();
  expect(slot.queryByRole("region", { name: /Stopped/ })).toBeNull();
  fireEvent.click(within(slot.getByRole("region", { name: /^Working/ })).getByRole("button", { name: /BOT-7/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "w1" });
});

it("browses Team files, saves with the file's hash, and surfaces a conflict instead of overwriting", async () => {
  let text = "# Plan\n";
  const writes: unknown[] = [];
  const file = () => ({ path: "notes/plan.md", text, hash: hash(text), bytes: text.length, modifiedAt: Date.now(), binary: false });
  const slot = renderSdkSlot({ component: TeamPanel }, { subPath: "" }, {
    rpc: {
      team_board: () => ({ items: [] }),
      team_files_list: (raw: unknown) => {
        const { path } = rpcContract.team_files_list.input.parse(raw);
        return path === "notes"
          ? { path, entries: [{ name: "plan.md", path: "notes/plan.md", kind: "file", bytes: text.length, modifiedAt: Date.now() }], truncated: false }
          : { path: "", entries: [{ name: "notes", path: "notes", kind: "folder", bytes: 0, modifiedAt: Date.now() }], truncated: false };
      },
      team_files_read: () => file(),
      team_files_write: (raw: unknown) => {
        const input = rpcContract.team_files_write.input.parse(raw);
        writes.push(input);
        if (input.expectedHash !== hash(text)) return { status: "conflict", file: file() };
        text = input.text;
        return { status: "saved", file: file() };
      },
    },
  });
  fireEvent.click(slot.getByRole("tab", { name: "Team files" }));
  fireEvent.click(await slot.findByRole("button", { name: /^notes\// }));
  fireEvent.click(await slot.findByRole("button", { name: /^plan\.md/ }));
  const box = await slot.findByRole("textbox", { name: "notes/plan.md text" });
  expect(within(slot.getByRole("navigation", { name: "Folder" })).getByRole("button", { name: "notes" }).getAttribute("aria-current")).toBe("page");
  // Someone else saves first.
  text = "# Plan\n- theirs\n";
  fireEvent.change(box, { target: { value: "# Plan\n- mine\n" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  const banner = await slot.findByRole("alert");
  expect(banner.textContent).toMatch(/someone changed this file/);
  expect(text).toBe("# Plan\n- theirs\n");
  fireEvent.click(within(banner).getByRole("button", { name: /Load theirs/ }));
  await waitFor(() => expect((slot.getByRole("textbox", { name: "notes/plan.md text" }) as HTMLTextAreaElement).value).toBe("# Plan\n- theirs\n"));
  expect(writes).toHaveLength(1);
});
