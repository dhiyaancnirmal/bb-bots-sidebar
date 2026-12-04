/**
 * Unarchive a thread and give it back a workspace it can run in.
 *
 * Archiving retires a thread's environment, and a managed worktree is removed from disk after the
 * provider's grace window. Unarchiving alone does not rebuild it, so the next message would fail with
 * "Its workspace was removed". BB can rebuild some workspaces (`threads.restoreEnvironment`), but only
 * once the thread is unarchived and only while `canRestoreEnvironment` is true. That flag is false while
 * the workspace still exists, and false when BB cannot rebuild it (a personal workspace, a gone machine).
 * The restore call returns while the thread is still `starting`; the new workspace is attached a moment later.
 * When the provider fails (on the dev instance: the project's repo had moved), the call still resolves, the
 * thread settles in `error`, and the reason is a new `system/error` event (`data.detail`) in its event log.
 */

type Thread = { canRestoreEnvironment: boolean; environmentId: string | null; status: string };
type Environment = {
  status: string;
  lifecycle: { phase: string };
  hostLifecycle: string;
  workspaceProvisionType: string | null;
};

type ErrorEvent = { seq: number; data: unknown };

/** The slice of the SDK this needs; the server's `bb.sdk` and the app's `useSdk()` both fit. */
export interface UnarchiveSdk {
  threads: {
    unarchive(args: { threadId: string }): Promise<unknown>;
    get(args: { threadId: string }): Promise<Thread>;
    restoreEnvironment(args: { threadId: string }): Promise<unknown>;
    events: { list(args: { threadId: string; types: readonly ["system/error"]; order: "desc"; limit: string }): Promise<readonly ErrorEvent[]> };
  };
  environments: { get(args: { environmentId: string }): Promise<Environment> };
}

export type UnarchiveStep = "unarchiving" | "restoring";

export type UnarchiveResult =
  /** The workspace was still there, or BB rebuilt it: the thread is ready to open. */
  | { workspace: "kept" | "restored" }
  /** The thread is unarchived, but it has no workspace and BB could not give it one. */
  | { workspace: "lost"; reason: string };

function removed(environment: Environment) {
  return environment.lifecycle.phase === "destroyed" || environment.status === "destroyed";
}

/** Why BB cannot rebuild this workspace, in words for the row. */
function unrestorableReason(environment: Environment) {
  if (environment.hostLifecycle !== "active") return "Its machine is no longer connected to BB, so its workspace can't be rebuilt.";
  if (environment.workspaceProvisionType === "personal") return "Its personal workspace was removed, and BB can't rebuild a personal workspace.";
  return "Its workspace was removed, and BB can't rebuild this kind of workspace.";
}

/** BB's own message, without the transport prefix ("HTTP 409: "). */
function plain(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^(?:Error: )?HTTP \d+:\s*/, "").trim() || "BB gave no reason.";
}

const SETTLE_POLLS = 120;
const SETTLE_INTERVAL_MS = 500;

/** The thread once BB has finished attaching its new workspace, or null if it is still starting after a minute. */
async function settled(sdk: UnarchiveSdk, threadId: string) {
  for (let poll = 0; poll < SETTLE_POLLS; poll++) {
    const thread = await sdk.threads.get({ threadId });
    if (thread.status !== "starting") return thread;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
  }
  return null;
}

/** The thread's newest `system/error` event. */
async function latestError(sdk: UnarchiveSdk, threadId: string) {
  const [event] = await sdk.threads.events.list({ threadId, types: ["system/error"], order: "desc", limit: "1" });
  if (!event) return null;
  const data = (event.data ?? {}) as { detail?: unknown; message?: unknown };
  const text = typeof data.detail === "string" && data.detail ? data.detail : typeof data.message === "string" ? data.message : "";
  return { seq: event.seq, text };
}

export async function unarchiveThread(sdk: UnarchiveSdk, threadId: string, onStep: (step: UnarchiveStep) => void = () => {}): Promise<UnarchiveResult> {
  onStep("unarchiving");
  await sdk.threads.unarchive({ threadId });
  const thread = await sdk.threads.get({ threadId });
  if (thread.canRestoreEnvironment) {
    onStep("restoring");
    const before = await latestError(sdk, threadId);
    try { await sdk.threads.restoreEnvironment({ threadId }); }
    catch (error) { return { workspace: "lost", reason: `Its workspace could not be rebuilt: ${plain(error)}` }; }
    const after = await settled(sdk, threadId);
    // Still starting after a minute: BB is still working on it, and the open thread shows its progress.
    if (!after) return { workspace: "restored" };
    const rebuilt = after.environmentId ? await sdk.environments.get({ environmentId: after.environmentId }) : null;
    if (after.status !== "error" && rebuilt?.status === "ready") return { workspace: "restored" };
    const failure = await latestError(sdk, threadId);
    const why = failure && failure.seq !== before?.seq && failure.text ? failure.text : "BB did not say why. Open the thread to see its error.";
    return { workspace: "lost", reason: `Its workspace could not be rebuilt: ${why}` };
  }
  if (!thread.environmentId) return { workspace: "kept" };
  const environment = await sdk.environments.get({ environmentId: thread.environmentId });
  return removed(environment) ? { workspace: "lost", reason: unrestorableReason(environment) } : { workspace: "kept" };
}
