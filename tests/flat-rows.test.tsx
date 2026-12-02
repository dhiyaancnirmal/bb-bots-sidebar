// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import { projectColor, projectMonogram, threadIdentity } from "../lib/thread-identity";

const app = await loadPluginApp(() => import("../app"));
beforeEach(() => localStorage.clear());
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null, linkedProjectIds: ["store"] };
const project = (id: string, name: string) => ({ id, name, isPersonal: false, href: `/projects/${id}`, settingsHref: `/projects/${id}/settings` });
const projects = [project("store", "storefront"), project("api", "api-gateway"), project("docs", "docs-site")];
const providers = [
  { id: "acp-claude-code", displayName: "Claude Code", logoUrl: "/api/v1/system/providers/acp-claude-code/logo", icon: undefined },
  { id: "acp-codex", displayName: "Codex", logoUrl: null, icon: undefined },
] as never;

const threads = (patch: Record<string, Partial<PluginSidebarThread>> = {}): PluginSidebarThread[] => [
  thread("bot-pinned", 500, { title: "Redesign the cart drawer", projectId: "store", providerId: "acp-claude-code", isPinned: true, pinnedAt: 500, isUnread: true }),
  thread("chat-pinned", 450, { title: "Pinned chat about retries", projectId: "api", providerId: "acp-codex", isPinned: true, pinnedAt: 450 }),
  thread("idle-1", 300, { title: "Worker: token bucket tests", projectId: "api", providerId: "acp-claude-code" }),
  thread("idle-2", 290, { title: "Worker: sidebar nav", projectId: "docs", providerId: "acp-claude-code" }),
  thread("unread-1", 280, { title: "Broken anchors report", projectId: "docs", providerId: "acp-codex", isUnread: true }),
  thread("working-1", 270, { title: "Worker: image CDN fix", projectId: "store", providerId: "acp-claude-code", status: "active", runtimeStatus: "active", indicator: "runtime" }),
].map((row) => ({ ...row, ...patch[row.id] }));
const bindings = [{ botId: "orion", threadId: "bot-pinned" }];

async function mount(options: { threads?: PluginSidebarThread[] } = {}) {
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: "store", isCompactViewport: false, onNavigate: vi.fn(), searchQuery: "" }, {
    sidebarThreads: { projects, threads: options.threads ?? threads() },
    providers: { status: "ready", providers },
    sdk: { system: { uiPreferences: { list: async () => ({ preferences: {} }) } } } as never,
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: projects.map(({ id, name }) => ({ id, name })), threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [] }),
    },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}
type Slot = Awaited<ReturnType<typeof mount>>;
const chooseView = async (slot: Slot, name: string) => {
  fireEvent.keyDown(slot.getByRole("button", { name: /^View/ }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitemradio", { name }));
};
const rowOf = (slot: Slot, title: string) => slot.getByRole("button", { name: new RegExp(`^${title}`) });
const lead = (row: HTMLElement) => row.querySelector(".ob-flat-lead")!;
const trailing = (row: HTMLElement) => row.querySelector(".ob-flat-state");

it("derives a two-letter monogram and a colour that depends only on the project id", () => {
  expect(projectMonogram("api-gateway")).toBe("AG");
  expect(projectMonogram("docs-site")).toBe("DS");
  expect(projectMonogram("storefront")).toBe("ST");
  expect(projectMonogram("")).toBe("");
  expect(projectColor("project-a")).toBe(projectColor("project-a"));
  expect(new Set(["p1", "p2", "p3", "p4", "p5", "p6"].map(projectColor)).size).toBeGreaterThan(3);
});

it("names the harness from the provider directory, from the id when it is missing, and nothing when nothing is known", () => {
  const known = new Map([["acp-claude-code", { displayName: "Claude Code", logoUrl: "/logo", icon: null }]]);
  const named = threadIdentity({ projectId: "store", providerId: "acp-claude-code" }, new Map([["store", { name: "storefront" }]]), known);
  expect(named).toMatchObject({ monogram: "ST", projectName: "storefront", label: "storefront · Claude Code", harness: { name: "Claude Code", logoUrl: "/logo", letter: "C" } });
  const unlisted = threadIdentity({ projectId: "store", providerId: "acp-mystery-agent" }, new Map([["store", { name: "storefront" }]]), new Map());
  expect(unlisted.harness).toMatchObject({ name: "Mystery Agent", logoUrl: null, letter: "M" });
  expect(threadIdentity({ projectId: "gone", providerId: "" }, new Map(), new Map())).toMatchObject({ monogram: "", color: null, harness: null, label: "" });
});

for (const view of ["Status", "None"] as const) {
  it(`${view}: a chat leads with its project tile and harness, not a status glyph`, async () => {
    const slot = await mount();
    await chooseView(slot, view);
    const idle = rowOf(slot, "Worker: token bucket tests");
    expect(lead(idle).querySelector(".ob-identity-tile")!.textContent).toBe("AG");
    expect(lead(idle).querySelector(".ob-identity-harness")!.querySelector("[data-provider-logo]")).toBeTruthy();
    expect(lead(idle).querySelector(".ob-thread-state, .ob-thread-unread")).toBeNull();
    // Another project is another monogram; another harness without a logo falls back to its letter.
    const codex = rowOf(slot, "Broken anchors report");
    expect(lead(codex).querySelector(".ob-identity-tile")!.textContent).toBe("DS");
    expect(lead(codex).querySelector(".ob-identity-harness")!.textContent).toBe("C");
    expect(lead(idle).querySelector(".ob-identity")!.getAttribute("style")).not.toBe(lead(codex).querySelector(".ob-identity")!.getAttribute("style"));
  });

  it(`${view}: status is a trailing slot; an idle chat has none and reserves no width`, async () => {
    const slot = await mount();
    await chooseView(slot, view);
    expect(trailing(rowOf(slot, "Worker: token bucket tests"))).toBeNull();
    expect(trailing(rowOf(slot, "Worker: sidebar nav"))).toBeNull();
    const unread = rowOf(slot, "Broken anchors report");
    expect(trailing(unread)!.querySelector(".ob-thread-unread")).toBeTruthy();
    expect(Array.from(unread.children).map((child) => child.className)).toEqual(["ob-flat-lead", "ob-thread-title", "ob-thread-icon ob-flat-state", "ob-thread-time"]);
    expect(trailing(rowOf(slot, "Worker: image CDN fix"))!.querySelector(".ob-thread-state[data-kind='working']")).toBeTruthy();
  });
}

for (const view of ["Project", "Status", "None"] as const) {
  it(`${view}: a pinned bot conversation is the bot's full row; a pinned chat stays a thread row`, async () => {
    const slot = await mount();
    await chooseView(slot, view);
    const pinned = slot.getByRole("region", { name: "Pinned" });
    const botRow = within(pinned).getByRole("button", { name: /^Orion, Frontend designer\. Redesign the cart drawer/ });
    expect(botRow.classList.contains("agent-row")).toBe(true);
    expect(botRow.querySelector(".agent-row-name")!.textContent).toBe("Orion");
    expect(botRow.querySelector(".agent-role-badge")!.textContent).toBe("Frontend designer");
    expect(botRow.querySelector(".agent-row-preview")!.textContent).toBe("Redesign the cart drawer");
    expect(botRow.querySelector(".agent-row-time")).toBeTruthy();
    expect((botRow.querySelector(".bot-avatar") as HTMLElement).style.width).toBe("46px");
    expect(botRow.querySelector(".agent-row-agent-status-unread")).toBeTruthy();
    expect(within(pinned).getByRole("button", { name: /^Pinned chat about retries/ }).classList.contains("ob-chat-row")).toBe(true);
    expect(botRow.classList.contains("ob-chat-row")).toBe(false);
  });
}

it("Agent: chats in the Chats list lead with project and harness and end with their status", async () => {
  const slot = await mount();
  const row = rowOf(slot, "Broken anchors report");
  expect(row.querySelector(".ob-flat-lead .ob-identity-tile")!.textContent).toBe("DS");
  expect(row.querySelector(".ob-flat-state .ob-thread-unread")).toBeTruthy();
  expect(trailing(rowOf(slot, "Worker: sidebar nav"))).toBeNull();
});
