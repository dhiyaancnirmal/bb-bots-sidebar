import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { unarchiveThread } from "../lib/unarchive";

type Env = { status: string; lifecycle: { phase: string }; hostLifecycle: string; workspaceProvisionType: string };

/**
 * BB's rules from `bb guide thread-lifecycle`: restore is refused while the thread is archived and
 * while its workspace is still there; `canRestoreEnvironment` is true only for an unarchived thread
 * whose workspace was removed and that its provider can rebuild.
 */
function bb({ removed, restoreError }: { removed: boolean; restoreError?: string }) {
  const thread = makeThreadResponse({ id: "thr_a", environmentId: "env_a", archivedAt: 1 });
  const environments = new Map<string, Env>([["env_a", removed
    ? { status: "destroyed", lifecycle: { phase: "destroyed" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" }
    : { status: "ready", lifecycle: { phase: "retiring" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" }]]);
  const current = () => environments.get(thread.environmentId!)!;
  const canRestore = () => thread.archivedAt === null && current().lifecycle.phase === "destroyed";
  const calls: string[] = [];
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
        if (thread.status === "starting") Object.assign(thread, { status: "idle", environmentId: "env_b" });
        return seen;
      },
      restoreEnvironment: async () => {
        calls.push("restoreEnvironment");
        if (!canRestore()) throw new Error("HTTP 409: Thread environment cannot be restored");
        if (restoreError) throw new Error(restoreError);
        environments.set("env_b", { status: "ready", lifecycle: { phase: "active" }, hostLifecycle: "active", workspaceProvisionType: "managed-worktree" });
        thread.status = "starting";
        return { ...thread, canRestoreEnvironment: false };
      },
    },
    environments: { get: async ({ environmentId }) => environments.get(environmentId) as never },
  } });
  return { sdk: host.bb.sdk, calls, thread, workspace: current };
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

  it("says why when the restore fails", async () => {
    const fake = bb({ removed: true, restoreError: "HTTP 409: Branch bb/fix-login was deleted" });
    const result = await unarchiveThread(fake.sdk, "thr_a");
    expect(fake.calls).toEqual(["unarchive", "restoreEnvironment"]);
    expect(result).toEqual({ workspace: "lost", reason: "Its workspace could not be rebuilt: Branch bb/fix-login was deleted" });
  });
});
