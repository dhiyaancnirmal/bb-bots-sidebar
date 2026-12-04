import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { unarchiveThread } from "../lib/unarchive";

type Env = { status: string; lifecycle: { phase: string }; hostLifecycle: string; workspaceProvisionType: string };

/**
 * BB's rules from `bb guide thread-lifecycle`: restore is refused while the thread is archived and
 * while its workspace is still there; `canRestoreEnvironment` is true only for an unarchived thread
 * whose workspace was removed and that its provider can rebuild.
 */
function bb({ removed, restoreFails }: { removed: boolean; restoreFails?: string }) {
  const thread = makeThreadResponse({ id: "thr_a", environmentId: "env_a", archivedAt: 1 });
  const environments = new Map<string, Env>([["env_a", removed
    ? { status: "destroyed", lifecycle: { phase: "destroyed" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" }
    : { status: "ready", lifecycle: { phase: "retiring" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" }]]);
  const current = () => environments.get(thread.environmentId!)!;
  const canRestore = () => thread.archivedAt === null && current().lifecycle.phase === "destroyed";
  const calls: string[] = [];
  const metadata: Record<string, string> = {};
  const errors: { seq: number; createdAt: number; type: "system/error"; data: { code: string; message: string; detail: string } }[] = [
    { seq: 4, createdAt: 1, type: "system/error", data: { code: "provider_error", message: "An older turn failed", detail: "Rate limited" } },
  ];
  const host = createFakePluginHost({ pluginId: "bots-sidebar", sdk: {
    threads: {
      unarchive: async () => {
        calls.push("unarchive");
        thread.archivedAt = null;
        if (current().lifecycle.phase === "retiring") current().lifecycle.phase = "active";
        return { ok: true as const };
      },
      get: async () => {
        const seen = { ...thread, canRestoreEnvironment: canRestore() };
        // As on the dev instance: the thread is `starting` right after the restore call, then BB attaches a new worktree.
        if (thread.status === "starting") {
          if (restoreFails) {
            Object.assign(thread, { status: "error" });
            errors.unshift({ seq: 9, createdAt: 2, type: "system/error", data: { code: "thread_provisioning_failed", message: "Provisioning thread failed", detail: restoreFails } });
          } else Object.assign(thread, { status: "idle", environmentId: "env_b" });
        }
        return seen;
      },
      restoreEnvironment: async () => {
        calls.push("restoreEnvironment");
        if (!canRestore()) throw new Error("HTTP 409: Thread environment cannot be restored");
        // As on the dev instance, a provider failure does not reject the call: it shows up once the thread settles.
        if (!restoreFails) environments.set("env_b", { status: "ready", lifecycle: { phase: "active" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" });
        thread.status = "starting";
        return { ...thread, canRestoreEnvironment: false };
      },
      events: { list: async () => errors.slice(0, 1) as never },
      archive: async () => { calls.push("archive"); thread.archivedAt = 2; return { ok: true as const } as never; },
      updatePluginMetadata: async (args: { set?: object }) => { calls.push("updatePluginMetadata"); Object.assign(metadata, args.set); return metadata as never; },
    },
    environments: { get: async ({ environmentId }) => environments.get(environmentId) as never },
  } });
  return { sdk: host.bb.sdk, calls, thread, workspace: current, metadata };
}

describe("Unarchive from the Archived section", () => {
  it("restores a removed, restorable workspace after unarchiving and ends with it live", async () => {
    const fake = bb({ removed: true });
    const steps: string[] = [];
    const result = await unarchiveThread(fake.sdk, "thr_a", (step) => steps.push(step));
    expect(fake.calls).toEqual(["unarchive", "restoreEnvironment"]);
    expect(steps).toEqual(["unarchiving", "restoring"]);
    expect(result).toEqual({ workspace: "restored" });
    expect(fake.thread).toMatchObject({ archivedAt: null, status: "idle", environmentId: "env_b" });
    expect(fake.workspace()).toMatchObject({ status: "ready", lifecycle: { phase: "active" } });
  });

  it("does not restore a thread whose workspace is still there", async () => {
    const fake = bb({ removed: false });
    const result = await unarchiveThread(fake.sdk, "thr_a");
    expect(fake.calls).toEqual(["unarchive"]);
    expect(result).toEqual({ workspace: "kept" });
  });

  it("says why when the restore fails, and puts the thread back in Archived recorded as failed", async () => {
    const fake = bb({ removed: true, restoreFails: "Path is not a git repository: /repos/pixel-ui" });
    const result = await unarchiveThread(fake.sdk, "thr_a");
    const reason = "Its workspace could not be rebuilt: Path is not a git repository: /repos/pixel-ui";
    expect(result).toEqual({ workspace: "lost", reason });
    // A thread left unarchived with no workspace sits in Chats where it can't take a message and drops out of Archived.
    expect(fake.calls).toEqual(["unarchive", "restoreEnvironment", "archive", "updatePluginMetadata"]);
    expect(fake.thread.archivedAt).not.toBeNull();
    expect(fake.metadata).toEqual({ restoreFailed: reason });
  });
});

describe("Continue in a new thread", () => {
  // A fresh module per test: what one page remembers must not stand in for what BB has stored.
  const load = async () => { vi.resetModules(); return import("../lib/unarchive"); };
  function personalBb({ continuation }: { continuation?: string } = {}) {
    const spawned: string[] = [];
    const metadata = new Map<string, Record<string, string>>(continuation ? [[continuation, { continues: "thr_old" }]] : []);
    const live = new Set(["thr_old", "thr_other", ...(continuation ? [continuation] : [])]);
    const sdk = {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (!live.has(threadId)) throw new Error("HTTP 404: Thread not found");
          return { id: threadId, environmentId: null, status: "idle", canRestoreEnvironment: false, providerId: "claude-code", title: "Sprint notes" };
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Record<string, string> }) => { metadata.set(threadId, { ...metadata.get(threadId), ...set }); },
        list: async ({ archived }: { archived?: boolean }) => archived ? [] : [...live].map((id, index) => ({ id, createdAt: index })),
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: readonly string[] }) =>
          ({ threads: threadIds.filter((id) => metadata.has(id)).map((threadId) => ({ threadId, metadata: metadata.get(threadId)! })) }),
        defaultExecutionOptions: async () => null,
        spawn: async (args: { pluginMetadata?: Record<string, string> }) => {
          const id = `thr_new_${spawned.length + 1}`;
          spawned.push(id); live.add(id); metadata.set(id, { ...args.pluginMetadata });
          return { id };
        },
      },
      environments: { get: async () => { throw new Error("HTTP 404"); } },
    };
    return { sdk: sdk as never, spawned, metadata };
  }

  it("after a reload, finds a continuation whose record on the old thread never got written, instead of spawning another", async () => {
    const { continueInNewThread } = await load();
    const fake = personalBb({ continuation: "thr_earlier" });
    expect(await continueInNewThread(fake.sdk, "thr_old", { projectId: "proj_personal", hostId: null })).toBe("thr_earlier");
    expect(fake.spawned).toEqual([]);
    expect(fake.metadata.get("thr_old")).toEqual({ continuedIn: "thr_earlier" });
  });

  it("tags the new thread with the one it continues when it spawns it", async () => {
    const { continueInNewThread } = await load();
    const fake = personalBb();
    expect(await continueInNewThread(fake.sdk, "thr_old", { projectId: "proj_personal", hostId: null })).toBe("thr_new_1");
    expect(fake.metadata.get("thr_new_1")).toEqual({ continues: "thr_old" });
    expect(fake.metadata.get("thr_old")).toEqual({ continuedIn: "thr_new_1" });
  });
});
