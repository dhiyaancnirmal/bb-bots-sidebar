// @vitest-environment jsdom
// Regression coverage for BOT-69 review findings in PR #57.
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { backend } from "./backend-fixture";
import { bot, thread } from "./fixtures";
import { buildBotView } from "../lib/bot-view";
import { renderSlot } from "./sidebar-host";

vi.mock("../lib/github-pr", async (original) => ({
  ...await original<typeof import("../lib/github-pr")>(),
  readGithubPullRequest: vi.fn(async () => null),
}));

const app = await loadPluginApp(() => import("../app"));
const registration = app.threadLists[0]!;
const ThreadList = registration.component;
function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function fixture() {
  const host = await backend();
  hosts.push(host);
  host.pluginRpcHandlers.set("tasks/listAllTasks", () => ({ tasks: [] }));
  host.threads.set("split-view", makeThreadResponse({ id: "split-view", projectId: "project", title: "Split View", createdAt: 90 }));
  const orion = await host.create("Orion");
  const vega = await host.create("Vega");
  for (const [id, bot] of [["orion-chat", orion], ["vega-chat", vega]] as const) {
    host.threads.set(id, makeThreadResponse({ id, projectId: "project", title: id, createdAt: 100 }));
    host.store.bind(id, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: id });
  }
  let focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const focus = (value: boolean) => act(() => {
    focused = value;
    window.dispatchEvent(new Event(value ? "focus" : "blur"));
  });
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const done = async (taskKey: string, threadId = "orion-chat") => {
    const result = await host.harness.behavior.callAgentTool("bot_raise", {
      action: "done", taskKey, summary: "Synthetic completed task", proof: "fixture.png", leftOut: "",
    }, { threadId, projectId: "project" });
    expect(JSON.parse(String(result))).toMatchObject({ marked: "done", taskKey });
  };
  const flags = (taskKey: string) => host.bb.storage.database()
    .prepare("SELECT raised_at AS raisedAt, seen_at AS seenAt, reviewed_at AS reviewedAt FROM bot_raises WHERE task_key = ?")
    .get(taskKey) as { raisedAt: number; seenAt: number | null; reviewedAt: number | null };

  function mount(activeThreadId: string | null, onOpened = (input: unknown) => rpc("raises_conversation_opened", input)) {
    const props = { activeThreadId, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), experimental_scrollElement: document.body };
    const slot = renderSlot(registration, props, {
      sidebarThreads: {
        projects: [{ id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }],
        threads: [...host.threads.values()].filter((row) => !row.archivedAt)
          .map((row) => thread(row.id, row.createdAt, { title: row.title ?? row.id })),
      },
      rpc: {
        bots_list: () => rpc("bots_list", null),
        raises_conversation_opened: onOpened,
      } as never,
    });
    return {
      slot,
      select: (id: string) => act(() => slot.lifecycle.rerender(<ThreadList {...props} activeThreadId={id} />)),
      refresh: () => slot.emitRealtime("project-bots-changed", {}),
    };
  }
  return { host, done, flags, focus, mount, rpc };
}

it("ignores background refreshes and another conversation, then clears only the focused bot's green", async () => {
  const f = await fixture();
  f.focus(false);
  const view = f.mount("orion-chat");
  await f.done("DEMO-1");
  await f.done("DEMO-2", "vega-chat");
  await view.refresh();
  await view.slot.findByRole("region", { name: "Needs you" });
  expect(f.flags("DEMO-1").seenAt).toBeNull();

  view.select("vega-chat");
  f.focus(true);
  await waitFor(() => expect(f.flags("DEMO-2").seenAt).not.toBeNull());
  await view.refresh();
  expect(f.flags("DEMO-1").seenAt).toBeNull();
  expect(f.flags("DEMO-2").reviewedAt).toBeNull();

  view.select("orion-chat");
  await waitFor(() => expect(f.flags("DEMO-1").seenAt).not.toBeNull());
  expect(f.flags("DEMO-1").reviewedAt).toBeNull();
  await waitFor(() => expect(view.slot.queryByRole("region", { name: "Needs you" })).toBeNull());
  expect(view.slot.getByRole("button", { name: "Archived" })).toBeTruthy();
  expect(view.slot.getByRole("button", { name: /^Orion/ }).getAttribute("aria-label")).not.toMatch(/done/);
});

it("REPRO: an in-flight open must leave a new green unseen after switching threads", async () => {
  const f = await fixture();
  await f.done("DEMO-1");
  const sdkStarted = withResolvers<void>();
  const releaseSdk = withResolvers<void>();
  const reply = withResolvers<unknown>();
  let holdNextList = false;
  f.host.harness.inspection.sdk.stub("threads.list", async (input: { threadIds?: string[]; archived?: boolean } = {}) => {
    if (holdNextList && input.threadIds?.includes("orion-chat")) {
      holdNextList = false;
      sdkStarted.resolve();
      await releaseSdk.promise;
    }
    return [...f.host.threads.values()].filter((row) =>
      Boolean(row.archivedAt) === (input.archived ?? false) && (!input.threadIds || input.threadIds.includes(row.id)));
  });
  const view = f.mount("vega-chat", async (input) => {
    const result = await f.rpc("raises_conversation_opened", input);
    reply.resolve(result);
    return result;
  });
  await view.slot.findByRole("region", { name: "Needs you" });
  holdNextList = true;
  view.select("orion-chat");
  await sdkStarted.promise;
  try {
    view.select("vega-chat");
    await f.done("DEMO-2");
    await view.refresh();
    expect(f.flags("DEMO-2").seenAt).toBeNull();
  } finally {
    releaseSdk.resolve();
  }
  await act(async () => { await reply.promise; });
  expect(f.flags("DEMO-1").seenAt).not.toBeNull();
  expect(f.flags("DEMO-2")).toMatchObject({ seenAt: null, reviewedAt: null });
});

it("REPRO: opening an archived conversation by its thread URL clears its bot's green", async () => {
  const f = await fixture();
  await f.done("DEMO-1");
  const orion = f.host.threads.get("orion-chat")!;
  f.host.threads.set(orion.id, { ...orion, archivedAt: 200 });
  const onOpened = vi.fn((input: unknown) => f.rpc("raises_conversation_opened", input));
  const view = f.mount("orion-chat", onOpened);
  await view.slot.findByRole("region", { name: "Needs you" });
  // Positive control: the same thread is a valid bot conversation on the server.
  try {
    await waitFor(() => expect(f.flags("DEMO-1").seenAt).not.toBeNull());
  } catch (error) {
    expect(onOpened).not.toHaveBeenCalled();
    expect(await f.rpc("raises_conversation_opened", { threadId: orion.id })).toEqual({ cleared: 1 });
    throw error;
  }
});

it("keeps the Split View chat row and native split action available after a green clears", async () => {
  const f = await fixture();
  await f.done("DEMO-1");
  const view = f.mount("orion-chat");
  await waitFor(() => expect(f.flags("DEMO-1").seenAt).not.toBeNull());
  await waitFor(() => expect(view.slot.queryByRole("region", { name: "Needs you" })).toBeNull());
  fireEvent.contextMenu(view.slot.getByRole("button", { name: /^Split View/ }));
  fireEvent.click(await view.slot.findByRole("menuitem", { name: "Open in split" }));
  expect(view.slot.nativeActionCalls).toContainEqual({ key: "bb--core/open-in-split", threadId: "split-view" });
});

it("a failed conversation keeps its red until the host reports the conversation read", () => {
  const failed = thread("main", 100, { isUnread: true, indicator: "unread-error" });
  const count = (current: typeof failed) => buildBotView({
    bots: [bot], threads: [current], bindings: [{ threadId: "main", botId: bot.id }],
  }).rows[0]!.counts.stuck;
  expect(count(failed)).toBe(1);
  expect(count({ ...failed, isUnread: false, indicator: "none" })).toBe(0);
});
