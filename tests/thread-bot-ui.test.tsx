// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { bot, thread } from "./fixtures";
import { selectOption } from "./select-helper";
import type { ThreadBot } from "../contract";
import { HEADER_AVATAR_SLOTS, useThreadBotHeaderIcons } from "../components/thread-bot-header-icon";
import type { PluginSidebarThread, PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const actionTarget = ({ environment, ...rest }: PluginSidebarThread): PluginThreadActionTarget => ({
  ...rest, environment: environment?.id ? { id: environment.id, path: environment.path, status: "ready", hostLifecycle: "active" } : null,
});

const nova = { id: "nova", name: "Nova", role: "Research", avatar: bot.avatar, hidden: false };
const atlas = { id: bot.id, name: bot.name, role: bot.role, avatar: bot.avatar, hidden: false };

function mount(component: React.ComponentType<never>, props: object, initial: ThreadBot) {
  let current = initial;
  const slot = renderSlot({ component: component as React.ComponentType<object> }, props, {
    rpc: {
      thread_bot: () => current,
      harness_context: () => null,
      conversation_set_bot: ({ botId }: { botId: string | null }) => { current = { ...current, botId, explicit: Boolean(botId), detached: !botId }; return { ok: true, threadIds: ["thread"] }; },
    } as never,
  });
  return slot;
}

it("registers replacement thread actions and the Info tab surfaces, independent of the thread list", () => {
  expect(app.threadHeaderActions).toEqual([]);
  expect(app.threadActions.map((entry) => [entry.id, entry.placement ?? "menu"])).toEqual([["thread-bot", "menu"], ["thread-bot-header", "header"], ["harness-switch", "menu"]]);
  expect(app.threadInfoRows.map((entry) => [entry.id, entry.group])).toEqual([["thread-bot", "1_thread"]]);
  expect(app.threadInfoSections.map((entry) => [entry.id, entry.group])).toEqual([["thread-bot-prompt", "0_bot"], ["bot-questions-info", "1_related"]]);
});

it("moves a thread through the replacement menu action's bot choices", async () => {
  const registration = app.threadActions.find((entry) => entry.id === "thread-bot")!;
  const initial: ThreadBot = { botId: bot.id, explicit: true, detached: false, bots: [atlas, nova] };
  const data = { entries: { thread: initial }, pending: new Set<string>(), choose: vi.fn(async () => {}) };
  const action = registration.item({ thread: actionTarget(thread("thread", 1)), data, sdk: {} as never, navigate: {} as never, panel: {} as never, composer: null, threadRequests: {} as never });
  expect(action?.label).toBe("Bot");
  expect(action?.detail).toBe(bot.name);
  expect(action?.choices?.items.map((item) => [item.id, item.selected])).toEqual([["__no_bot__", false], [bot.id, true], ["nova", false]]);
  await action?.run({ value: "nova", requestRename: () => {} });
  expect(data.choose).toHaveBeenCalledWith("thread", "nova");
  await action?.run({ value: "__no_bot__", requestRename: () => {} });
  expect(data.choose).toHaveBeenLastCalledWith("thread", null);
});

it("shows the current bot in the replacement header action and opens Info to change it", async () => {
  const registration = app.threadActions.find((entry) => entry.id === "thread-bot-header")!;
  const initial: ThreadBot = { botId: bot.id, explicit: false, detached: false, bots: [atlas, nova] };
  const data = { entries: { thread: initial }, pending: new Set<string>(), choose: vi.fn(async () => {}) };
  const panel = { getTabs: () => ({ tabs: [{ key: "info-tab", detail: { kind: "info" } }] }), selectTab: vi.fn(() => true) };
  const action = registration.item({ thread: actionTarget(thread("thread", 1)), data: { ...data, icons: { thread: "bots-sidebar-header-bot-0" } }, sdk: {} as never, navigate: {} as never, panel: panel as never, composer: null, threadRequests: {} as never });
  expect(action?.label).toBe(bot.name);
  expect(action?.icon).toBe("bots-sidebar-header-bot-0");
  expect(action?.detail).toBe("Bot. Open Info to change");
  expect(action?.choices).toBeUndefined();
  await action?.run({ requestRename: () => {} });
  expect(panel.selectTab).toHaveBeenCalledWith("info-tab");
  const none = registration.item({ thread: actionTarget(thread("thread", 1)), data: { ...data, entries: { thread: { ...initial, botId: null } }, icons: {} }, sdk: {} as never, navigate: {} as never, panel: panel as never, composer: null, threadRequests: {} as never });
  expect([none?.label, none?.icon]).toEqual(["No bot", "bots-sidebar-header-no-bot"]);
});

it("draws each header's own bot avatar in its registered icon", async () => {
  expect(app.icons.map((entry) => entry.name)).toEqual([...Array.from({ length: HEADER_AVATAR_SLOTS }, (_, slot) => `bots-sidebar-header-bot-${slot}`), "bots-sidebar-header-no-bot"]);
  const violet = { ...nova, avatar: { ...bot.avatar, color: "#7c3aed" } };
  const entries: Record<string, ThreadBot> = {
    a: { botId: bot.id, explicit: true, detached: false, bots: [atlas, violet] },
    b: { botId: "nova", explicit: true, detached: false, bots: [atlas, violet] },
  };
  const seen: Record<string, string>[] = [];
  function Header() {
    seen.push(useThreadBotHeaderIcons(["a", "b"], { entries, pending: new Set(), choose: async () => {} }).icons);
    const First = app.icons[0]!.component;
    const Second = app.icons[1]!.component;
    return <><span data-testid="a"><First className="size-4" /></span><span data-testid="b"><Second className="size-4" /></span></>;
  }
  const view = render(<Header />);
  expect(seen.at(-1)).toEqual({ a: "bots-sidebar-header-bot-0", b: "bots-sidebar-header-bot-1" });
  await waitFor(() => expect(view.getByTestId("a").querySelector(".bot-avatar")?.getAttribute("data-color")).toBe(bot.avatar.color));
  expect(view.getByTestId("b").querySelector(".bot-avatar")?.getAttribute("data-color")).toBe("#7c3aed");
});

it("shows the bot in the Info tab and refreshes when bots change", async () => {
  const Row = app.threadInfoRows[0]!.component;
  const slot = mount(Row as never, { threadId: "thread", projectId: "project", environment: null }, { botId: null, explicit: false, detached: false, bots: [atlas] });
  await slot.findByText("No bot");
  expect(slot.getByText("Bot")).toBeTruthy();
  const reads = () => slot.inspection.rpcCalls.filter((entry) => entry.method === "thread_bot").length;
  const before = reads();
  await slot.emitRealtime("project-bots-changed", { updatedAt: 2 });
  await waitFor(() => expect(reads()).toBe(before + 1));
});

it("moves the thread between bots and to No bot from the Info tab", async () => {
  const Row = app.threadInfoRows[0]!.component;
  const slot = mount(Row as never, { threadId: "thread", projectId: "project", environment: null }, { botId: bot.id, explicit: true, detached: false, bots: [atlas, nova] });
  const trigger = await slot.findByRole("combobox", { name: `Bot: ${bot.name}. Change bot` });
  selectOption(trigger, "Nova,Research"); // jsdom drops the sr-only separator space
  await waitFor(() => expect(slot.inspection.rpcCalls.filter((entry) => entry.method === "conversation_set_bot").map((entry) => entry.input)).toEqual([{ threadId: "thread", botId: "nova" }]));
  selectOption(await slot.findByRole("combobox", { name: "Bot: Nova. Change bot" }), "No bot");
  await slot.findByRole("combobox", { name: "No bot. Assign to a bot" });
  expect(slot.inspection.rpcCalls.at(-2)?.input).toEqual({ threadId: "thread", botId: null });
});

it("lists the bot's prompt additions below the details, each block folded until opened", async () => {
  const Section = app.threadInfoSections[0]!.component;
  let prompt = { botId: bot.id, tools: ["bot_read_state", "bot_update_state"], skills: ["bots-sidebar"], sections: [
    { id: "bot", title: "Bot context", text: "# Bot: Test bot\nRole: Assistant" },
    { id: "tools", title: "Tool guidance", text: "Use bb bots list." },
  ] };
  const slot = renderSlot({ component: Section }, { threadId: "thread", projectId: "project", environment: null }, { rpc: { thread_bot_prompt: () => prompt } as never });
  const toggle = await slot.findByRole("button", { name: /Bot context/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText(/Role: Assistant/)).toBeNull();
  expect(slot.getByText(/Tools: bot_read_state, bot_update_state · Skill: bots-sidebar/)).toBeTruthy();
  fireEvent.click(toggle);
  expect(slot.getByText(/Role: Assistant/)).toBeTruthy();
  expect(slot.queryByText("Use bb bots list.")).toBeNull();
  // Leaving the bot hides the whole section.
  prompt = { botId: null, tools: [], skills: [], sections: [] } as never;
  await slot.emitRealtime("project-bots-changed", { updatedAt: 3 });
  await waitFor(() => expect(slot.queryByRole("button", { name: /Bot context/ })).toBeNull());
});
