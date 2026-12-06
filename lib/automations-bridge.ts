// An adapter over BB's builtin `automations` plugin (BB 0.51.0), the one scheduler bot routines and
// check-backs run on, and the push-notifications plugin their reports go through. The plugins register
// their RPCs without `experimental_discoverable`, so nothing promises their shape across BB upgrades:
// every input is checked against the schema BB 0.51.0 enforces (strict, as BB is) before it is sent,
// and every output against the fields this plugin reads (tolerant of fields BB adds later). A shape
// change fails loudly here, never as a half-read row.
import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { permissionModeSchema } from "./new-thread-request";
import { errorCode, errorText } from "./kernel";

export const AUTOMATIONS_PLUGIN_ID = "automations";
/** The first line of every automation run's prompt in BB 0.51.0 (renderAutomationDueMessage). */
export const AUTOMATION_DUE_MARKER = /\[bb automation due:([A-Za-z0-9_-]{1,80})\]/;

const nonEmpty = z.string().min(1);
// BB 0.51.0 limits: cron and timezone at most 100 characters, names at most 200, runs pages at most 200.
const triggerInput = z.discriminatedUnion("triggerType", [
  z.strictObject({ triggerType: z.literal("schedule"), cron: nonEmpty.max(100), timezone: nonEmpty.max(100) }),
  z.strictObject({ triggerType: z.literal("once"), runAt: z.number().int().positive() }),
]);
const workspace = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("unmanaged"), path: nonEmpty.nullable(), branch: z.unknown().optional() }),
  z.strictObject({ type: z.literal("managed-worktree"), baseBranch: z.unknown() }),
  z.strictObject({ type: z.literal("personal") }),
]);
export const environmentSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("reuse"), environmentId: nonEmpty }),
  z.strictObject({ type: z.literal("host"), hostId: nonEmpty.optional(), workspace }),
  z.strictObject({ type: z.literal("project-default") }),
]);
export type AutomationEnvironment = z.infer<typeof environmentSchema>;
const agentExecutionSchema = z.strictObject({
  mode: z.literal("agent"), prompt: nonEmpty, providerId: nonEmpty, model: nonEmpty, reasoningLevel: nonEmpty, serviceTier: nonEmpty.optional(),
  permissionMode: permissionModeSchema, environment: environmentSchema, targetThreadId: nonEmpty.optional(),
});
export type AgentExecution = z.infer<typeof agentExecutionSchema>;

// ── Inputs: exactly what BB 0.51.0 accepts (its schemas are strict, so ours are too). ──
const automationRef = z.strictObject({ projectId: nonEmpty, automationId: nonEmpty });
const createInput = z.strictObject({
  projectId: nonEmpty, name: nonEmpty.max(200), enabled: z.boolean().optional(), trigger: triggerInput,
  execution: agentExecutionSchema, origin: z.enum(["human", "app", "agent"]), createdByThreadId: nonEmpty.optional(),
});
const updateInput = z.strictObject({
  projectId: nonEmpty, automationId: nonEmpty, name: nonEmpty.max(200).optional(), trigger: triggerInput.optional(), execution: agentExecutionSchema.optional(),
}).refine((value) => value.name !== undefined || value.trigger !== undefined || value.execution !== undefined, { error: "at least one field is required" });
const runInput = automationRef.extend({ idempotencyKey: nonEmpty.max(200).optional() });
const runsInput = automationRef.extend({ limit: z.number().int().positive().max(200).optional(), cursor: nonEmpty.optional() });
const listInput = z.union([z.strictObject({ projectId: nonEmpty }), z.strictObject({ targetThreadId: nonEmpty })]);

// ── Outputs: the fields this plugin reads. Extra fields a later BB adds are ignored, missing ones fail. ──
const runStatus = z.enum(["running", "succeeded", "failed", "skipped"]);
const automationSchema = z.object({
  id: z.string(), projectId: z.string(), name: z.string(), enabled: z.boolean(),
  trigger: z.discriminatedUnion("triggerType", [
    z.object({ triggerType: z.literal("schedule"), cron: z.string(), timezone: z.string() }),
    z.object({ triggerType: z.literal("once"), runAt: z.number() }),
  ]),
  execution: z.union([
    z.object({
      mode: z.literal("agent"), prompt: z.string(), providerId: z.string(), model: z.string(), reasoningLevel: z.string().optional(),
      serviceTier: z.string().optional(), permissionMode: z.string(), environment: z.unknown(), targetThreadId: z.string().optional(),
    }),
    z.object({ mode: z.literal("script") }),
  ]),
  origin: z.string(), createdByThreadId: z.string().nullable(),
  nextRunAt: z.number().nullable(), lastRunAt: z.number().nullable(), runCount: z.number(),
  lastRunStatus: runStatus.nullable(), lastRunThreadId: z.string().nullable(), lastError: z.string().nullable(),
  createdAt: z.number(), updatedAt: z.number(),
});
export type Automation = z.infer<typeof automationSchema>;
/** BB keeps a row it cannot decode and returns it as a problem instead of failing the whole list. */
const readResult = z.union([automationSchema, z.object({ id: z.string(), projectId: z.string(), name: z.string(), problem: z.string() })]);
const runSchema = z.object({
  id: z.string(), automationId: z.string(), threadId: z.string().nullable(), status: runStatus,
  trigger: z.enum(["schedule", "manual"]), skipReason: z.string().nullable(), error: z.string().nullable(),
  scheduledFor: z.number(), startedAt: z.number(), finishedAt: z.number().nullable(),
});

// BB 0.51.0 push-notifications: a thread's own level ("inherit" follows its parent or the default) and its ancestors' cap.
const PUSH_PLUGIN_ID = "push-notifications";
const effectiveLevel = z.enum(["muted", "input-only", "all"]);
type NotificationLevel = z.infer<typeof effectiveLevel>;
const ownLevel = z.enum(["inherit", ...effectiveLevel.options]);
const threadLevelSchema = z.object({ own: ownLevel, ancestorCap: z.object({ level: effectiveLevel, threadId: z.string() }).nullable() });

/** BB's automations plugin is not running: no routine can be created, changed or run until it is. */
export class AutomationsUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "AutomationsUnavailableError";
  }
}

const STATUS_TTL_MS = 30_000;
const UNAVAILABLE = "BB's Automations plugin is turned off. Turn it on in Settings → Plugins to schedule routines and check-backs.";

export function createAutomationsBridge(bb: Pick<BbPluginApi, "sdk" | "log">) {
  const rpc = async <T>(pluginId: string, method: string, input: JsonValue, output: z.ZodType<T>) =>
    // Parsed here as well as by the host, so a changed shape fails the same way on every BB build.
    output.parse(await bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema: output }));

  let cached: { at: number; value: string | null } | null = null;
  /** Null while BB's automations plugin runs, else why it cannot. */
  async function unavailable(force = false): Promise<string | null> {
    if (!force && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value;
    let value: string | null;
    try {
      const entry = (await bb.sdk.plugins.list()).plugins.find((plugin) => plugin.id === AUTOMATIONS_PLUGIN_ID);
      value = !entry ? "BB's Automations plugin is not installed. Routines and check-backs need it."
        : !entry.enabled || entry.status === "disabled" ? UNAVAILABLE
          : entry.status === "running" ? null
            : `BB's Automations plugin is ${entry.status}. Routines and check-backs resume once it is running.`;
    } catch (error) {
      value = `Could not reach BB's Automations plugin: ${errorText(error)}`;
    }
    cached = { at: Date.now(), value };
    return value;
  }
  const call = <S extends z.ZodType, T>(method: string, schema: S, output: z.ZodType<T>) => async (input: z.input<S>): Promise<T> => {
    const parsed = z.json().parse(JSON.parse(JSON.stringify(schema.parse(input))));
    const reason = await unavailable();
    if (reason !== null) throw new AutomationsUnavailableError(reason);
    try {
      return await rpc(AUTOMATIONS_PLUGIN_ID, method, parsed, output);
    } catch (error) {
      // A plugin turned off since the last check: say so instead of an RPC transport error.
      const code = errorCode(error);
      if (code === "plugin_not_found" || code === "plugin_not_running") {
        cached = null;
        throw new AutomationsUnavailableError(UNAVAILABLE);
      }
      throw error;
    }
  };
  return {
    availability: async (force = false) => {
      const reason = await unavailable(force);
      return reason === null ? { available: true as const, reason } : { available: false as const, reason };
    },
    list: call("automations_list", listInput, z.array(readResult)),
    get: call("automations_get", automationRef, readResult),
    create: call("automations_create", createInput, automationSchema),
    update: call("automations_update", updateInput, automationSchema),
    delete: call("automations_delete", automationRef, z.object({ ok: z.literal(true) })),
    pause: call("automations_pause", automationRef, automationSchema),
    resume: call("automations_resume", automationRef, automationSchema),
    run: call("automations_run", runInput, z.object({ run: runSchema })),
    runs: call("automations_runs", runsInput, z.object({ runs: z.array(runSchema), nextCursor: z.string().nullable() })),
    /**
     * One push through BB's push-notifications plugin. Returns how many channels it reached (0 when
     * none is set up or the send failed); a failure is logged, never thrown.
     */
    async notify(title: string, body: string, threadId: string): Promise<number> {
      try {
        const sent = await rpc(PUSH_PLUGIN_ID, "notifications.send", { title: title.slice(0, 4000), body: body.slice(0, 4000), threadId }, z.object({ ok: z.literal(true), channels: z.array(z.string()) }));
        return sent.channels.length;
      } catch (error) {
        bb.log.warn(`Routine notification failed: ${errorText(error)}`);
        return 0;
      }
    },
    /**
     * The level BB's push plugin applies to a thread, as far as a plugin can tell: its own level, else the
     * plugin's defaults (BB 0.51.0: "all" for top-level threads, "input-only" for children; a person can
     * change those, which no plugin can read), capped by its ancestors. Null when the push plugin cannot say.
     */
    async pushLevel(thread: { id: string; parentThreadId: string | null }): Promise<NotificationLevel | null> {
      let level: z.infer<typeof threadLevelSchema>;
      try {
        const { threads } = await rpc(PUSH_PLUGIN_ID, "threadNotifications.list", { threadIds: [thread.id] }, z.object({ threads: z.record(z.string(), threadLevelSchema) }));
        level = threads[thread.id] ?? { own: "inherit", ancestorCap: null };
      } catch {
        return null;
      }
      const own = level.own !== "inherit" ? level.own : thread.parentThreadId === null ? "all" : "input-only";
      const cap = level.ancestorCap?.level;
      return cap !== undefined && effectiveLevel.options.indexOf(cap) < effectiveLevel.options.indexOf(own) ? cap : own;
    },
    /** Set a thread's own level (a routine's own run thread only); a push plugin that cannot is ignored. */
    async setThreadLevel(threadId: string, level: z.infer<typeof ownLevel>) {
      await rpc(PUSH_PLUGIN_ID, "threadNotifications.set", { threadId, level }, threadLevelSchema).catch(() => undefined);
    },
  };
}
export type AutomationsBridge = ReturnType<typeof createAutomationsBridge>;
