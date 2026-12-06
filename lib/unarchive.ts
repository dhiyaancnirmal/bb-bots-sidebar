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

type Thread = { canRestoreEnvironment: boolean; environmentId: string | null; status: string; providerId?: string; title?: string | null; titleFallback?: string | null };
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
export type UnarchiveSdk = {
  threads: {
    unarchive(args: { threadId: string }): Promise<unknown>;
    get(args: { threadId: string }): Promise<Thread>;
    restoreEnvironment(args: { threadId: string }): Promise<unknown>;
    events: { list(args: { threadId: string; types: readonly ["system/error"]; order: "desc"; limit: string }): Promise<readonly ErrorEvent[]> };
    archive(args: { threadId: string }): Promise<unknown>;
    updatePluginMetadata(args: { threadId: string; set?: Record<string, string>; remove?: string[] }): Promise<unknown>;
  };
  environments: { get(args: { environmentId: string }): Promise<Environment> };
};

/** What `continueInNewThread` also needs. Plugin metadata is this plugin's own, per thread. */
export type ContinueSdk = UnarchiveSdk & {
  threads: UnarchiveSdk["threads"] & {
    defaultExecutionOptions(args: { threadId: string }): Promise<{ model: string; reasoningLevel: string; permissionMode: NonNullable<ContinueSpawn["permissionMode"]> } | null>;
    spawn(args: ContinueSpawn): Promise<{ id: string }>;
    getPluginMetadata(args: { threadId: string }): Promise<Record<string, unknown>>;
    list(args: { projectId: string; archived: boolean; limit: number }): Promise<readonly { id: string; createdAt?: number }[]>;
    experimental_listPluginMetadata(args: { threadIds: readonly string[] }): Promise<{ threads: readonly { threadId: string; metadata: Record<string, unknown> }[] }>;
  };
};

/** This plugin's metadata keys: on the old thread, the thread continuing it and why its last restore failed; on the new one, the thread it continues. */
const CONTINUED_IN = "continuedIn";
const CONTINUES = "continues";
export const RESTORE_FAILED = "restoreFailed";

/** Runs an SDK call whose failure must not stop the flow (and an SDK that lacks the call). */
async function quietly(call: () => Promise<unknown>) {
  try { await call(); } catch { /* best effort */ }
}

/**
 * Nothing worked: put the thread back in Archived, where its row offers Continue in a new thread (and Unarchive
 * again), and record why, so the row still offers both after a reload. A thread left unarchived with no workspace
 * would sit in Chats where it can't take a message, and the Archived list would no longer show it.
 */
async function shelve(sdk: UnarchiveSdk, threadId: string, reason: string): Promise<UnarchiveResult> {
  await quietly(() => sdk.threads.archive({ threadId }));
  await quietly(() => sdk.threads.updatePluginMetadata({ threadId, set: { [RESTORE_FAILED]: reason } }));
  return { workspace: "lost", reason };
}

type ContinueSpawn = {
  projectId: string;
  title?: string;
  prompt: string;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: "accept-edits" | "auto" | "full";
  environment: { type: "project-default" } | { type: "host"; hostId: string; workspace: { type: "personal" } };
  pluginMetadata?: Record<string, string>;
};

export type UnarchiveStep = "unarchiving" | "restoring";

export type UnarchiveResult =
  /** The workspace was still there, or BB rebuilt it: the thread is ready to open. */
  | { workspace: "kept" | "restored" }
  /** BB could not give it a workspace: the thread is back in Archived, recorded as failed. */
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
  const text = message.replace(/^(?:Error: )?HTTP \d+:\s*/, "").trim();
  return text !== "" ? text : "BB gave no reason.";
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
  const event = (await sdk.threads.events.list({ threadId, types: ["system/error"], order: "desc", limit: "1" })).at(0);
  if (!event) return null;
  const field = (key: string): unknown => typeof event.data === "object" && event.data !== null ? Reflect.get(event.data, key) : undefined;
  const detail = field("detail");
  const message = field("message");
  const text = typeof detail === "string" && detail !== "" ? detail : typeof message === "string" ? message : "";
  return { seq: event.seq, text };
}

export async function unarchiveThread(sdk: UnarchiveSdk, threadId: string, onStep: (step: UnarchiveStep) => void = () => undefined): Promise<UnarchiveResult> {
  onStep("unarchiving");
  await sdk.threads.unarchive({ threadId });
  const thread = await sdk.threads.get({ threadId });
  if (thread.canRestoreEnvironment) {
    onStep("restoring");
    const before = await latestError(sdk, threadId);
    try { await sdk.threads.restoreEnvironment({ threadId }); }
    catch (error) { return shelve(sdk, threadId, `Its workspace could not be rebuilt: ${plain(error)}`); }
    const after = await settled(sdk, threadId);
    // Still starting after a minute: BB is still working on it, and the open thread shows its progress.
    if (!after) return { workspace: "restored" };
    const rebuilt = after.environmentId !== null && after.environmentId !== "" ? await sdk.environments.get({ environmentId: after.environmentId }) : null;
    if (after.status !== "error" && rebuilt?.status === "ready") return { workspace: "restored" };
    const failure = await latestError(sdk, threadId);
    const why = failure !== null && failure.seq !== before?.seq && failure.text !== "" ? failure.text : "BB did not say why. Open the thread to see its error.";
    return shelve(sdk, threadId, `Its workspace could not be rebuilt: ${why}`);
  }
  if (thread.environmentId === null || thread.environmentId === "") return { workspace: "kept" };
  const environment = await sdk.environments.get({ environmentId: thread.environmentId });
  return removed(environment) ? shelve(sdk, threadId, unrestorableReason(environment)) : { workspace: "kept" };
}

/**
 * The first message of the continuation, in BB's own "Continue in new thread" shape: BB links the mention,
 * and this plugin's handoff routing keeps a bot's conversation with its bot (lib/handoff-source.ts).
 */
export function continuePrompt(threadId: string) {
  return `Continue from @thread:${threadId}\n\nThat thread's workspace was removed and BB can't rebuild it. Read that conversation first (bb thread log ${threadId}), then carry on from where it stopped.`;
}

/** Continuations this page started, by old thread, and spawns still in flight: two presses never spawn twice. */
const started = new Map<string, string>();
const spawning = new Map<string, Promise<string>>();

async function exists(sdk: ContinueSdk, threadId: string | undefined) {
  if (threadId === undefined || threadId === "") return null;
  return sdk.threads.get({ threadId }).then(() => threadId, () => null);
}

/**
 * The thread that already continues this one, if it still exists: the one this page started, the one the old
 * thread's metadata names, or else a Personal thread whose own metadata (written with it at spawn) names the old
 * one. The last covers a continuation whose record on the old thread failed to write, after a reload too.
 */
async function continuation(sdk: ContinueSdk, threadId: string, projectId: string) {
  const remembered = await exists(sdk, started.get(threadId));
  if (remembered !== null) return { id: remembered, recorded: false };
  const metadata = await sdk.threads.getPluginMetadata({ threadId }).catch(() => null);
  const named = metadata?.[CONTINUED_IN];
  const recorded = await exists(sdk, typeof named === "string" ? named : undefined);
  if (recorded !== null) return { id: recorded, recorded: true };
  try {
    const candidates = (await Promise.all([false, true].map((archived) => sdk.threads.list({ projectId, archived, limit: 200 })))).flat();
    const byAge = [...candidates].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map((thread) => thread.id);
    for (let at = 0; at < byAge.length; at += 200) {
      const { threads } = await sdk.threads.experimental_listPluginMetadata({ threadIds: byAge.slice(at, at + 200) });
      const found = byAge.find((id) => threads.some((entry) => entry.threadId === id && entry.metadata[CONTINUES] === threadId));
      if (found !== undefined && found !== "") return { id: found, recorded: false };
    }
  } catch { /* an SDK without these calls: the two records above are all there is */ }
  return null;
}
/**
 * When BB can't give a thread a workspace back, nothing can: a thread with no workspace takes no message,
 * can't be forked, and no call gives it a new environment (docs/spikes/BOT-63.md). So start a new thread in
 * the Personal project (always, even for a project thread), on the old thread's harness and model, whose first
 * message links the old one. The old thread stays archived, so only the new one shows in Chats, and its
 * metadata names the new one: pressing Continue again opens that thread instead of starting a second copy.
 */
export async function continueInNewThread(sdk: ContinueSdk, threadId: string, personal: { projectId: string; hostId: string | null }) {
  const existing = await continuation(sdk, threadId, personal.projectId);
  if (existing) {
    started.set(threadId, existing.id);
    if (!existing.recorded) await quietly(() => sdk.threads.updatePluginMetadata({ threadId, set: { [CONTINUED_IN]: existing.id } }));
    return existing.id;
  }
  // A press that found nothing while another's spawn is under way joins it (checked after the lookup, with no await between).
  const inFlight = spawning.get(threadId);
  if (inFlight) return inFlight;
  const spawn = spawnContinuation(sdk, threadId, personal).finally(() => spawning.delete(threadId));
  spawning.set(threadId, spawn);
  return spawn;
}

/** A text that says something, or undefined for null, undefined and "". */
const filled = (value: string | null | undefined) => value === null || value === undefined || value === "" ? undefined : value;

async function spawnContinuation(sdk: ContinueSdk, threadId: string, personal: { projectId: string; hostId: string | null }) {
  const old = await sdk.threads.get({ threadId });
  const environment = old.environmentId !== null && old.environmentId !== "" ? await sdk.environments.get({ environmentId: old.environmentId }).catch(() => null) : null;
  const hostId = environment?.hostLifecycle === "active" ? environment.hostId : personal.hostId;
  const execution = await sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
  const title = filled(old.title) ?? filled(old.titleFallback);
  const providerId = filled(old.providerId);
  const created = await sdk.threads.spawn({
    projectId: personal.projectId,
    ...(title !== undefined ? { title } : {}),
    prompt: continuePrompt(threadId),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(execution ? { model: execution.model, reasoningLevel: execution.reasoningLevel, permissionMode: execution.permissionMode } : {}),
    environment: hostId !== null && hostId !== "" ? { type: "host", hostId, workspace: { type: "personal" } } : { type: "project-default" },
    pluginMetadata: { [CONTINUES]: threadId },
  });
  started.set(threadId, created.id);
  await quietly(() => sdk.threads.updatePluginMetadata({ threadId, set: { [CONTINUED_IN]: created.id } }));
  return created.id;
}
