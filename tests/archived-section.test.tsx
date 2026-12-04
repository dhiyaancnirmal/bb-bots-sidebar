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
  const onOpen = vi.fn();
  const slot = renderSlot({ component: ArchivedSection }, { onOpen }, {
    sidebarThreads: {
      projects, threads: [row],
      experimental_archived: { status: "ready", hasNextPage: false, isFetchingNextPage: false, isFetchNextPageError: false, fetchNextPage: async () => {} },
    },
    sdk: {
      threads: {
        unarchive: async () => { calls.push("unarchive"); archived = false; return { ok: true as const }; },
        get: async ({ threadId }: { threadId: string }) => live.get(threadId) ?? makeThreadResponse({
          id: row.id, projectId: row.projectId, providerId: "claude-code", title: row.title, environmentId: "env_old", archivedAt: archived ? 100 : null,
          canRestoreEnvironment: !archived && environment.workspaceProvisionType === "managed-worktree",
        }),
        restoreEnvironment: async () => { calls.push("restoreEnvironment"); return makeThreadResponse({ id: row.id, status: "idle" }); },
        defaultExecutionOptions: async () => ({ model: "claude-haiku-5-5", reasoningLevel: "low", serviceTier: "default", permissionMode: "accept-edits", source: "client/thread/start" }),
        spawn: async (args: Record<string, unknown>) => {
          calls.push("spawn"); spawned.push(args);
          const created = makeThreadResponse({ id: "thr_next", projectId: args.projectId as string, status: "starting", environmentId: "env_new" });
          live.set(created.id, created);
          return created;
        },
        events: { list: async () => [] },
      },
      environments: { get: async () => ({ id: "env_old", hostId: "host_home", projectId: row.projectId, status: "destroyed", lifecycle: { phase: "destroyed" }, hostLifecycle: "active", ...environment }) as never },
      projects: { branches: async ({ query }: { query?: string }) => ({ branches: branches.filter((branch) => !query || branch.includes(query)) }) as never },
    } as never,
  });
  fireEvent.click(slot.getByRole("button", { name: "Archived" }));
  return { slot, calls, spawned, live, onOpen };
}

it("a row BB can't rebuild offers Continue in a new thread, which opens a new thread in Personal linking the old one, with no explanation on the row", async () => {
  const row = thread("thr_notes", 100, {
    title: "Sprint planning notes", projectId: "proj_personal", isArchived: true, archivedAt: 100, host: { id: "host_home", name: "Studio" },
    environment: { id: "env_old", name: null, branchName: null, path: null, isWorktree: false, providerId: "personal-workspace", workspaceDisplayKind: null },
  });
  const { slot, calls, spawned, live, onOpen } = mount(row, { workspaceProvisionType: "personal", branchName: null });
  fireEvent.click(await slot.findByRole("button", { name: "Continue Sprint planning notes in a new thread" }));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith("thr_next"));
  expect(slot.queryByRole("button", { name: "Unarchive Sprint planning notes" })).toBeNull();
  expect(spawned).toEqual([expect.objectContaining({
    projectId: "proj_personal", providerId: "claude-code", model: "claude-haiku-5-5",
    environment: { type: "host", hostId: "host_home", workspace: { type: "personal" } },
    prompt: expect.stringMatching(/^Continue from @thread:thr_notes\b/),
  })]);
  expect(live.get("thr_next")).toMatchObject({ projectId: "proj_personal", environmentId: "env_new" });
  // The old thread leaves the Archived list; it never got a restore.
  expect(calls).toEqual(["spawn", "unarchive"]);
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.queryByText(/removed|can.t be rebuilt|rebuild/i)).toBeNull();
});

it("asks in one line before restoring a worktree whose branch was deleted, then restores", async () => {
  const row = thread("thr_copy", 100, { title: "Onboarding copy pass", projectId: "acme", isArchived: true, archivedAt: 100, host: { id: "host_home", name: "Studio" } });
  const { slot, calls } = mount(row, { workspaceProvisionType: "managed-worktree", branchName: "bb/onboarding-copy-pass" }, ["main"]);
  fireEvent.click(await slot.findByRole("button", { name: "Unarchive Onboarding copy pass" }));
  expect((await slot.findByRole("alert")).textContent).toBe("Its branch was deleted. The rebuilt copy starts empty.");
  expect(calls).toEqual([]);
  fireEvent.click(slot.getByRole("button", { name: "Restore Onboarding copy pass anyway" }));
  await waitFor(() => expect(calls).toEqual(["unarchive", "restoreEnvironment"]));
});
