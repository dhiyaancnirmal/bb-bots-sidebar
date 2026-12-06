// @vitest-environment jsdom
import { createElement, useState } from "react";
import type { NewThreadComposerProps, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract } from "../contract";
import { personalProjectId, thread } from "./fixtures";

const composer = vi.hoisted(() => ({ props: null as NewThreadComposerProps | null, simulateProject: null as ((projectless: boolean) => void) | null }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, experimental_NewThreadComposer: (props: NewThreadComposerProps) => {
    composer.props = props;
    const [projectless, setProjectless] = useState(props.defaultProjectId === "personal");
    composer.simulateProject = setProjectless;
    return createElement("div", { "data-testid": "new-thread-composer" },
      createElement("button", { "aria-label": `Project: ${projectless ? "No project" : "Synthetic"}`, onClick: () => setProjectless((current) => !current) }, projectless ? "No project" : "Synthetic"));
  } };
});
const app = await loadPluginApp(() => import("../app"));
beforeEach(() => localStorage.clear());
afterEach(async () => { cleanup(); composer.props = null; localStorage.clear(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const macbook = { id: "host-macbook", name: "Testbook", connected: true };
const otherMachine = { id: "host-other", name: "Other machine", connected: true };
const project = { id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" };
const projectCheckout = { type: "provider", environmentProviderId: "project-checkout", inputs: {}, machine: { type: "existing", hostId: macbook.id } } as const;
const personalOnMacbook = { type: "host", hostId: macbook.id, workspace: { type: "personal" } } as const;

async function mount(options: {
  activeProjectId?: string | null;
  setting?: string;
  connected?: boolean;
  groupBy?: "agent" | "project" | "machine";
  threads?: PluginSidebarThread[];
  hosts?: typeof macbook[];
} = {}) {
  if (options.groupBy) localStorage.setItem("bots:view-prefs", JSON.stringify({ groupBy: options.groupBy }));
  const hosts = options.hosts ?? [{ ...macbook, connected: options.connected ?? true }];
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: options.activeProjectId ?? null, isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    settings: { newChatMachine: options.setting ?? macbook.name },
    sidebarThreads: { projects: [project], threads: options.threads ?? [thread("loose", 1, { title: "Loose chat" })] },
    rpc: { bots_list: () => rpcContract.bots_list.output.parse({ bots: [], hosts, sections: [], projects: [{ id: project.id, name: project.name }], threadBindings: [], warnings: [], personalProjectId }) },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

async function openChat(slot: Awaited<ReturnType<typeof mount>>, name: string | RegExp) {
  fireEvent.click(slot.getByRole("button", { name }));
  await slot.findByRole("dialog", { name: "New chat" });
  if (!composer.props) throw new Error("Missing composer");
  return composer.props;
}

it.each([
  ["with a project active", "project", projectCheckout],
  ["with no project active", null, personalOnMacbook],
])("the Chats plus seeds the configured machine %s", async (_label, activeProjectId, environment) => {
  const slot = await mount({ activeProjectId });
  const props = await openChat(slot, "New chat");
  expect(props.defaultProjectId).toBe(activeProjectId ?? personalProjectId);
  expect(props.defaultEnvironment).toEqual(environment);
});

it("New chat in a project group seeds the configured machine for that project", async () => {
  const slot = await mount({ groupBy: "project" });
  const props = await openChat(slot, "New chat in Synthetic");
  expect(props.defaultProjectId).toBe(project.id);
  expect(props.defaultEnvironment).toEqual(projectCheckout);
});

it("changing the project inside the dialog re-seeds the same machine with a project checkout", async () => {
  const slot = await mount();
  await openChat(slot, "New chat");
  expect(composer.props?.defaultEnvironment).toEqual(personalOnMacbook);
  if (!composer.simulateProject) throw new Error("Missing composer project control");
  fireEvent.click(slot.getByRole("button", { name: "Project: No project" }));
  await waitFor(() => expect(composer.props?.defaultEnvironment).toEqual(projectCheckout));
});

it("New chat in a machine group keeps that machine rather than the configured one", async () => {
  const loose = thread("loose", 1, { title: "Loose chat", projectId: personalProjectId, host: { id: otherMachine.id, name: otherMachine.name } });
  const slot = await mount({ groupBy: "machine", threads: [loose], hosts: [macbook, otherMachine] });
  const props = await openChat(slot, `New chat in ${otherMachine.name}`);
  expect(props.defaultProjectId).toBe(personalProjectId);
  expect(props.defaultEnvironment).toEqual({ type: "host", hostId: otherMachine.id, workspace: { type: "personal" } });
});

it.each([
  ["", true],
  ["missing-machine", true],
  [macbook.name, false],
])("falls back to BB's default when the configured machine is unavailable (%s, connected=%s)", async (setting, connected) => {
  const slot = await mount({ setting, connected, activeProjectId: project.id });
  expect((await openChat(slot, "New chat")).defaultEnvironment).toBeUndefined();
});
