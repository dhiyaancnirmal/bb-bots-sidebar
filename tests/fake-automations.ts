// An in-memory stand-in for BB 0.51.0's builtin automations plugin and the push-notifications plugin,
// installed on the backend fixture's plugin RPC table. It enforces the rules this plugin depends on:
// strict inputs (via the bridge), once triggers in the future, pause clearing nextRunAt, and runs that
// start with the `[bb automation due:<id>]` marker.
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { backend } from "./backend-fixture";

type Host = Awaited<ReturnType<typeof backend>>;
type Stored = {
  id: string; projectId: string; name: string; enabled: boolean;
  trigger: { triggerType: "schedule"; cron: string; timezone: string } | { triggerType: "once"; runAt: number };
  execution: { mode: "agent"; prompt: string; providerId: string; model: string; reasoningLevel?: string; permissionMode: string; environment: unknown; targetThreadId?: string };
  origin: string; createdByThreadId: string | null; nextRunAt: number | null; lastRunAt: number | null; runCount: number;
  lastRunStatus: null; lastRunThreadId: null; lastError: string | null; createdAt: number; updatedAt: number;
};
type Run = { id: string; automationId: string; threadId: string | null; status: "running" | "succeeded" | "failed" | "skipped"; trigger: "schedule" | "manual"; skipReason: null; error: null; scheduledFor: number; startedAt: number; finishedAt: number | null };

export function installAutomations(host: Host, { status = "running" as string, enabled = true } = {}) {
  const automations = new Map<string, Stored>();
  const runs: Run[] = [];
  const pushes: { title: string; body: string; threadId?: string }[] = [];
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  let sequence = 0;
  host.installedPlugins.splice(0, host.installedPlugins.length, { id: "automations", enabled, status }, { id: "push-notifications", enabled: true, status: "running" });
  const find = (input: { automationId: string }) => {
    const found = automations.get(input.automationId);
    if (!found) throw new Error("Automation not found");
    return found;
  };
  const nextRun = (trigger: Stored["trigger"]) => trigger.triggerType === "once" ? trigger.runAt : Date.now() + 3_600_000;
  const handle = (method: string, fn: (input: Record<string, unknown>) => unknown) =>
    host.pluginRpcHandlers.set(`automations/${method}`, (input) => { calls.push({ method, input: input as Record<string, unknown> }); return fn(input as Record<string, unknown>); });

  handle("automations_create", (input) => {
    const trigger = input.trigger as Stored["trigger"];
    if (trigger.triggerType === "once" && trigger.runAt <= Date.now()) throw new Error("runAt must be in the future");
    const enabledNow = input.enabled !== false;
    const row: Stored = {
      id: `auto_${++sequence}`, projectId: input.projectId as string, name: input.name as string, enabled: enabledNow, trigger,
      execution: input.execution as Stored["execution"], origin: input.origin as string, createdByThreadId: (input.createdByThreadId as string) ?? null,
      nextRunAt: enabledNow ? nextRun(trigger) : null, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null, lastError: null, createdAt: Date.now(), updatedAt: Date.now(),
    };
    automations.set(row.id, row);
    return row;
  });
  handle("automations_get", (input) => find(input as { automationId: string }));
  handle("automations_list", (input) => [...automations.values()].filter((row) => !input.projectId || row.projectId === input.projectId));
  handle("automations_update", (input) => {
    const row = find(input as { automationId: string });
    if (input.name) row.name = input.name as string;
    if (input.trigger) row.trigger = input.trigger as Stored["trigger"];
    if (input.execution) row.execution = input.execution as Stored["execution"];
    row.nextRunAt = row.enabled ? nextRun(row.trigger) : null;
    return row;
  });
  handle("automations_delete", (input) => { find(input as { automationId: string }); automations.delete(input.automationId as string); return { ok: true }; });
  handle("automations_pause", (input) => { const row = find(input as { automationId: string }); row.enabled = false; row.nextRunAt = null; return row; });
  handle("automations_resume", (input) => {
    const row = find(input as { automationId: string });
    if (row.trigger.triggerType === "once" && row.trigger.runAt <= Date.now()) throw new Error("runAt must be in the future");
    row.enabled = true; row.nextRunAt = nextRun(row.trigger); return row;
  });
  handle("automations_run", (input) => {
    const row = find(input as { automationId: string });
    const run: Run = { id: `arun_${++sequence}`, automationId: row.id, threadId: null, status: "running", trigger: "manual", skipReason: null, error: null, scheduledFor: Date.now(), startedAt: Date.now(), finishedAt: null };
    runs.push(run);
    return { run };
  });
  handle("automations_runs", (input) => ({ runs: runs.filter((run) => run.automationId === input.automationId).reverse(), nextCursor: null }));
  host.pluginRpcHandlers.set("push-notifications/notifications.send", (input) => { pushes.push(input as never); return { ok: true, channels: ["mobile"] }; });

  /**
   * One run as BB starts it: a fresh thread spawned by the automations plugin (or a turn on the target
   * thread), dispatched with the due marker. Returns the thread and the dispatch decision.
   */
  async function fire(automationId: string, { trigger = "schedule" as "schedule" | "manual", threadId }: { trigger?: "schedule" | "manual"; threadId?: string } = {}) {
    const row = automations.get(automationId)!;
    const target = row.execution.targetThreadId;
    const thread = target ? host.threads.get(target)! : makeThreadResponse({ id: threadId ?? `run-thread-${++sequence}`, projectId: row.projectId, providerId: row.execution.providerId, originPluginId: "automations", status: "pending", createdAt: Date.now() });
    host.threads.set(thread.id, thread);
    const manual = runs.find((run) => run.automationId === automationId && run.threadId === null && run.trigger === "manual");
    if (manual) manual.threadId = thread.id;
    else if (trigger === "schedule") runs.push({ id: `arun_${++sequence}`, automationId, threadId: thread.id, status: "running", trigger, skipReason: null, error: null, scheduledFor: Date.now(), startedAt: Date.now(), finishedAt: null });
    const text = `[bb automation due:${automationId}]\n\n${row.execution.prompt}`;
    const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread, project: { id: row.projectId }, input: { blocks: [{ type: "text", text, mentions: [] }], text }, originPluginId: "automations", origin: "plugin",
    }));
    return { thread, decision };
  }
  /** The run's turn ends: completed with this text, or failed. */
  async function settle(threadId: string, outcome: { text: string | null } | { error: string }) {
    const thread = { ...host.threads.get(threadId)!, status: "idle" as const };
    host.threads.set(threadId, thread);
    const result = "error" in outcome
      ? await host.harness.behavior.emitThreadEvent("thread.failed", { thread, error: outcome.error } as never)
      : await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: outcome.text });
    if (result.errors.length) throw result.errors[0];
  }
  return { automations, runs, pushes, calls, fire, settle };
}
