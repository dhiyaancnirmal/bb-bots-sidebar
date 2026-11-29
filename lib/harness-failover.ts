import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HarnessLink } from "../contract";

export type FailoverReason = Exclude<NonNullable<HarnessLink["reason"]>, "manual">;

export function failoverReason(event: PluginTurnFailedEvent): FailoverReason | null {
  const error = event.errorInfo;
  if (!error || event.rateLimits?.kind === "spend-control") return null;
  if (error.category === "rate-limit" || error.httpStatusCode === 429) return "usage-limit";
  if (error.providerCode === "model_not_found" || error.providerCode === "model_removed") return "model-removed";
  if (["overloaded", "internal", "connection-failed", "stream-disconnected"].includes(error.category)
    || [500, 502, 503, 504].includes(error.httpStatusCode ?? 0)) return "provider-error";
  return null;
}

const retryDecisionSchema = z.object({
  requestId: z.string(),
  decision: z.object({ kind: z.enum(["retry", "decline"]) }),
}).nullable();

/** BB's built-in retry plugin gets first choice while it owns this turn. */
export async function canFailOver(bb: BbPluginApi, event: PluginTurnFailedEvent, providerId: string, signal: AbortSignal) {
  if (providerId !== "codex" && providerId !== "claude-code") return true;
  const { plugins } = await bb.sdk.plugins.list({ signal });
  if (!plugins.some((plugin) => plugin.id === "provider-retry" && plugin.enabled && plugin.status === "running")) return true;

  const deadline = Date.now() + 60_000;
  while (!signal.aborted) {
    const result = await bb.sdk.plugins.callRpc({
      pluginId: "provider-retry", method: "decision.get", input: { threadId: event.threadId },
      outputSchema: retryDecisionSchema, signal,
    });
    if (result?.requestId === event.requestId) return result.decision.kind === "decline";
    if (Date.now() >= deadline) break;
    await delay(1_000, undefined, { signal });
  }
  return false;
}
