import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HarnessSelection, LinkReason, SwitchBlock } from "../contract";
import type { BotStore } from "./bot-store";
import { errorText } from "./kernel";
import { isTyped } from "./message-lanes";

export type FailoverReason = Exclude<LinkReason, "manual">;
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
  if (text === "") return null;
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]api[_ ]key|authentication|spend[- ]control|spend limit|budget exceeded/i.test(text)) return null;
  if (/\b429\b|rate[-_ ]?limit|too many requests|usage[-_ ]?limit|quota[-_ ]?exceeded|insufficient_quota|resource_exhausted/i.test(text)) return "usage-limit";
  if (/model_not_found|model_removed|model\s+\S+\s+(?:not found|does not exist|has been deprecated|removed|unavailable)/i.test(text)) return "model-removed";
  if (/\b(500|502|503|504)\b|overloaded|service unavailable|bad gateway|gateway timeout|internal server error|connection (?:failed|reset|refused|closed)|stream disconnected|econnreset|etimedout/i.test(text)) return "provider-error";
  return null;
}

const errorEventSchema = z.object({ message: z.string().optional().catch(undefined), error: z.string().optional().catch(undefined) });

async function resolveFailoverReason(bb: BbPluginApi, event: PluginTurnFailedEvent): Promise<FailoverReason | null> {
  const structured = failoverReason(event);
  if (structured !== null || event.errorInfo !== null) return structured;
  try {
    const errors = await bb.sdk.threads.events.list({
      threadId: event.threadId, types: ["provider/error", "system/error"], order: "desc", limit: "5",
    });
    for (const row of errors) {
      const data = errorEventSchema.safeParse(row.data).data;
      const inferred = failoverReasonFromMessage(data?.message ?? data?.error ?? "");
      if (inferred !== null) return inferred;
    }
  } catch { /* fall through to null */ }
  return null;
}

/** Why a thread cannot switch harness right now, or null when it can. */
export function harnessSwitchBlock(thread: Pick<RoutingThread, "archivedAt" | "deletedAt" | "environmentId" | "status">): SwitchBlock | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return "archived";
  if ((thread.environmentId ?? "") === "") return "no-workspace";
  return ["active", "pending", "starting", "stopping", "waiting", "queued"].includes(thread.status) ? "running" : null;
}

const retryDecisionSchema = z.object({
  requestId: z.string(),
  decision: z.object({ kind: z.enum(["retry", "decline"]) }),
}).nullable();

/** BB's built-in retry plugin gets first choice while it owns this turn. */
export async function canFailOver(bb: BbPluginApi, event: PluginTurnFailedEvent, providerId: string, signal: AbortSignal) {
  if (providerId !== "codex" && providerId !== "claude-code") return true;
  const aborted = () => signal.aborted;
  if (aborted()) return false;
  const deferred = (what: string, cause: unknown) => {
    if (!aborted()) bb.log.warn(`Automatic harness switch for ${event.threadId} deferred: provider-retry ${what} unavailable: ${errorText(cause)}`);
    return false;
  };
  let plugins: Awaited<ReturnType<BbPluginApi["sdk"]["plugins"]["list"]>>["plugins"];
  try {
    ({ plugins } = await bb.sdk.plugins.list({ signal }));
  } catch (cause) {
    return deferred("status", cause);
  }
  if (!plugins.some((plugin) => plugin.id === "provider-retry" && plugin.enabled && plugin.status === "running")) return true;

  const deadline = Date.now() + 60_000;
  while (!aborted()) {
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "provider-retry", method: "decision.get", input: { threadId: event.threadId },
        outputSchema: retryDecisionSchema, signal,
      });
      if (result?.requestId === event.requestId) return result.decision.kind === "decline";
    } catch (cause) {
      return deferred("decision", cause);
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

const originSchema = z.object({ originPluginId: z.string().nullish() });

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
  const latest = requests.at(0);
  if (latest?.type !== "client/turn/requested" || latest.data.requestId !== event.requestId) return null;
  let original = latest;
  const seen = new Set([original.data.requestId]);
  for (;;) {
    const previousId = original.data.retryOfRequestId ?? "";
    if (previousId === "") break;
    if (seen.has(previousId)) return null;
    seen.add(previousId);
    const previous = requests.find((row) => row.type === "client/turn/requested" && row.data.requestId === previousId);
    if (previous?.type !== "client/turn/requested") return null;
    original = previous;
  }
  // Accepted and rejected input can both contain attachments. Use the original
  // public blocks and leave the plugin's previous hidden payload in its own thread.
  const blocks = original.data.input.filter((block) => block.visibility !== "agent-only");
  const execution = await bb.sdk.threads.defaultExecutionOptions({ threadId: source.id });
  if (!execution) return null;
  // Only a turn he started is resent as his words; a bot's, agent's or plugin's stays in their lane.
  const { initiator, senderThreadId } = original.data;
  const originPluginId = originSchema.safeParse(original.data).data?.originPluginId ?? null;
  const his = isTyped({ initiator, senderThreadId: senderThreadId ?? null, originPluginId, content: original.data.input }, bb.pluginId);
  return { blocks, permissionMode: execution.permissionMode, execution, his };
}

type SwitchHarness = (sourceThreadId: string, execution: HarnessSelection, failure: { event: PluginTurnFailedEvent; reason: FailoverReason }) => Promise<unknown>;

/** The fallback when it can take over `thread`; logs why not when a configured one cannot. */
function usableFallback(bb: BbPluginApi, fallback: HarnessSelection | null | undefined, thread: { id: string; providerId: string }) {
  if (!fallback) return null;
  if (fallback.model.trim() === "") {
    bb.log.warn(`Automatic harness switch for ${thread.id} skipped: the fallback harness has no model.`);
    return null;
  }
  if (fallback.providerId === thread.providerId) {
    bb.log.info(`Automatic harness switch for ${thread.id} skipped: the fallback harness is already ${thread.providerId}.`);
    return null;
  }
  return fallback;
}

/**
 * Automatic failover: a failed turn on a bot conversation with a fallback harness continues there.
 * One in-flight set and one abort scope per plugin lifetime; expected skips and errors are
 * contained, and events can fire concurrently.
 */
export function registerHarnessFailover(
  bb: BbPluginApi,
  store: Pick<BotStore, "harnessLink" | "get" | "require">,
  resolveOwner: (threadId: string) => Promise<string | null>,
  switchHarness: SwitchHarness,
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>,
) {
  const retryChecks = new AbortController();
  const signal = retryChecks.signal;
  const aborted = () => signal.aborted;
  const inFlight = new Set<string>();
  bb.onDispose(() => { retryChecks.abort(); });

  async function failOver(event: PluginTurnFailedEvent, botId: string, initialReason: FailoverReason | null) {
    const configured = store.get(botId)?.fallback;
    if (!configured) return;
    const reason = initialReason ?? await resolveFailoverReason(bb, event);
    if (reason === null) return;
    const source = await bb.sdk.threads.get({ threadId: event.threadId });
    if (source.visibility === "hidden" || harnessSwitchBlock(source) !== null) return;
    // Cheap before provider-retry's wait, which can take a minute.
    if (!usableFallback(bb, configured, source) || aborted()) return;
    if (!await canFailOver(bb, event, source.providerId, signal) || aborted()) return;
    // provider-retry can wait for a minute; a manual switch may have won meanwhile.
    if (store.harnessLink(event.threadId, "next")) return;
    await serial("registry", async () => {
      if (aborted() || store.harnessLink(event.threadId, "next")) return;
      if (await resolveOwner(source.id) !== botId) return;
      const fallback = usableFallback(bb, store.require(botId).fallback, await bb.sdk.threads.get({ threadId: source.id }));
      if (fallback) await switchHarness(source.id, fallback, { event, reason });
    });
  }

  bb.events.on("turn.failed", async (event) => {
    const initialReason = failoverReason(event);
    if (initialReason === null && (event.errorInfo !== null || event.rateLimits?.kind === "spend-control")) return;
    if (inFlight.has(event.threadId) || store.harnessLink(event.threadId, "next")) return;
    inFlight.add(event.threadId);
    try {
      const botId = await resolveOwner(event.threadId);
      if (botId !== null && botId !== "") await failOver(event, botId, initialReason);
    } catch (cause) {
      if (!aborted()) bb.log.warn(`Automatic harness switch for ${event.threadId} skipped: ${errorText(cause)}`);
    } finally {
      inFlight.delete(event.threadId);
    }
  });
}
