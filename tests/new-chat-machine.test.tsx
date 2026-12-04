// @vitest-environment jsdom
import { createElement } from "react";
import type { NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract } from "../contract";
import { personalProjectId, thread } from "./fixtures";

const composer = vi.hoisted(() => ({ props: null as NewThreadComposerProps | null }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, experimental_NewThreadComposer: (props: NewThreadComposerProps) => {
    composer.props = props;
    return createElement("div", { "data-testid": "new-thread-composer" });
  } };
});
const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); composer.props = null; await new Promise((resolve) => setTimeout(resolve, 0)); });

async function openNewChat(setting: string, connected = true) {
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate: vi.fn(), searchQuery: "" }, {
    settings: { newChatMachine: setting },
    sidebarThreads: { projects: [], threads: [thread("loose", 1, { title: "Loose chat" })] },
    rpc: { bots_list: () => rpcContract.bots_list.output.parse({ bots: [], hosts: [{ id: "host-macbook", name: "Testbook", connected }], sections: [], projects: [], threadBindings: [], warnings: [], personalProjectId }) },
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  fireEvent.click(slot.getByRole("button", { name: "New chat" }));
  await slot.findByRole("dialog", { name: "New chat" });
  if (!composer.props) throw new Error("Missing composer");
  return composer.props;
}

it.each([
  ["Testbook", true, { type: "host", hostId: "host-macbook", workspace: { type: "personal" } }],
  ["", true, undefined],
  ["missing-machine", true, undefined],
  ["Testbook", false, undefined],
])("the header New chat target only carries a connected configured machine (%s, connected=%s)", async (setting, connected, environment) => {
  expect((await openNewChat(setting, connected)).defaultEnvironment).toEqual(environment);
});
