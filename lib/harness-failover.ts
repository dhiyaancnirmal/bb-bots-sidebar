import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HarnessLink, HarnessSelection } from "../contract";
import { isTyped } from "./message-lanes";

export type FailoverReason = Exclude<NonNullable<HarnessLink["reason"]>, "manual">;
type RoutingThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

export function failoverReason(event: PluginTurnFailedEvent): FailoverReason | null {
  const error = event.errorInfo;
  if (!error || event.rateLimits?.kind === "spend-control") return null;
  if (error.category === "rate-limit" || error.httpStatusCode === 429) return "usage-limit";
  if (error.providerCode === "model_not_found" || error.providerCode === "model_removed") return "model-removed";
  if (["overloaded", "internal", "connection-failed", "stream-disconnected"].includes(error.category)
    || [500, 502, 503, 504].includes(error.httpStatusCode ?? 0)) return "provider-error";
  return null;
}

/** Fallback classifier for providers (such as ACP) that emit unstructured error strings without errorInfo. */
export function failoverReasonFromMessage(message: string): FailoverReason | null {
  const text = message.trim();
  if (!text) return null;
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]api[_ ]key|authentication|spend[- ]control|spend limit|budget exceeded/i.test(text)) return null;
  if (/\b429\b|rate[-_ ]?limit|too many requests|usage[-_ ]?limit|quota[-_ ]?exceeded|insufficient_quota|resource_exhausted/i.test(text)) return "usage-limit";
  if (/model_not_found|model_removed|model\s+\S+\s+(?:not found|does not exist|has been deprecated|removed|unavailable)/i.test(text)) return "model-removed";
  if (/\b(500|502|503|504)\b|overloaded|service unavailable|bad gateway|gateway timeout|internal server error|connection (?:failed|reset|refused|closed)|stream disconnected|econnreset|etimedout/i.test(text)) return "provider-error";
  return null;
}

async function resolveFailoverReason(bb: BbPluginApi, event: PluginTurnFailedEvent): Promise<FailoverReason | null> {
  if (event.rateLimits?.kind === "spend-control") return null;
  const structured = failoverReason(event);
  if (structured || event.errorInfo !== null) return structured;
  try {
    const errors = await bb.sdk.threads.events.list({
      threadId: event.threadId, types: ["provider/error", "system/error"], order: "desc", limit: "5",
    });
    for (const row of errors) {
      if (row.type !== "provider/error" && row.type !== "system/error") continue;
      const data = row.data as { message?: unknown; error?: unknown };
      const raw = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : "";
      const inferred = failoverReasonFromMessage(raw);
      if (inferred) return inferred;
    }
  } catch { /* fall through to null */ }
  return null;
}

export type HarnessSwitchBlock = "running" | "continued" | "archived" | "no-workspace";

/** Why a thread cannot switch harness right now, or null when it can. */
export function harnessSwitchBlock(thread: Pick<RoutingThread, "archivedAt" | "deletedAt" | "environmentId" | "status">): HarnessSwitchBlock | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return "archived";
  if (!thread.environmentId) return "no-workspace";
  return ["active", "pending", "starting", "stopping", "waiting", "queued"].includes(thread.status) ? "running" : null;
}

/** A thread is switchable once no turn or queued start can still change it. */
export function canSwitchHarness(thread: Pick<RoutingThread, "archivedAt" | "deletedAt" | "environmentId" | "status">) {
  return harnessSwitchBlock(thread) === null;
}

const retryDecisionSchema = z.object({
  requestId: z.string(),
  decision: z.object({ kind: z.enum(["retry", "decline"]) }),
}).nullable();

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

/** BB's built-in retry plugin gets first choice while it owns this turn. */
export async function canFailOver(bb: BbPluginApi, event: PluginTurnFailedEvent, providerId: string, signal: AbortSignal) {
  if (providerId !== "codex" && providerId !== "claude-code") return true;
  if (signal.aborted) return false;
  let plugins: Awaited<ReturnType<BbPluginApi["sdk"]["plugins"]["list"]>>["plugins"];
  try {
    ({ plugins } = await bb.sdk.plugins.list({ signal }));
  } catch (cause) {
    if (!signal.aborted) bb.log.warn(`Automatic harness switch for ${event.threadId} deferred: provider-retry status unavailable: ${errorMessage(cause)}`);
    return false;
  }
  if (!plugins.some((plugin) => plugin.id === "provider-retry" && plugin.enabled && plugin.status === "running")) return true;

  const deadline = Date.now() + 60_000;
  while (!signal.aborted) {
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "provider-retry", method: "decision.get", input: { threadId: event.threadId },
        outputSchema: retryDecisionSchema, signal,
      });
      if (result?.requestId === event.requestId) return result.decision.kind === "decline";
    } catch (cause) {
      if (!signal.aborted) bb.log.warn(`Automatic harness switch for ${event.threadId} deferred: provider-retry decision unavailable: ${errorMessage(cause)}`);
      return false;
    }
    if (Date.now() >= deadline) break;
    try {
      await delay(1_000, undefined, { signal });
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The failed request's replayable user input and execution choices. Null means
 * the failure has been superseded, queued work exists, or the original public
 * input can no longer be proved from the thread's event log.
 */
export async function pendingFailover(bb: BbPluginApi, source: RoutingThread, event: PluginTurnFailedEvent) {
  if (source.status !== "error" || source.queuedMessageCount !== 0) return null;
  const requests = await bb.sdk.threads.events.list({
    threadId: source.id, types: ["client/turn/requested"], order: "desc", limit: "25",
  });
  const latest = requests[0];
  if (latest?.type !== "client/turn/requested" || latest.data.requestId !== event.requestId) return null;
  let original = latest;
  const seen = new Set([original.data.requestId]);
  while (original.data.retryOfRequestId) {
    const previousId = original.data.retryOfRequestId;
    if (seen.has(previousId)) return null;
    seen.add(previousId);
    const previous = requests.find((row) => row.type === "client/turn/requested" && row.data.requestId === previousId);
    if (previous?.type !== "client/turn/requested") return null;
    original = previous;
  }
  // Accepted and rejected input can both contain attachments. Use the original
  // public blocks and leave the plugin's previous hidden payload in its own thread.
  const blocks = (original.data.input ?? []).filter((block) => block.visibility !== "agent-only");
  const execution = await bb.sdk.threads.defaultExecutionOptions({ threadId: source.id });
  if (!execution) return null;
  // Only a turn he started is resent as his words; a bot's, agent's or plugin's stays in their lane.
  const { initiator, senderThreadId, originPluginId } = original.data as typeof original.data & { originPluginId?: string | null };
  const his = isTyped({ initiator, senderThreadId: senderThreadId ?? null, originPluginId: originPluginId ?? null, content: original.data.input ?? [] }, bb.pluginId);
  return { blocks, permissionMode: execution.permissionMode, execution, his };
}

export type PendingFailover = NonNullable<Awaited<ReturnType<typeof pendingFailover>>>;

export interface HarnessFailoverStore {
  harnessLink(threadId: string, direction: "previous" | "next"): HarnessLink | null;
  get(botId: string): { fallback?: HarnessSelection | null } | null;
  require(botId: string): { fallback?: HarnessSelection | null };
}

export interface HarnessFailoverDeps {
  store: HarnessFailoverStore;
  resolveOwner(threadId: string): Promise<string | null>;
  switchHarness(sourceThreadId: string, execution: HarnessSelection, failure: { event: PluginTurnFailedEvent; reason: FailoverReason }): Promise<unknown>;
  serial<T>(key: string, operation: () => Promise<T>): Promise<T>;
  signal: AbortSignal;
  inFlight: Set<string>;
}

export type HarnessFailoverOutcome =
  | { status: "switched" }
  | { status: "skipped"; reason: string }
  | { status: "error"; message: string };

function fallbackProblem(fallback: HarnessSelection | null | undefined, providerId: string) {
  if (!fallback) return "no-fallback";
  if (!fallback.model.trim()) return "no-fallback-model";
  if (fallback.providerId === providerId) return "same-provider";
  return null;
}

/** Orchestrate one automatic failover. Expected skips and errors are contained; events can fire concurrently. */
export async function handleTurnFailed(bb: BbPluginApi, event: PluginTurnFailedEvent, deps: HarnessFailoverDeps): Promise<HarnessFailoverOutcome> {
  const initialReason = failoverReason(event);
  if (!initialReason && (event.errorInfo !== null || event.rateLimits?.kind === "spend-control")) {
    return { status: "skipped", reason: "not-failover-eligible" };
  }
  if (deps.inFlight.has(event.threadId)) return { status: "skipped", reason: "already-in-flight" };
  if (deps.store.harnessLink(event.threadId, "next")) return { status: "skipped", reason: "already-continued" };
  deps.inFlight.add(event.threadId);
  try {
    const botId = await deps.resolveOwner(event.threadId);
    if (!botId) return { status: "skipped", reason: "no-bot" };
    const configured = deps.store.get(botId)?.fallback;
    if (!configured) return { status: "skipped", reason: "no-fallback" };
    const reason = initialReason ?? await resolveFailoverReason(bb, event);
    if (!reason) return { status: "skipped", reason: "not-failover-eligible" };
    const source = await bb.sdk.threads.get({ threadId: event.threadId });
    if (source.visibility === "hidden" || !canSwitchHarness(source)) return { status: "skipped", reason: "source-not-switchable" };
    const initialProblem = fallbackProblem(configured, source.providerId);
    if (initialProblem === "no-fallback-model") {
      bb.log.warn(`Automatic harness switch for ${source.id} skipped: the fallback harness has no model.`);
      return { status: "skipped", reason: initialProblem };
    }
    if (initialProblem === "same-provider") {
      bb.log.info(`Automatic harness switch for ${source.id} skipped: the fallback harness is already ${source.providerId}.`);
      return { status: "skipped", reason: initialProblem };
    }
    if (deps.signal.aborted) return { status: "skipped", reason: "aborted" };
    if (!await canFailOver(bb, event, source.providerId, deps.signal)) return { status: "skipped", reason: "provider-retry-owned" };
    if (deps.signal.aborted) return { status: "skipped", reason: "aborted" };
    // provider-retry can wait for a minute; a manual switch may have won meanwhile.
    if (deps.store.harnessLink(event.threadId, "next")) return { status: "skipped", reason: "already-continued" };

    let switched = false;
    let skipReason = "changed-while-switching";
    await deps.serial("registry", async () => {
      if (deps.signal.aborted) { skipReason = "aborted"; return; }
      if (deps.store.harnessLink(event.threadId, "next")) { skipReason = "already-continued"; return; }
      if (await deps.resolveOwner(source.id) !== botId) { skipReason = "bot-changed"; return; }
      const fallback = deps.store.require(botId).fallback;
      const fresh = await bb.sdk.threads.get({ threadId: source.id });
      const problem = fallbackProblem(fallback, fresh.providerId);
      if (problem === "no-fallback" || problem === "no-fallback-model") {
        skipReason = problem;
        if (problem === "no-fallback-model") bb.log.warn(`Automatic harness switch for ${fresh.id} skipped: the fallback harness has no model.`);
        return;
      }
      if (problem === "same-provider") {
        skipReason = problem;
        bb.log.info(`Automatic harness switch for ${fresh.id} skipped: the fallback harness is already ${fresh.providerId}.`);
        return;
      }
      if (!fallback) { skipReason = "no-fallback"; return; }
      await deps.switchHarness(source.id, fallback, { event, reason });
      switched = true;
    });
    return switched ? { status: "switched" } : { status: "skipped", reason: skipReason };
  } catch (cause) {
    const message = errorMessage(cause);
    if (deps.signal.aborted) return { status: "skipped", reason: "aborted" };
    bb.log.warn(`Automatic harness switch for ${event.threadId} skipped: ${message}`);
    return { status: "error", message };
  } finally {
    deps.inFlight.delete(event.threadId);
  }
}

/** Register automatic failover with one in-flight set and one abort scope per plugin lifetime. */
export function registerHarnessFailover(bb: BbPluginApi, deps: Omit<HarnessFailoverDeps, "inFlight" | "signal">) {
  const retryChecks = new AbortController();
  const inFlight = new Set<string>();
  bb.onDispose(() => retryChecks.abort());
  bb.events.on("turn.failed", async (event) => {
    await handleTurnFailed(bb, event, { ...deps, inFlight, signal: retryChecks.signal });
  });
}
