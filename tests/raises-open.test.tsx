// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type RaiseCount } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const ThreadList = app.threadLists[0]!.component;
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Frontend designer", mainThreadId: null };
const green = (doneAt = 10): RaiseCount => ({ botId: "orion", done: 1, stuck: 0, doneAt, stuckAt: 0 });
let focused = true;
beforeEach(() => {
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});

async function mount(options: { activeThreadId?: string | null; counts?: RaiseCount[] } = {}) {
  let counts = options.counts ?? [];
  const opened: string[] = [];
  const props = { activeThreadId: options.activeThreadId ?? null, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body };
  const slot = renderSlot(app.threadLists[0]!, props, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [thread("o1", 100, { title: "Design review" })] },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: [{ botId: "orion", threadId: "o1" }], warnings: [], personalProjectId, projectOwners: [], raiseCounts: counts }),
      raises_conversation_opened: (raw: unknown) => {
        const input = raw as { threadId: string };
        opened.push(input.threadId);
        const cleared = input.threadId === "o1" && counts.some((entry) => entry.botId === "orion" && entry.done > 0) ? 1 : 0;
        if (cleared) counts = counts.filter((entry) => entry.botId !== "orion");
        return { cleared };
      },
    } as never,
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return {
    slot, opened, props,
    async arrive(next: RaiseCount[]) {
      counts = next;
      await slot.emitRealtime("project-bots-changed", {});
    },
  };
}

it("opening a bot's focused conversation clears its green count from the strip and row", async () => {
  const { slot, opened, props } = await mount({ counts: [green()] });
  expect(slot.getByRole("region", { name: "Needs you" })).toBeTruthy();
  expect(opened).toEqual([]);
  act(() => slot.lifecycle.rerender(<ThreadList {...props} activeThreadId="o1" />));
  await waitFor(() => expect(opened).toEqual(["o1"]));
  await waitFor(() => expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull());
  expect(slot.getByRole("button", { name: /^Orion/ }).getAttribute("aria-label")).not.toMatch(/done/);
});

it("clears a green that arrives while its focused conversation is already open", async () => {
  const { slot, opened, arrive } = await mount({ activeThreadId: "o1" });
  expect(opened).toEqual([]);
  await arrive([green(20)]);
  await waitFor(() => expect(opened).toEqual(["o1"]));
  await waitFor(() => expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull());
});

it("waits for the window to be focused before clearing a green on the open conversation", async () => {
  focused = false;
  const { slot, opened } = await mount({ activeThreadId: "o1", counts: [green()] });
  expect(slot.getByRole("region", { name: "Needs you" })).toBeTruthy();
  expect(opened).toEqual([]);
  focused = true;
  act(() => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(opened).toEqual(["o1"]));
  await waitFor(() => expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull());
});
