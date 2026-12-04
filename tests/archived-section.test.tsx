// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { ArchivedSection } from "../components/ob/archived-section";
import { thread } from "./fixtures";

afterEach(() => cleanup());

const projects = [
  { id: "proj_personal", name: "Personal", isPersonal: true, href: "/", settingsHref: "/" },
  { id: "acme", name: "acme-web", isPersonal: false, href: "/projects/acme", settingsHref: "/projects/acme/settings" },
];

/**
 * BB as the dev instance showed it: `canRestoreEnvironment` is false while archived, and true after unarchive
 * only for a removed worktree. A removed personal workspace is never restorable.
 */
function mount(row: PluginSidebarThread, environment: Record<string, unknown>, branches: string[] = []) {
  const calls: string[] = [];
  const spawned: Record<string, unknown>[] = [];
  const live = new Map<string, ReturnType<typeof makeThreadResponse>>();
  let archived = true;
  let restored = false;
  const metadata = new Map<string, Record<string, string>>();
  const onOpen = vi.fn();
  const slot = renderSlot({ component: ArchivedSection }, { onOpen }, {
    sidebarThreads: {
      projects, threads: [row],
      experimental_archived: { status: "ready", hasNextPage: false, isFetchingNextPage: false, isFetchNextPageError: false, fetchNextPage: async () => {} },
    },
    sdk: {
      threads: {
        unarchive: async () => { calls.push("unarchive"); archived = false; return { ok: true as const }; },
        archive: async () => { calls.push("archive"); archived = true; return { ok: true as const }; },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Record<string, string> }) => {
          calls.push("updatePluginMetadata");
          metadata.set(threadId, { ...metadata.get(threadId), ...set });
          return metadata.get(threadId);
        },
        get: async ({ threadId }: { threadId: string }) => live.get(threadId) ?? makeThreadResponse({
          id: row.id, projectId: row.projectId, providerId: "claude-code", title: row.title, environmentId: restored ? "env_rebuilt" : "env_old", archivedAt: archived ? 100 : null,
          canRestoreEnvironment: !archived && !restored && environment.workspaceProvisionType === "managed-worktree",
        }),
        restoreEnvironment: async () => { calls.push("restoreEnvironment"); restored = true; return makeThreadResponse({ id: row.id, status: "idle" }); },
        defaultExecutionOptions: async () => ({ model: "claude-haiku-5-5", reasoningLevel: "low", serviceTier: "default", permissionMode: "accept-edits", source: "client/thread/start" }),
        spawn: async (args: Record<string, unknown>) => {
          calls.push("spawn"); spawned.push(args);
          const created = makeThreadResponse({ id: `thr_next${spawned.length > 1 ? spawned.length : ""}`, projectId: args.projectId as string, status: "starting", environmentId: "env_new" });
          live.set(created.id, created);
          return created;
        },
        events: { list: async () => [] },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => (environmentId === "env_rebuilt"
          ? { id: environmentId, hostId: "host_home", projectId: row.projectId, status: "ready", lifecycle: { phase: "active" }, hostLifecycle: "active", ...environment }
          : { id: "env_old", hostId: "host_home", projectId: row.projectId, status: "destroyed", lifecycle: { phase: "destroyed" }, hostLifecycle: "active", ...environment }) as never,
      },
      projects: { branches: async ({ query }: { query?: string }) => ({ branches: branches.filter((branch) => !query || branch.includes(query)) }) as never },
    } as never,
  });
  fireEvent.click(slot.getByRole("button", { name: "Archived" }));
  return { slot, calls, spawned, live, onOpen, isArchived: () => archived };
}

it("a row BB can't rebuild offers Continue in a new thread, which opens a new thread in Personal linking the old one, with no explanation on the row; the old thread stays archived and a second press opens the same thread", async () => {
  const row = thread("thr_notes", 100, {
    title: "Sprint planning notes", projectId: "proj_personal", isArchived: true, archivedAt: 100, host: { id: "host_home", name: "Studio" },
    environment: { id: "env_old", name: null, branchName: null, path: null, isWorktree: false, providerId: "personal-workspace", workspaceDisplayKind: null },
  });
  const { slot, calls, spawned, live, onOpen, isArchived } = mount(row, { workspaceProvisionType: "personal", branchName: null });
  const button = await slot.findByRole("button", { name: "Continue Sprint planning notes in a new thread" });
  fireEvent.click(button);
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith("thr_next"));
  expect(slot.queryByRole("button", { name: "Unarchive Sprint planning notes" })).toBeNull();
  expect(spawned).toEqual([expect.objectContaining({
    projectId: "proj_personal", providerId: "claude-code", model: "claude-haiku-5-5",
    environment: { type: "host", hostId: "host_home", workspace: { type: "personal" } },
    prompt: expect.stringMatching(/^Continue from @thread:thr_notes\b/),
  })]);
  expect(live.get("thr_next")).toMatchObject({ projectId: "proj_personal", environmentId: "env_new" });
  // The old thread stays archived, so Chats shows only the new one; it never got a restore.
  expect(calls).toEqual(["spawn", "updatePluginMetadata"]);
  expect(isArchived()).toBe(true);
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.queryByText(/removed|can.t be rebuilt|rebuild/i)).toBeNull();
  // Pressing it again opens that continuation instead of starting a second copy.
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2));
  expect(onOpen).toHaveBeenLastCalledWith("thr_next");
  expect(spawned).toHaveLength(1);
});

// BB's git-worktree provider deletes a removed worktree's branch itself when it holds no unpushed work (and keeps
// it when it does), so a removed worktree whose branch is gone is the ordinary case: Unarchive must not ask.
it("unarchives and restores a removed worktree whose branch BB already cleaned up, without asking first", async () => {
  const row = thread("thr_copy", 100, { title: "Onboarding copy pass", projectId: "acme", isArchived: true, archivedAt: 100, host: { id: "host_home", name: "Studio" } });
  const { slot, calls, onOpen } = mount(row, { workspaceProvisionType: "managed-worktree", branchName: "bb/onboarding-copy-pass" }, ["main"]);
  fireEvent.click(await slot.findByRole("button", { name: "Unarchive Onboarding copy pass" }));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith("thr_copy"));
  expect(calls).toEqual(["unarchive", "restoreEnvironment"]);
  expect(slot.queryByRole("alert")).toBeNull();
});

it("a row whose project the sidebar doesn't list shows only when it was archived, with the year once it isn't this year's", async () => {
  const lastYear = new Date(new Date().getFullYear() - 1, 2, 14, 9, 30).getTime();
  const row = thread("thr_gone", lastYear, { title: "Migrate billing exports", projectId: "proj_deleted", isArchived: true, archivedAt: lastYear, host: { id: "host_home", name: "Studio" } });
  const { slot } = mount(row, { workspaceProvisionType: "managed-worktree", status: "ready", lifecycle: { phase: "active" } });
  const item = (await slot.findByRole("button", { name: "Unarchive Migrate billing exports" })).closest("li")!;
  expect(item.textContent).not.toMatch(/Personal/);
  expect(item.textContent).toContain(String(new Date(lastYear).getFullYear()));
});
