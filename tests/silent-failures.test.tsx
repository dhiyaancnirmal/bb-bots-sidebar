// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type HarnessLink } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import type { HarnessContext } from "../components/harness-switch";
import { HarnessSwitchMarker } from "../components/harness-switch-marker";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const mira: BotMetadata = { ...bot, id: "mira", name: "Mira", role: "Researcher", mainThreadId: null, linkedProjectIds: ["project"] };

async function mount(bots: BotMetadata[] = [mira], extraRpc: Record<string, unknown> = {}) {
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: "project", isCompactViewport: false, onNavigate: () => {}, searchQuery: "" }, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [thread("m1", 100, { title: "Notes" })] },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots, hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: [{ botId: "mira", threadId: "m1" }], warnings: [], personalProjectId, projectOwners: [] }),
      bot_prepare: () => bots[0],
      section_create: (raw: unknown) => ({ id: "s1", name: rpcContract.section_create.input.parse(raw).name, order: 0 }),
      ...extraRpc,
    } as never,
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

it.each(["New conversation in project…", "New conversation in worktree…"])("%s shows why nothing opened for a bot that is only a member", async (label) => {
  const slot = await mount();
  fireEvent.contextMenu(slot.getByText("Mira"));
  fireEvent.click(await slot.findByRole("menuitem", { name: label }));
  const alert = await slot.findByRole("alert");
  expect(alert.textContent).toContain("only a member");
  expect(alert.textContent).toContain("Make it the owner of a project");
  expect(alert.textContent).toContain("personal conversation");
  expect(slot.queryByRole("dialog")).toBeNull();
});

it("keeps focus in the section name input after the menu closes, and saves what is typed", async () => {
  const slot = await mount();
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Section" }));
  const input = slot.getByRole("textbox", { name: "New section name" }) as HTMLInputElement;
  await waitFor(() => expect(slot.queryByRole("menu")).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "Research" } });
  expect(input.value).toBe("Research");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "section_create" && (call.input as { name?: string }).name === "Research")).toBe(true));
});

it("deletes a bot only after a confirm that says what stays and what goes", async () => {
  const slot = await mount([mira], { bot_delete: () => ({ unassignedConversations: 1 }) });
  fireEvent.contextMenu(slot.getByText("Mira"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Delete bot…" }));
  const dialog = await slot.findByRole("dialog", { name: "Delete Mira?" });
  expect(dialog.textContent).toContain("become unassigned chats");
  expect(dialog.textContent).toContain("projects and every conversation history are untouched");
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_delete")).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete bot" }));
  await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "bot_delete").map((call) => call.input)).toEqual([{ botId: "mira" }]));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
});

it("cancelling the delete confirm calls nothing", async () => {
  const slot = await mount();
  fireEvent.contextMenu(slot.getByText("Mira"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Delete bot…" }));
  fireEvent.click(within(await slot.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_delete")).toBe(false);
});

const link = (patch: Partial<HarnessLink> = {}): HarnessLink => ({
  threadId: "next", sourceThreadId: "thread", fromProviderId: "claude-code", providerId: "codex",
  fromModel: "Opus 5.5", model: "gpt-6.2-sol", switchedAt: Date.UTC(2025, 0, 2, 3, 4), reason: "manual", ...patch,
});
const context = (patch: Partial<HarnessContext> = {}): HarnessContext => ({
  execution: { providerId: "claude-code", model: "Opus 5.5", reasoningLevel: "medium" }, environmentId: "env", canSwitch: true, previous: null, next: null, ...patch,
});

it("names the harnesses in the switch marker and keeps the model in the tooltip", async () => {
  const slot = renderSlot({ component: HarnessSwitchMarker }, { threadId: "thread", projectId: "project", environment: null }, { rpc: { harness_context: () => context({ previous: link() }) } as never });
  const label = await slot.findByText("Claude Code to Codex");
  expect(label.textContent).toBe("Claude Code to Codex");
  expect(label.getAttribute("title")).toBe("Claude Code to Codex. Now using gpt-6.2-sol.");
  expect(slot.container.textContent).not.toContain("gpt-6.2-sol");
});

it("explains the real reason the harness switch menu entry is disabled", () => {
  const entry = app.threadActions.find((action) => action.id === "harness-switch")!;
  const detail = (switchBlock: HarnessContext["switchBlock"]) => {
    const item = entry.item({ thread: { id: "t" }, data: { entries: { t: context({ canSwitch: false, switchBlock }) } } } as never) as { detail?: string; disabled?: boolean };
    expect(item.disabled).toBe(true);
    return item.detail;
  };
  expect(detail("continued")).toMatch(/continued in another harness/);
  expect(detail("continued")).not.toMatch(/running/);
  expect(detail("running")).toBe("Unavailable while this conversation is running.");
});

it("starts a new bot with an empty role and shows Assistant only as the placeholder", async () => {
  const slot = await mount();
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Bot" }));
  const editor = await slot.findByRole("dialog", { name: "Create bot" });
  const role = within(editor).getByLabelText("Role") as HTMLInputElement;
  expect(role.value).toBe("");
  expect(role.placeholder).toBe("Assistant");
});
