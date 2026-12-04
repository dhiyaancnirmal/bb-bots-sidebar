// @vitest-environment jsdom
// The BOT-67 review repros for PR #56, kept as regression tests: paging, Chats during a rebuild, continuation
// reuse, recovery after a failed restore, and one continuation per archived thread. Selectors and texts follow the
// compact one-line rows on this branch.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import { bot, thread } from "./fixtures";

const hook = vi.hoisted(() => ({ useSnapshot: null as null | ((archived: boolean) => unknown) }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...await importOriginal<typeof import("@get-bb/plugin-sdk/app")>(),
  experimental_useSidebarThreads: (options?: { experimental_lifecycles?: string[] }) =>
    hook.useSnapshot!(options?.experimental_lifecycles?.includes("archived") ?? false),
}));
const app = await loadPluginApp(() => import("../app"));
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const projects = [
  { id: "personal", name: "Personal", isPersonal: true, href: "/", settingsHref: "/" },
  { id: "project", name: "Synthetic", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" },
];
const oldId = "thr_old";
const title = "Review synthetic workspace";
const host = { id: "host", name: "Synthetic Studio" };

function fixture({ personal = false, count = 1, fail = false, concurrent = false, failMetadataWrite = false } = {}) {
  const date = Date.now() - 1_000;
  const row = thread(oldId, date, {
    title, projectId: personal ? "personal" : "project", isArchived: true, archivedAt: date, host,
    ...(personal ? { environment: { id: "old", providerId: "personal-workspace", name: null, branchName: null, path: null, isWorktree: false, workspaceDisplayKind: null } } : {}),
  });
  const db = makeThreadResponse({
    id: oldId, title, projectId: row.projectId, environmentId: row.environment?.id, status: "idle", archivedAt: date, providerId: "pi",
  });
  const others = Array.from({ length: count - 1 }, (_, i) => thread(`thr_${i + 1}`, date - i - 1, {
    title: `Archived fixture ${i + 1}`, isArchived: true, archivedAt: date - i - 1,
  }));
  const activeChat = thread("thr_chat", date - 10_000, { title: "Synthetic active chat" });
  const metadata: Record<string, string> = {};
  const spawned: { id: string; prompt: string; projectId: string }[] = [];
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  type Snapshot = { status: "ready"; threads: PluginSidebarThread[]; projects: typeof projects };
  let archived: Snapshot & {
    experimental_archived: {
      status: "ready"; hasNextPage: boolean; isFetchingNextPage: boolean;
      isFetchNextPageError: boolean; fetchNextPage: () => Promise<void>;
    };
  };
  let active: Snapshot & { sections: never[]; experimental_hosts: typeof host[] };
  let page = 50;
  const publish = () => {
    const archivedThreads = [...(db.archivedAt === null ? [] : [row]), ...others];
    archived = {
      status: "ready", projects, threads: archivedThreads.slice(0, page),
      experimental_archived: {
        status: "ready", hasNextPage: page < archivedThreads.length, isFetchingNextPage: false, isFetchNextPageError: false,
        fetchNextPage: async () => { page += 50; publish(); },
      },
    };
    active = {
      status: "ready", projects, sections: [], experimental_hosts: [host],
      threads: [activeChat, ...(db.archivedAt === null ? [{ ...row, archivedAt: null, isArchived: false, status: db.status }] : []),
        ...spawned.map(({ id }) => thread(id, Date.now(), { title, projectId: "personal" }))],
    };
    listeners.forEach((listener) => listener());
  };
  publish();
  hook.useSnapshot = (isArchive) => useSyncExternalStore(subscribe, () => isArchive ? archived : active);

  let settle: () => void;
  const started = new Promise<void>((resolve) => { settle = resolve; });
  let release: () => void;
  const moreThanOneClick = new Promise<void>((resolve) => { release = resolve; });
  let metadataReads = 0;
  const sdk = {
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === oldId) return { ...db, canRestoreEnvironment: db.archivedAt === null && !personal && db.environmentId !== "rebuilt" };
        if (spawned.some(({ id }) => id === threadId)) return makeThreadResponse({ id: threadId, projectId: "personal" });
        throw new Error("HTTP 404: Thread is missing");
      },
      unarchive: async () => { calls.push("unarchive"); db.archivedAt = null; publish(); return { ok: true }; },
      restoreEnvironment: async () => {
        calls.push("restore");
        db.status = "starting";
        publish();
        void started.then(() => {
          db.status = fail ? "error" : "idle";
          if (!fail) db.environmentId = "rebuilt";
          publish();
        });
        return { ...db };
      },
      events: { list: async () => db.status === "error" ? [{ seq: 7, data: { detail: "Project path is temporarily unavailable" } }] : [] },
      getPluginMetadata: async () => {
        const snapshot = { ...metadata };
        if (concurrent && ++metadataReads <= 2) {
          if (metadataReads === 2) release!();
          await moreThanOneClick;
        }
        return snapshot;
      },
      updatePluginMetadata: async ({ set }: { set: Record<string, string> }) => {
        if (failMetadataWrite && spawned.length === 1) throw new Error("HTTP 503: Temporary metadata write failure");
        return Object.assign(metadata, set);
      },
      defaultExecutionOptions: async () => null,
      spawn: async ({ prompt, projectId }: { prompt: string; projectId: string }) => {
        const id = `thr_new_${spawned.length + 1}`;
        spawned.push({ id, prompt, projectId });
        publish();
        return makeThreadResponse({ id, projectId });
      },
    },
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({
      hostId: host.id, projectId: row.projectId, hostLifecycle: "active",
      status: environmentId === "rebuilt" ? "ready" : "destroyed",
      lifecycle: { phase: environmentId === "rebuilt" ? "active" : "destroyed" },
      workspaceProvisionType: personal ? "personal" : "managed-worktree",
    }) },
    system: { uiPreferences: { list: async () => ({ preferences: {} }) } },
  };
  const mount = () => renderSlot(app.threadLists[0]!, {
    activeThreadId: null, activeProjectId: "project", isCompactViewport: false, onNavigate: vi.fn(), searchQuery: "",
  }, {
    sdk: sdk as never,
    rpc: { bots_list: () => rpcContract.bots_list.output.parse({
      bots: [{ ...bot, name: "Synthetic bot", mainThreadId: null }], hosts: [{ ...host, connected: true }],
      projects: projects.map(({ id, name }) => ({ id, name })), sections: [], threadBindings: [],
      warnings: [], personalProjectId: "personal", projectOwners: [],
    }) },
  });
  return { mount, db, spawned, calls, finishRestore: () => settle!() };
}

function openArchive(slot: ReturnType<ReturnType<typeof fixture>["mount"]>) {
  fireEvent.click(within(slot.container).getByRole("button", { name: "Archived" }));
  return within(slot.container).getByRole("region", { name: "Archived" });
}

function save(name: string, node: HTMLElement) {
  const output = process.env.BOT67_OUTPUT;
  if (output) writeFileSync(join(output, `${name}.html`), node.outerHTML);
}

it("pages 515 archived rows in order, 50 at a time", async () => {
  const f = fixture({ count: 515 });
  const slot = f.mount();
  const ui = within(slot.container);
  await ui.findByRole("button", { name: /^Synthetic bot/ });
  expect(slot.container.querySelectorAll(".ob-archived-line")).toHaveLength(0);
  const section = openArchive(slot);
  const rows = () => section.querySelectorAll(".ob-archived-line");
  const sectionUi = within(section);
  expect(rows()).toHaveLength(50);
  for (let batch = 2; batch <= 11; batch++) {
    fireEvent.click(sectionUi.getByText("Show more", { exact: true }));
    await waitFor(() => expect(rows()).toHaveLength(Math.min(50 * batch, 515)));
  }
  expect(sectionUi.queryByRole("button", { name: "Show more" })).toBeNull();
  expect(Array.from(rows()).map(li => li.querySelector(".ob-thread-title")?.textContent)).toEqual([
    title, ...Array.from({ length: 514 }, (_, i) => `Archived fixture ${i + 1}`),
  ]);
});

it("unarchives in one press, shows the thread in Chats during rebuild, then opens the restored thread", async () => {
  const f = fixture();
  const slot = f.mount();
  const ui = within(slot.container);
  const section = openArchive(slot);
  fireEvent.click(within(section).getByRole("button", { name: `Unarchive ${title}` }));
  await waitFor(() => expect(f.db.status).toBe("starting"));
  const chatsHeader = ui.getByRole("button", { name: /^Chats/ }).closest(".ob-section-head");
  const chats = chatsHeader?.nextElementSibling as HTMLElement;
  expect(await within(chats).findByRole("button", { name: new RegExp(title) })).toBeTruthy();
  expect((await within(section).findByRole("status")).textContent).toBe("Restoring…");
  expect(ui.queryByRole("dialog")).toBeNull();
  expect(slot.inspection.navigateCalls).toHaveLength(0);
  save("restoring", slot.container);
  f.finishRestore();
  await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: oldId }));
  expect(f.db).toMatchObject({ environmentId: "rebuilt", status: "idle", archivedAt: null });
  expect(f.calls).toEqual(["unarchive", "restore"]);
});

it("reopens the saved continuation after a sidebar remount, preserving the archived source", async () => {
  const f = fixture({ personal: true });
  const click = async (slot: ReturnType<typeof f.mount>) => {
    const section = openArchive(slot);
    const button = await within(section).findByRole("button", { name: `Continue ${title} in a new thread` });
    expect(within(section).queryByText(/workspace was removed/)).toBeNull();
    expect(within(slot.container).queryByRole("dialog")).toBeNull();
    save("continue", slot.container);
    fireEvent.focus(button);
    expect((await slot.findByRole("tooltip")).textContent).toBe("Continue in a new thread");
    fireEvent.blur(button);
    fireEvent.click(button);
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thr_new_1" }));
  };
  const first = f.mount();
  await click(first);
  first.unmount();
  const remounted = f.mount();
  await click(remounted);
  expect(f.spawned).toEqual([{ id: "thr_new_1", projectId: "personal", prompt: expect.stringContaining(`Continue from @thread:${oldId}`) }]);
  expect(f.db.archivedAt).not.toBeNull();
});

it("REPRO: failed restore keeps a recovery action in Archived after reopening the sidebar", async () => {
  const f = fixture({ fail: true });
  const first = f.mount();
  const section = openArchive(first);
  fireEvent.click(within(section).getByRole("button", { name: `Unarchive ${title}` }));
  await waitFor(() => expect(f.db.status).toBe("starting"));
  f.finishRestore();
  await within(section).findByRole("button", { name: `Continue ${title} in a new thread` });
  save("failed-before-reopen", first.container);
  first.unmount();
  const second = f.mount();
  const reopened = openArchive(second);
  await within(second.container).findByRole("button", { name: /^Synthetic bot/ });
  save("failed-after-reopen", second.container);
  const recovery = within(reopened).queryByRole("button", { name: /Unarchive Review synthetic workspace|Continue Review synthetic workspace in a new thread/ });
  expect(recovery, `Archived contains "${reopened.textContent}" after the failed restore`).toBeTruthy();
});

it("REPRO: one archived source gets one continuation even when two windows click together", async () => {
  const f = fixture({ personal: true, concurrent: true });
  const first = f.mount();
  const second = f.mount();
  const action = (slot: ReturnType<typeof f.mount>) =>
    within(openArchive(slot)).findByRole("button", { name: `Continue ${title} in a new thread` });
  const firstButton = await action(first);
  const secondButton = await action(second);
  fireEvent.click(firstButton);
  fireEvent.click(secondButton);
  await waitFor(() => {
    expect(first.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread" });
    expect(second.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread" });
  });
  save("duplicate-continuations", first.container);
  expect(f.spawned.map(({ id }) => id)).toEqual(["thr_new_1"]);
});

it("REPRO: a second press reuses the first continuation after a transient metadata write failure", async () => {
  const f = fixture({ personal: true, failMetadataWrite: true });
  const slot = f.mount();
  const section = openArchive(slot);
  const button = await within(section).findByRole("button", { name: `Continue ${title} in a new thread` });
  fireEvent.click(button);
  await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thr_new_1" }));
  fireEvent.click(button);
  await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(2));
  expect(f.spawned.map(({ id }) => id)).toEqual(["thr_new_1"]);
});
