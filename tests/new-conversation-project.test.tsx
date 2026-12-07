// @vitest-environment jsdom
import { createElement } from "react";
import type { NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type ProjectOwner } from "../contract";
import { bot, personalProjectId } from "./fixtures";

// Which project and machine a bot's first chat opens on. Synthetic bots, projects and machines.
const composer = vi.hoisted(() => ({ props: null as NewThreadComposerProps | null }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, experimental_NewThreadComposer: (props: NewThreadComposerProps) => { composer.props = props; return createElement("div", { "data-testid": "new-thread-composer" }); } };
});
const app = await loadPluginApp(() => import("../app"));
beforeEach(() => localStorage.clear());
afterEach(async () => { cleanup(); composer.props = null; localStorage.clear(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const laptop = { id: "host-laptop", name: "Laptop", connected: true };
const server = { id: "host-server", name: "Server", connected: true };
// Atlas has a checkout on both machines; Studies only on the laptop.
const projects = [{ id: "atlas", name: "Atlas", hostIds: [laptop.id, server.id] }, { id: "studies", name: "Studies", hostIds: [laptop.id] }];
const idle = (overrides: Partial<BotMetadata>): BotMetadata => ({ ...bot, mainThreadId: null, linkedProjectIds: [], legacyProjectId: null, hostId: laptop.id, ...overrides });
const unmanaged = (hostId: string) => ({ type: "host", hostId, workspace: { type: "unmanaged", path: null } });

async function mount(bots: BotMetadata[], projectOwners: ProjectOwner[] = [], groupBy: "agent" | "project" = "agent") {
  localStorage.setItem("bots:view-prefs", JSON.stringify({ groupBy }));
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: projects.map(({ id, name }) => ({ id, name, isPersonal: false, href: `/projects/${id}`, settingsHref: `/projects/${id}/settings` })), threads: [] },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots, hosts: [laptop, server], sections: [], projects, threadBindings: [], warnings: [], personalProjectId, projectOwners }),
      bot_prepare: (raw: unknown) => bots.find((entry) => entry.id === rpcContract.bot_prepare.input.parse(raw).botId)!,
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

async function startChat(scope: HTMLElement, name: string) {
  fireEvent.click(within(scope).getByRole("button", { name: new RegExp(`^${name}`) }));
  await waitFor(() => expect(composer.props).not.toBeNull());
  return composer.props!;
}

it("starts a member bot's chat in the project group it was clicked in, not Personal", async () => {
  const member = idle({ id: "member", name: "Member", linkedProjectIds: ["studies"] });
  const owner = idle({ id: "owner", name: "Owner", linkedProjectIds: ["studies"] });
  const slot = await mount([member, owner], [{ projectId: "studies", botId: "owner" }], "project");
  const props = await startChat(slot.getByRole("region", { name: "Studies" }), "Member");
  expect(props.defaultProjectId).toBe("studies");
  expect(props.defaultEnvironment).toEqual(unmanaged(laptop.id));
});

it("lets the clicked project group win over the bot's other owned project", async () => {
  // Owner order seats the bot under Studies; link order would otherwise pick Atlas.
  const both = idle({ id: "both", name: "Both", linkedProjectIds: ["atlas", "studies"] });
  const slot = await mount([both], [{ projectId: "studies", botId: "both" }, { projectId: "atlas", botId: "both" }], "project");
  const props = await startChat(slot.getByRole("region", { name: "Studies" }), "Both");
  expect(props.defaultProjectId).toBe("studies");
});

it("starts a linked, non-owner bot in its linked project from the Agent view", async () => {
  const member = idle({ id: "member", name: "Member", linkedProjectIds: ["atlas"] });
  const slot = await mount([member, idle({ id: "owner", name: "Owner", linkedProjectIds: ["atlas"] })], [{ projectId: "atlas", botId: "owner" }]);
  const props = await startChat(slot.container, "Member");
  expect(props.defaultProjectId).toBe("atlas");
  expect(props.defaultEnvironment).toEqual(unmanaged(laptop.id));
});

it("opens on the project's own machine when the bot's machine has no checkout of it", async () => {
  const remote = idle({ id: "remote", name: "Remote", linkedProjectIds: ["studies"], hostId: server.id });
  const props = await startChat((await mount([remote])).container, "Remote");
  expect(props.defaultProjectId).toBe("studies");
  expect(props.defaultEnvironment).toEqual(unmanaged(laptop.id));
});

it("keeps the bot's machine when the project has a checkout there too", async () => {
  const remote = idle({ id: "remote", name: "Remote", linkedProjectIds: ["atlas"], hostId: server.id });
  expect((await startChat((await mount([remote])).container, "Remote")).defaultEnvironment).toEqual(unmanaged(server.id));
});

it("prefers an owned project over an earlier linked one, and starts a projectless bot in Personal", async () => {
  const owner = idle({ id: "owner", name: "Owner", linkedProjectIds: ["atlas", "studies"] });
  expect((await startChat((await mount([owner], [{ projectId: "studies", botId: "owner" }])).container, "Owner")).defaultProjectId).toBe("studies");
  cleanup(); composer.props = null;
  const loner = idle({ id: "loner", name: "Loner" });
  const props = await startChat((await mount([loner])).container, "Loner");
  expect(props.defaultProjectId).toBe(personalProjectId);
  expect(props.defaultEnvironment).toEqual({ type: "host", hostId: laptop.id, workspace: { type: "personal" } });
});
