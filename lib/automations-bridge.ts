// An adapter over BB's builtin `automations` plugin (BB 0.51.0), the one scheduler bot routines and
// check-backs run on. The plugin registers its RPCs without `experimental_discoverable`, so nothing
// promises their shape across BB upgrades: every input is checked against the schema BB 0.51.0
// enforces (strict, as BB is) before it is sent, and every output against the fields this plugin
// reads (tolerant of fields BB adds later). A shape change fails loudly here, never as a half-read row.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const AUTOMATIONS_PLUGIN_ID = "automations";
export const PUSH_PLUGIN_ID = "push-notifications";
/** The first line of every automation run's prompt in BB 0.51.0 (renderAutomationDueMessage). */
export const AUTOMATION_DUE_MARKER = /\[bb automation due:([A-Za-z0-9_-]{1,80})\]/;

const nonEmpty = z.string().min(1);
// BB 0.51.0 limits: cron and timezone at most 100 characters, names at most 200, runs pages at most 200.
const scheduleTrigger = z.strictObject({ triggerType: z.literal("schedule"), cron: nonEmpty.max(100), timezone: nonEmpty.max(100) });
const onceTrigger = z.strictObject({ triggerType: z.literal("once"), runAt: z.number().int().positive() });
export const automationTriggerSchema = z.discriminatedUnion("triggerType", [scheduleTrigger, onceTrigger]);
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;

export const automationPermissionModeSchema = z.enum(["accept-edits", "auto", "full"]);
const workspace = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("unmanaged"), path: nonEmpty.nullable(), branch: z.unknown().optional() }),
  z.strictObject({ type: z.literal("managed-worktree"), baseBranch: z.unknown() }),
  z.strictObject({ type: z.literal("personal") }),
]);
export const automationEnvironmentSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("reuse"), environmentId: nonEmpty }),
  z.strictObject({ type: z.literal("host"), hostId: nonEmpty.optional(), workspace }),
  z.strictObject({ type: z.literal("project-default") }),
]);
export type AutomationEnvironment = z.infer<typeof automationEnvironmentSchema>;

export const agentExecutionSchema = z.strictObject({
  mode: z.literal("agent"),
  prompt: nonEmpty,
  providerId: nonEmpty,
  model: nonEmpty,
  reasoningLevel: nonEmpty,
  serviceTier: nonEmpty.optional(),
  permissionMode: automationPermissionModeSchema,
  environment: automationEnvironmentSchema,
  targetThreadId: nonEmpty.optional(),
});
export type AgentExecution = z.infer<typeof agentExecutionSchema>;

// ── Inputs: exactly what BB 0.51.0 accepts (its schemas are strict, so ours are too). ──
const automationRef = z.strictObject({ projectId: nonEmpty, automationId: nonEmpty });
const createInput = z.strictObject({
  projectId: nonEmpty, name: nonEmpty.max(200), enabled: z.boolean().optional(), trigger: automationTriggerSchema,
  execution: agentExecutionSchema, origin: z.enum(["human", "app", "agent"]), createdByThreadId: nonEmpty.optional(),
});
const updateInput = z.strictObject({
  projectId: nonEmpty, automationId: nonEmpty, name: nonEmpty.max(200).optional(), trigger: automationTriggerSchema.optional(), execution: agentExecutionSchema.optional(),
}).refine((value) => value.name !== undefined || value.trigger !== undefined || value.execution !== undefined, { message: "at least one field is required" });
const runInput = automationRef.extend({ idempotencyKey: nonEmpty.max(200).optional() });
const runsInput = automationRef.extend({ limit: z.number().int().positive().max(200).optional(), cursor: nonEmpty.optional() });
const listInput = z.union([z.strictObject({ projectId: nonEmpty }), z.strictObject({ targetThreadId: nonEmpty })]);

// ── Outputs: the fields this plugin reads. Extra fields a later BB adds are ignored, missing ones fail. ──
const runStatus = z.enum(["running", "succeeded", "failed", "skipped"]);
const readExecution = z.union([
  z.object({
    mode: z.literal("agent"), prompt: z.string(), providerId: z.string(), model: z.string(), reasoningLevel: z.string().optional(),
    serviceTier: z.string().optional(), permissionMode: z.string(), environment: z.unknown(), targetThreadId: z.string().optional(),
  }),
  z.object({ mode: z.literal("script") }),
]);
export const automationSchema = z.object({
  id: z.string(), projectId: z.string(), name: z.string(), enabled: z.boolean(),
  trigger: z.discriminatedUnion("triggerType", [
    z.object({ triggerType: z.literal("schedule"), cron: z.string(), timezone: z.string() }),
    z.object({ triggerType: z.literal("once"), runAt: z.number() }),
  ]),
  execution: readExecution,
  origin: z.string(), createdByThreadId: z.string().nullable(),
  nextRunAt: z.number().nullable(), lastRunAt: z.number().nullable(), runCount: z.number(),
  lastRunStatus: runStatus.nullable(), lastRunThreadId: z.string().nullable(), lastError: z.string().nullable(),
  createdAt: z.number(), updatedAt: z.number(),
});
export type Automation = z.infer<typeof automationSchema>;
/** BB keeps a row it cannot decode and returns it as a problem instead of failing the whole list. */
const problemSchema = z.object({ id: z.string(), projectId: z.string(), name: z.string(), problem: z.string() });
export type AutomationProblem = z.infer<typeof problemSchema>;
const readResult = z.union([automationSchema, problemSchema]);
export type AutomationRead = Automation | AutomationProblem;
export const isProblem = (value: AutomationRead): value is AutomationProblem => "problem" in value;

export const automationRunSchema = z.object({
  id: z.string(), automationId: z.string(), threadId: z.string().nullable(), status: runStatus,
  trigger: z.enum(["schedule", "manual"]), skipReason: z.string().nullable(), error: z.string().nullable(),
  scheduledFor: z.number(), startedAt: z.number(), finishedAt: z.number().nullable(),
});
export type AutomationRun = z.infer<typeof automationRunSchema>;
const runsOutput = z.object({ runs: z.array(automationRunSchema), nextCursor: z.string().nullable() });

// BB 0.51.0 push-notifications: a thread's own level ("inherit" follows its parent or the default) and its ancestors' cap.
const notifyOutput = z.object({ ok: z.literal(true), channels: z.array(z.string()) });
const effectiveLevel = z.enum(["all", "input-only", "muted"]);
const ownLevel = z.enum(["inherit", "all", "input-only", "muted"]);
const threadLevelSchema = z.object({ own: ownLevel, ancestorCap: z.object({ level: effectiveLevel, threadId: z.string() }).nullable() });
const threadLevelsOutput = z.object({ threads: z.record(z.string(), threadLevelSchema) });
export type ThreadLevel = z.infer<typeof threadLevelSchema>;
export type NotificationLevel = z.infer<typeof effectiveLevel>;
const QUIETER: Record<NotificationLevel, number> = { muted: 0, "input-only": 1, all: 2 };
/**
 * The level BB's push plugin applies to a thread, as far as a plugin can tell: its own level, else the
 * plugin's defaults (BB 0.51.0: "all" for top-level threads, "input-only" for children; a person can
 * change those, which no plugin can read), capped by its ancestors.
 */
export function effectiveNotificationLevel(level: ThreadLevel, isChild: boolean): NotificationLevel {
  const own: NotificationLevel = level.own !== "inherit" ? level.own : isChild ? "input-only" : "all";
  return level.ancestorCap && QUIETER[level.ancestorCap.level] < QUIETER[own] ? level.ancestorCap.level : own;
}

/** BB's automations plugin is not running: no routine can be created, changed or run until it is. */
export class AutomationsUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "AutomationsUnavailableError";
  }
}

export type AutomationsAvailability = { available: true; reason: null } | { available: false; reason: string };
const STATUS_TTL_MS = 30_000;
const UNAVAILABLE = "BB's Automations plugin is turned off. Turn it on in Settings → Plugins to schedule routines and check-backs.";

export function createAutomationsBridge(bb: Pick<BbPluginApi, "sdk" | "log">) {
  let cached: { at: number; value: AutomationsAvailability } | null = null;
  async function availability(force = false): Promise<AutomationsAvailability> {
    if (!force && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value;
    let value: AutomationsAvailability;
    try {
      const { plugins } = await bb.sdk.plugins.list();
      const entry = plugins.find((plugin) => plugin.id === AUTOMATIONS_PLUGIN_ID);
      value = !entry ? { available: false, reason: "BB's Automations plugin is not installed. Routines and check-backs need it." }
        : !entry.enabled || entry.status === "disabled" ? { available: false, reason: UNAVAILABLE }
          : entry.status === "running" ? { available: true, reason: null }
            : { available: false, reason: `BB's Automations plugin is ${entry.status}. Routines and check-backs resume once it is running.` };
    } catch (error) {
      value = { available: false, reason: `Could not reach BB's Automations plugin: ${error instanceof Error ? error.message : String(error)}` };
    }
    cached = { at: Date.now(), value };
    return value;
  }
  async function call<T>(method: string, schema: z.ZodType<unknown>, input: unknown, output: z.ZodType<T>): Promise<T> {
    const parsed = schema.parse(input);
    const status = await availability();
    if (!status.available) throw new AutomationsUnavailableError(status.reason);
    try {
      // Parsed here as well as by the host, so a changed shape fails the same way on every BB build.
      return output.parse(await bb.sdk.plugins.callRpc({ pluginId: AUTOMATIONS_PLUGIN_ID, method, input: parsed as never, outputSchema: output }));
    } catch (error) {
      // A plugin turned off since the last check: say so instead of an RPC transport error.
      const code = (error as { code?: unknown })?.code;
      if (code === "plugin_not_found" || code === "plugin_not_running") {
        cached = null;
        throw new AutomationsUnavailableError(UNAVAILABLE);
      }
      throw error;
    }
  }
  return {
    availability,
    list: (input: z.input<typeof listInput>) => call("automations_list", listInput, input, z.array(readResult)),
    get: (input: z.input<typeof automationRef>) => call("automations_get", automationRef, input, readResult),
    create: (input: z.input<typeof createInput>) => call("automations_create", createInput, input, automationSchema),
    update: (input: z.input<typeof updateInput>) => call("automations_update", updateInput, input, automationSchema),
    delete: (input: z.input<typeof automationRef>) => call("automations_delete", automationRef, input, z.object({ ok: z.literal(true) })),
    pause: (input: z.input<typeof automationRef>) => call("automations_pause", automationRef, input, automationSchema),
    resume: (input: z.input<typeof automationRef>) => call("automations_resume", automationRef, input, automationSchema),
    run: (input: z.input<typeof runInput>) => call("automations_run", runInput, input, z.object({ run: automationRunSchema })),
    runs: (input: z.input<typeof runsInput>) => call("automations_runs", runsInput, input, runsOutput),
    /**
     * One push through BB's push-notifications plugin. Returns how many channels it reached (0 when
     * none is set up or the send failed); a failure is logged, never thrown.
     */
    async notify(input: { title: string; body: string; threadId?: string }): Promise<number> {
      try {
        const result = await bb.sdk.plugins.callRpc({
          pluginId: PUSH_PLUGIN_ID, method: "notifications.send",
          input: { title: input.title.slice(0, 4000), body: input.body.slice(0, 4000), ...(input.threadId ? { threadId: input.threadId } : {}) } as never,
          outputSchema: z.object({ ok: z.literal(true), channels: z.array(z.string()) }),
        });
        return notifyOutput.parse(result).channels.length;
      } catch (error) {
        bb.log.warn(`Routine notification failed: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }
    },
    /** A thread's own notification level and the cap its ancestors set, or null when the push plugin cannot say. */
    async threadLevel(threadId: string): Promise<ThreadLevel | null> {
      try {
        const result = threadLevelsOutput.parse(await bb.sdk.plugins.callRpc({
          pluginId: PUSH_PLUGIN_ID, method: "threadNotifications.list", input: { threadIds: [threadId] } as never, outputSchema: threadLevelsOutput,
        }));
        return result.threads[threadId] ?? { own: "inherit", ancestorCap: null };
      } catch {
        return null;
      }
    },
    /** Set a thread's own level (a routine's own run thread only); false when the push plugin is unavailable. */
    async setThreadLevel(threadId: string, level: z.infer<typeof ownLevel>) {
      try {
        await bb.sdk.plugins.callRpc({ pluginId: PUSH_PLUGIN_ID, method: "threadNotifications.set", input: { threadId, level } as never, outputSchema: threadLevelSchema });
        return true;
      } catch {
        return false;
      }
    },
  };
}
export type AutomationsBridge = ReturnType<typeof createAutomationsBridge>;
