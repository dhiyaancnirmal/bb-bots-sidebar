// @vitest-environment jsdom
// bot_raise "decide": a red decision marker on the bot's row and in Needs you, read out by name.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { rpcContract, type BotMetadata, type RaiseCount } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import { countsLabel, hasCounts, hasRed } from "../lib/bot-view";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Eng lead", mainThreadId: null };

async function mount(counts: RaiseCount[]) {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const props = { activeThreadId: null, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body };
  const slot = renderSlot(app.threadLists[0]!, props, {
    sidebarThreads: { projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [thread("o1", 100, { title: "Checkout plan" })] },
    rpc: {
      bots_list: () => rpcContract.bots_list.output.parse({ bots: [orion], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Synthetic" }], threadBindings: [{ botId: "orion", threadId: "o1" }], warnings: [], personalProjectId, projectOwners: [], raiseCounts: counts }),
      raises_conversation_opened: () => ({ cleared: 0 }),
    } as never,
  });
  await waitFor(() => expect(slot.queryByText("Loading…")).toBeNull());
  return slot;
}

it("reads a decision as red, and names it", () => {
  const counts = { done: 0, questions: 0, stuck: 0, decide: 2 };
  expect(hasCounts(counts)).toBe(true);
  expect(hasRed(counts)).toBe(true);
  expect(countsLabel(counts)).toBe("2 decisions needed");
  expect(countsLabel({ done: 1, questions: 0, stuck: 1, decide: 1 })).toBe("1 done, 1 stuck, 1 decision needed");
  expect(hasRed({ done: 1, questions: 2, stuck: 0 })).toBe(false);
});

it("shows a red decision marker on the bot in Needs you, before its other counts", async () => {
  const slot = await mount([{ botId: "orion", done: 1, stuck: 0, doneAt: 10, stuckAt: 0, decide: 1, decideAt: 20 }]);
  const strip = slot.getByRole("region", { name: "Needs you" });
  const marker = strip.querySelector('.ob-count[data-kind="decision"]');
  expect(marker?.getAttribute("title")).toBe("1 decision needed");
  expect(Array.from(strip.querySelectorAll(".ob-count")).map((node) => node.getAttribute("data-kind"))).toEqual(["decision", "done"]);
  expect(slot.getAllByRole("button", { name: /Orion.*1 decision needed/ }).length).toBeGreaterThan(0);
});
