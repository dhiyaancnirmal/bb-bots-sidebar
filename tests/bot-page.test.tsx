// @vitest-environment jsdom
import { createElement } from "react";
import type { NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata } from "../contract";
import { bot, personalProjectId, request, thread } from "./fixtures";
import { parseBotRoute } from "../components/ob/bot-page";

const composer = vi.hoisted(() => ({ props: null as NewThreadComposerProps | null }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, experimental_NewThreadComposer: (props: NewThreadComposerProps) => { composer.props = props; return createElement("div", { "data-testid": "new-thread-composer" }); } };
});
const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); composer.props = null; await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null, launchPreset: { execution: null, workspace: "checkout", initialPrompt: "Start with the failing tests." } };
const lyra: BotMetadata = { ...bot, id: "lyra", name: "Lyra", role: "Release manager", mainThreadId: null };
const rows = [thread("o1", 300, { title: "Plan the empty state" }), thread("o2", 200, { title: "Tidy the settings page" }), thread("l1", 100, { title: "Draft release notes" })];
const bindings = [{ botId: "orion", threadId: "o1" }, { botId: "orion", threadId: "o2" }, { botId: "lyra", threadId: "l1" }];
const panel = () => app.navPanels.find((entry) => entry.path === "bots")!;
const rpc = {
  bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion, lyra], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [{ botId: "orion", projectId: "project" }] }),
  bot_prepare: (raw: unknown) => [orion, lyra].find((entry) => entry.id === rpcContract.bot_prepare.input.parse(raw).botId)!,
};
const options = { sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: rows }, rpc };

it("registers one Bots page with its own sidebar, title and badge hooks", () => {
  expect(panel()).toMatchObject({ id: "bots", title: "Bots", path: "bots" });
  expect(panel().experimental_sidebar).toBeTypeOf("function");
  expect(panel().experimental_usePageTitle).toBeTypeOf("function");
  expect(panel().experimental_useBadge).toBeTypeOf("function");
});

it("reads the route as botId and threadId", () => {
  expect(parseBotRoute("")).toEqual({ botId: null, threadId: null });
  expect(parseBotRoute("orion")).toEqual({ botId: "orion", threadId: null });
  expect(parseBotRoute("orion/o2")).toEqual({ botId: "orion", threadId: "o2" });
  expect(parseBotRoute("/orion/o2/")).toEqual({ botId: "orion", threadId: "o2" });
});

it("shows the bot's identity and its threads as tabs, with the open one selected", async () => {
  const slot = renderSlot(panel(), { subPath: "orion/o2" }, options);
  await slot.findByRole("heading", { name: "Orion" });
  expect(slot.getByText("Frontend designer")).toBeTruthy();
  const tabs = slot.getAllByRole("tab");
  expect(tabs.map((tab) => tab.querySelector(".ob-tab-title")?.textContent)).toEqual(["Plan the empty state", "Tidy the settings page"]);
  expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
  fireEvent.click(tabs[0]!);
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "bots", options: { subPath: "orion/o1" } });
});

it("starts a conversation from the page: seeds the bot's preset and creates it through the bot", async () => {
  const slot = renderSlot(panel(), { subPath: "orion" }, { ...options, rpc: { ...rpc, conversation_create: () => ({ threadId: "created" }) } });
  await slot.findByTestId("new-thread-composer");
  expect(composer.props).toMatchObject({ defaultProjectId: "project", initialPrompt: "Start with the failing tests.", defaultEnvironment: { type: "host", hostId: "host" } });
  await composer.props!.onSubmit(request);
  const create = slot.inspection.rpcCalls.find((call) => call.method === "conversation_create");
  expect(create?.input).toMatchObject({ botId: "orion", makeMain: false });
  await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "orion/created" } }));
});

it("asks for a bot when the route names none", async () => {
  const slot = renderSlot(panel(), { subPath: "" }, options);
  expect(await slot.findByText("Choose a bot")).toBeTruthy();
});

it("lists bots in the panel sidebar and opens a bot page from a row", async () => {
  const Sidebar = panel().experimental_sidebar!;
  const slot = renderSlot({ component: Sidebar }, { subPath: "orion" }, options);
  fireEvent.click(await slot.findByRole("button", { name: /^Lyra, Release manager/ }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "lyra/l1" } });
  fireEvent.click(slot.getByRole("button", { name: "New conversation with Lyra" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "lyra" } });
  expect(slot.queryByRole("button", { name: /^Threads/ })).toBeNull();
});
