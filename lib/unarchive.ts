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
 * A removed worktree's branch is usually gone too: at teardown BB deletes it when it holds no unpushed work and
 * keeps it when it does, so the restore re-creates it from base with nothing lost. Work is lost only if someone
 * deletes a kept branch by hand later, and BB's records can't show that: the environment keeps no head SHA, no
 * branch-cleanup result (teardown_message stays null) and no pull request state once it is removed. So nothing
 * here warns about a deleted branch (docs/spikes/BOT-63.md).
 */

type Thread = { canRestoreEnvironment: boolean; environmentId: string | null; status: string };
type Environment = {
  hostId: string;
  projectId: string;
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

/** What `continueInNewThread` also needs. Plugin metadata is this plugin's own, per thread. */
export interface ContinueSdk extends UnarchiveSdk {
  threads: UnarchiveSdk["threads"] & {
    archive(args: { threadId: string }): Promise<unknown>;
    defaultExecutionOptions(args: { threadId: string }): Promise<{ model: string; reasoningLevel: string; permissionMode: string } | null>;
    spawn(args: ContinueSpawn): Promise<{ id: string }>;
    getPluginMetadata(args: { threadId: string }): Promise<Record<string, unknown>>;
    updatePluginMetadata(args: { threadId: string; set: Record<string, string> }): Promise<unknown>;
  };
}

/** The old thread's metadata key naming the thread that continues it. */
const CONTINUED_IN = "continuedIn";

type ContinueSpawn = {
  projectId: string;
  title?: string;
  prompt: string;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: "accept-edits" | "auto" | "full";
  environment: { type: "project-default" } | { type: "host"; hostId: string; workspace: { type: "personal" } };
};

export type UnarchiveStep = "unarchiving" | "restoring";

export type UnarchiveResult =
  /** The workspace was still there, or BB rebuilt it: the thread is ready to open. */
  | { workspace: "kept" | "restored" }
  /** The thread is unarchived, but it has no workspace and BB could not give it one. */
  | { workspace: "lost"; reason: string };

function removed(environment: Environment) {
  return environment.lifecycle.phase === "destroyed" || environment.status === "destroyed";
}

/** Why BB cannot rebuild this workspace, in one short line. */
function unrestorableReason(environment: Environment) {
  if (environment.hostLifecycle !== "active") return "Its machine is gone.";
  if (environment.workspaceProvisionType === "personal") return "Its personal workspace was removed.";
  return "Its workspace was removed and can't be rebuilt.";
}

/**
 * Known before unarchiving: BB never rebuilds a removed personal workspace or one whose machine is gone
 * (`canRestoreEnvironment` is false for them once unarchived, and stays false while archived for everyone).
 * Null when Unarchive can bring the workspace back, or the workspace is still there.
 */
export async function cannotRebuild(sdk: Pick<UnarchiveSdk, "environments">, environmentId: string) {
  const environment = await sdk.environments.get({ environmentId });
  if (!removed(environment)) return null;
  return environment.hostLifecycle !== "active" || environment.workspaceProvisionType === "personal" ? unrestorableReason(environment) : null;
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

/**
 * The first message of the continuation, in BB's own "Continue in new thread" shape: BB links the mention,
 * and this plugin's handoff routing keeps a bot's conversation with its bot (lib/handoff-source.ts).
 */
export function continuePrompt(threadId: string) {
  return `Continue from @thread:${threadId}\n\nThat thread's workspace was removed and BB can't rebuild it. Read that conversation first (bb thread log ${threadId}), then carry on from where it stopped.`;
}

/** The thread that already continues this one, if it still exists. */
async function continuation(sdk: ContinueSdk, threadId: string) {
  const metadata = await sdk.threads.getPluginMetadata({ threadId }).catch(() => null);
  const next = metadata?.[CONTINUED_IN];
  if (typeof next !== "string" || !next) return null;
  return sdk.threads.get({ threadId: next }).then(() => next, () => null);
}

/**
 * When BB can't give a thread a workspace back, nothing can: a thread with no workspace takes no message,
 * can't be forked, and no call gives it a new environment (docs/spikes/BOT-63.md). So start a new thread in
 * the Personal project (always, even for a project thread), on the old thread's harness and model, whose first
 * message links the old one. The old thread stays archived, so only the new one shows in Chats, and its
 * metadata names the new one: pressing Continue again opens that thread instead of starting a second copy.
 * `rearchive` puts back a thread this row unarchived for a restore that then failed.
 */
export async function continueInNewThread(sdk: ContinueSdk, threadId: string, personal: { projectId: string; hostId: string | null }, options: { rearchive?: boolean } = {}) {
  const existing = await continuation(sdk, threadId);
  if (existing) return existing;
  const old = await sdk.threads.get({ threadId }) as Thread & { providerId?: string; title?: string | null; titleFallback?: string | null; archivedAt?: number | null };
  const environment = old.environmentId ? await sdk.environments.get({ environmentId: old.environmentId }).catch(() => null) : null;
  const hostId = environment?.hostLifecycle === "active" ? environment.hostId : personal.hostId;
  const execution = await sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
  const title = old.title || old.titleFallback || undefined;
  const created = await sdk.threads.spawn({
    projectId: personal.projectId,
    ...(title ? { title } : {}),
    prompt: continuePrompt(threadId),
    ...(old.providerId ? { providerId: old.providerId } : {}),
    ...(execution ? { model: execution.model, reasoningLevel: execution.reasoningLevel, permissionMode: execution.permissionMode as ContinueSpawn["permissionMode"] } : {}),
    environment: hostId ? { type: "host", hostId, workspace: { type: "personal" } } : { type: "project-default" },
  });
  await sdk.threads.updatePluginMetadata({ threadId, set: { [CONTINUED_IN]: created.id } }).catch(() => {});
  if (options.rearchive && !old.archivedAt) await sdk.threads.archive({ threadId }).catch(() => {});
  return created.id;
}
