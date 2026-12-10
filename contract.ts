import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AVATAR_EXPRESSION_IDS, AVATAR_MOTION_IDS, AVATAR_SHAPE_IDS, normalizeAvatarColor, normalizeAvatarExpression, normalizeAvatarMotion, normalizeAvatarShape } from "./lib/appearance";
import { newThreadRequestSchema } from "./lib/new-thread-request";
import { launchPresetSchema } from "./lib/launch-preset";
import { BOT_DIRECTORY_MAX_LIMIT } from "./lib/bot-directory";
import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES, MEMORY_LIMIT_ERROR, SOUL_MAX_CHARS } from "./lib/memory-limit";
import { parseFavoriteKey } from "./lib/switchable/rail";
import { approvalListsSchema, approvalsViewSchema } from "./lib/approvals";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const noControl = (value: string) => value.trim().length > 0 && !CONTROL_CHARS.test(value);
const id = z.string().min(1).max(256).refine(noControl, "Invalid identifier.");
export const harnessSelectionSchema = z.object({
  providerId: id.max(160), model: z.string().max(240).refine((value) => !CONTROL_CHARS.test(value), "Invalid model identifier."),
  reasoningLevel: id.max(80), serviceTier: id.max(80).optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
}).strict();
export type HarnessSelection = z.infer<typeof harnessSelectionSchema>;
const fallbackSchema = harnessSelectionSchema.refine((value) => Boolean(value.model.trim()), "Choose a fallback model.").nullable().optional();
const skillIdItem = z.string().min(1).max(512).refine(noControl, "Invalid skill identifier.");
const skillIdsSchema = z.array(skillIdItem).max(50).refine((ids) => new Set(ids).size === ids.length, "Select each skill once.").optional();
export const FAVORITE_MODELS_MAX = 12;
/**
 * Pinned rail entries, `<providerId>|<model>`. Part of the bot's API shape, but stored in
 * bot_switchable_prefs (#30), never in bots.data, so main's strict decoder reads every row after a rollback.
 */
const favoriteModelsSchema = z.array(z.string().min(3).max(400)).max(FAVORITE_MODELS_MAX, `Pin at most ${FAVORITE_MODELS_MAX} models.`).refine((ids) => new Set(ids).size === ids.length, "Pin each model once.").optional();
const favoriteModelsInputSchema = z.array(
  z.string().min(3).max(400).refine((value) => !CONTROL_CHARS.test(value) && parseFavoriteKey(value) !== null, "Favorite models must use <providerId>|<model>."),
).max(FAVORITE_MODELS_MAX, `Pin at most ${FAVORITE_MODELS_MAX} models.`).refine((ids) => new Set(ids).size === ids.length, "Pin each model once.").optional();
/** New conversations launch on bots-switchable (one thread across harnesses). Absent means false: live bots never change provider silently. */
const preferSwitchableSchema = z.boolean().optional();
const botOptions = { fallback: fallbackSchema, skillIds: skillIdsSchema, favoriteModels: favoriteModelsSchema, preferSwitchableProvider: preferSwitchableSchema };
const skillCatalogItem = z.object({ id: skillIdItem, name: z.string(), description: z.string().nullable(), provider: z.string().nullable() }).strict();
export type BotSkill = z.infer<typeof skillCatalogItem>;
const botDirectoryEntry = z.object({
  slug: z.string().min(1).max(200), name: z.string().min(1).max(200), author: z.string().min(1).max(160),
  category: z.string().min(1).max(80), description: z.string().max(1000), url: z.string().min(1).max(500),
  adds: z.number().int().nonnegative(),
}).strict();
const botDirectorySearchInput = z.object({
  query: z.string().trim().max(200).optional(), category: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(BOT_DIRECTORY_MAX_LIMIT).optional(),
}).strict();
export const avatarSchema = z.object({
  color: z.preprocess(normalizeAvatarColor, z.string().regex(/^#[0-9a-fA-F]{6}$/)),
  shape: z.preprocess(normalizeAvatarShape, z.enum(AVATAR_SHAPE_IDS)),
  expression: z.preprocess(normalizeAvatarExpression, z.enum(AVATAR_EXPRESSION_IDS)),
  motion: z.preprocess(normalizeAvatarMotion, z.enum(AVATAR_MOTION_IDS)),
}).strict();
export type BotAvatar = z.infer<typeof avatarSchema>;
export const stateFileSchema = z.enum(["SOUL.md", "MEMORY.md", "settings.json"]);
export type BotStateFile = z.infer<typeof stateFileSchema>;
export const stateHashesSchema = z.object({ "SOUL.md": z.string().nullable(), "AGENTS.md": z.string().nullable(), "MEMORY.md": z.string().nullable(), "settings.json": z.string().nullable() }).strict();
export const metadataSchema = z.object({
  ...botOptions,
  id, name: z.string().min(1).max(120), role: z.string().max(80), avatar: avatarSchema,
  hostId: id, stateReady: z.boolean(), legacyHomeProjectId: id.nullable(), linkedProjectIds: z.array(id),
  mainThreadId: id.nullable(), hiddenUntilActivity: z.boolean(), hiddenAt: z.number().nullable(),
  threadOrder: z.array(id).optional(),
  launchPreset: launchPresetSchema.nullable().optional(),
  sectionId: id.nullable(), order: z.number().int().nonnegative(),
  // agents and its hash are archived compatibility data, never injected or editable.
  // memory in a stored row is the frozen pre-BOT-40 copy; RPC outputs carry MEMORY.md's file text here instead.
  soul: z.string().max(SOUL_MAX_CHARS), agents: z.string().max(4096), memory: z.string().max(MEMORY_FILE_MAX_BYTES), settings: z.record(z.string(), z.json()),
  stateHashes: stateHashesSchema, updatedAt: z.number(), legacyProjectId: id.nullable(),
}).strict();
export type BotMetadata = z.infer<typeof metadataSchema>;
export const sectionSchema = z.object({ id, name: z.string().min(1).max(80), order: z.number().int().nonnegative() }).strict();
export type BotSection = z.infer<typeof sectionSchema>;
/** Which bot a thread belongs to, for the thread Info row and header picker. */
export const threadBotSchema = z.object({
  botId: id.nullable(),
  /** False when the bot comes from the parent or fork source rather than a binding. */
  explicit: z.boolean(),
  /** The user chose "No bot", so the thread no longer inherits one. */
  detached: z.boolean(),
  bots: z.array(z.object({ id, name: z.string(), role: z.string(), avatar: avatarSchema, hidden: z.boolean() }).strict()),
}).strict();
export type ThreadBot = z.infer<typeof threadBotSchema>;
/** What the thread's bot adds to the agent's system prompt, exactly as configured. */
export const threadBotPromptSchema = z.object({
  botId: id.nullable(),
  /** Set for an agent below the bot (BOT-52): it reads the bot's skills and gets no bot prompt. */
  agentOf: z.string().max(240).optional(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  /** Dynamic per-conversation instructions, then the static guidance BB appends with the bot's tools. */
  sections: z.array(z.object({ id: z.enum(["bot", "tools"]), title: z.string(), text: z.string() }).strict()),
}).strict();
export type ThreadBotPrompt = z.infer<typeof threadBotPromptSchema>;
const harnessLinkSchema = z.object({
  sourceThreadId: id, threadId: id, fromProviderId: id, providerId: id,
  fromModel: z.string().max(240), model: z.string().max(240), switchedAt: z.number().int().nonnegative(),
  reason: z.enum(["manual", "usage-limit", "provider-error", "model-removed"]).optional(),
}).strict();
export type HarnessLink = z.infer<typeof harnessLinkSchema>;
export const switchHistorySchema = z.object({
  id, threadId: id, botId: id.nullable(), at: z.number(), clientRequestId: z.string().nullable(),
  fromHarness: z.string(), fromModel: z.string(), toHarness: z.string(), toModel: z.string(),
  reason: z.enum(["manual", "usage-limit", "provider-error", "model-removed", "picker"]), noteChars: z.number().int().nonnegative(),
}).strict();
export type SwitchHistory = z.infer<typeof switchHistorySchema>;
const hostSchema = z.object({ id, name: z.string(), connected: z.boolean() }).strict();
const projectSchema = z.object({ id, name: z.string() }).strict();
// hostIds: the machines with a checkout of the project, its default source first. Seeds where a new chat runs.
const projectListEntrySchema = projectSchema.extend({ hostIds: z.array(id).optional() }).strict();
const hostPathSchema = z.string().trim().min(1).max(4096).refine((value) => !value.includes("\0"), "Path must not contain NUL");
export const projectCreateInputSchema = z.object({
  requestId: z.uuid(), name: z.string().trim().min(1).max(120), hostId: id, path: hostPathSchema,
}).strict();
export type ProjectCreateInput = z.infer<typeof projectCreateInputSchema>;
export const projectBrowseInputSchema = z.object({ hostId: id, path: hostPathSchema.optional() }).strict();
export const projectBrowseOutputSchema = z.object({
  directory: z.string(), parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string(), path: z.string() }).strict()), truncated: z.boolean(),
}).strict();
export const projectOwnerSchema = z.object({ projectId: id, botId: id }).strict();
export type ProjectOwner = z.infer<typeof projectOwnerSchema>;
const RESERVED_SETTING_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export const settingKeySchema = z.string().min(1).max(120).refine((key) => !RESERVED_SETTING_KEYS.has(key) && !CONTROL_CHARS.test(key), "Reserved setting key");
function hasReservedOwnKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  for (const key of RESERVED_SETTING_KEYS) {
    if (Object.hasOwn(value, key)) return true;
  }
  return false;
}
// Zod v4's z.record() silently strips own "__proto__" keys instead of passing them to the key schema.
// Rewrite objects carrying any reserved own key before z.record() rather than using z.custom(), because
// BB exports registered tool schemas with z.toJSONSchema(schema, { io: "input" }) (rejecting z.custom()).
function strictSettingsRecord<V extends z.ZodType>(valueSchema: V) {
  return z.preprocess(
    (value) => (hasReservedOwnKey(value) ? { constructor: null } : value),
    z.record(settingKeySchema, valueSchema),
  );
}
export const strictSettingsRecordSchema = strictSettingsRecord(z.json());
const settingsObjectSchema = strictSettingsRecordSchema.refine((value) => `${JSON.stringify(value, null, 2)}\n`.length <= 16384, "settings.json is too large");
const memoryInputSchema = z.string().max(MEMORY_MAX_CHARS, MEMORY_LIMIT_ERROR);
const editFields = { ...botOptions, favoriteModels: favoriteModelsInputSchema, name: z.string().trim().min(1).max(120), role: z.string().trim().max(80), avatar: avatarSchema, sectionId: id.nullable(), linkedProjectIds: z.array(id).max(100), ownedProjectIds: z.array(id).max(100).optional(), soul: z.string().max(SOUL_MAX_CHARS), memory: memoryInputSchema.optional(), settings: settingsObjectSchema.optional() };
const stateOutput = z.object({ botId: id, file: stateFileSchema, content: z.string(), sha256: z.string() }).strict();
export const stateUpdateSchema = z.object({ file: stateFileSchema, content: z.string(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().superRefine((value, ctx) => {
  const limit = value.file === "MEMORY.md" ? MEMORY_MAX_CHARS : value.file === "SOUL.md" ? SOUL_MAX_CHARS : 16384;
  if (value.content.length > limit) ctx.addIssue({ code: "custom", path: ["content"], message: value.file === "MEMORY.md" ? MEMORY_LIMIT_ERROR : `${value.file} is too large` });
});
export const stateTargetSchema = z.enum(["identity", "memory", "settings", "project"]);
export const stateReadSchema = z.object({ target: stateTargetSchema }).strict();
const settingKey = settingKeySchema;
export const stateMutationSchema = z.union([
  z.object({ target: z.literal("identity"), action: z.literal("set"), expectedRevision: z.number().int().nonnegative(), name: z.string().trim().min(1).max(120).optional(), role: z.string().trim().max(80).optional(), soul: z.string().max(SOUL_MAX_CHARS).optional() }).strict().refine((value) => [value.name, value.role, value.soul].some((field) => field !== undefined), "Provide at least one identity field"),
  z.object({ target: z.literal("memory"), action: z.literal("overwrite"), content: memoryInputSchema, expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ target: z.literal("memory"), action: z.enum(["append", "forget"]), fact: z.string().trim().min(1).max(2000).regex(/^[^\r\n]+$/, "A fact must be a single line") }).strict(),
  z.object({ target: z.literal("settings"), action: z.literal("set"), values: strictSettingsRecordSchema.refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 100, "Provide 1–100 settings") }).strict(),
  z.object({ target: z.literal("settings"), action: z.literal("unset"), keys: z.array(settingKey).min(1).max(100) }).strict(),
  z.object({ target: z.literal("project"), action: z.enum(["join", "leave", "own", "release"]), projectId: id }).strict(),
]);
export type BotStateMutation = z.infer<typeof stateMutationSchema>;
// Native function-calling providers require an object at the schema root.
// The union above remains the authoritative target/action boundary validator.
export function normalizeStateMutation(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null && field !== undefined));
}
export const stateMutationToolSchema = z.object({
  target: stateTargetSchema, action: z.enum(["set", "overwrite", "append", "forget", "unset", "join", "leave", "own", "release"]),
  expectedRevision: z.number().int().nonnegative().nullish().describe("Required for identity/set. Otherwise omit or null."),
  name: z.string().trim().min(1).max(120).nullish().describe("Identity/set only. Otherwise omit or null."), role: z.string().trim().max(80).nullish().describe("Identity/set only. Otherwise omit or null."),
  soul: z.string().max(SOUL_MAX_CHARS).nullish().describe("Identity/set only. Otherwise omit or null."),
  content: memoryInputSchema.nullish().describe(`Complete replacement MEMORY.md for memory/overwrite; at most ${MEMORY_MAX_LINES} lines and ${MEMORY_MAX_CHARS} characters. Prefer memory_update for one entry. Otherwise omit or null.`),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullish().describe("Required for memory/overwrite; use sha256 from a fresh memory read. Otherwise omit or null."),
  fact: z.string().trim().min(1).max(2000).nullish().describe("Required for memory append/forget. Otherwise omit or null."),
  // Keep valueSchema z.unknown() so tool JSON Schema stays free of recursive z.json() $refs;
  // stateMutationSchema in superRefine still enforces z.json() values after reserved-key checks.
  values: strictSettingsRecord(z.unknown()).nullish().describe("Required for settings/set. Otherwise omit or null."), keys: z.array(settingKey).min(1).max(100).nullish().describe("Required for settings/unset. Otherwise omit or null."), projectId: id.nullish().describe("Required for project join/leave/own/release. Otherwise omit or null."),
}).strict().superRefine((value, ctx) => {
  const result = stateMutationSchema.safeParse(normalizeStateMutation(value));
  if (!result.success) ctx.addIssue({ code: "custom", message: result.error.issues.some((issue) => issue.message === MEMORY_LIMIT_ERROR) ? MEMORY_LIMIT_ERROR : "Invalid target/action fields. Use identity/set with expectedRevision and fields; memory/append|forget with fact or memory/overwrite with content and expectedSha256 from bot_read_state; settings/set with values or unset with keys; project/join|leave|own|release with projectId." });
});
export const stateMutationResultSchema = z.object({ botId: id, target: stateTargetSchema, changed: z.boolean(), revision: z.number(), state: z.json() }).strict();

const workflowStatusSchema = z.enum(["working", "waiting", "error", "idle"]);
export const workflowRunSchema = z.object({
  key: z.string().min(1), ownerThreadId: id, name: z.string(), runId: z.string().nullable(), status: workflowStatusSchema, startedAt: z.number(),
  agents: z.array(z.object({ threadId: id, title: z.string(), status: workflowStatusSchema, createdAt: z.number() }).strict()),
}).strict();

/** A bot's unreviewed greens and open reds (BOT-48), with when the newest of each was raised. */
export const raiseCountSchema = z.object({ botId: id, done: z.number().int().nonnegative(), stuck: z.number().int().nonnegative(), doneAt: z.number(), stuckAt: z.number(), decide: z.number().int().nonnegative().optional(), decideAt: z.number().optional() }).strict();
export type RaiseCount = z.infer<typeof raiseCountSchema>;

// ── Wave 3: routines, check-backs and pause holds ──
const routineTriggerSchema = z.discriminatedUnion("triggerType", [
  z.object({ triggerType: z.literal("schedule"), cron: z.string().trim().min(9).max(100), timezone: z.string().trim().min(1).max(100) }).strict(),
  z.object({ triggerType: z.literal("once"), runAt: z.number().int().positive() }).strict(),
]);
export type RoutineTrigger = z.infer<typeof routineTriggerSchema>;
export const routineExecutionSchema = z.object({
  providerId: id.max(160), model: id.max(240), reasoningLevel: id.max(80), serviceTier: id.max(80).optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]),
}).strict();
export type RoutineExecution = z.infer<typeof routineExecutionSchema>;
/** main: the run arrives in the bot's conversation; fresh: each run is a new thread under the bot. */
export const routineTargetSchema = z.enum(["main", "fresh"]);
export type RoutineTarget = z.infer<typeof routineTargetSchema>;
const routineRunStatusSchema = z.enum(["running", "quiet", "reported", "failed", "skipped"]);
const routineLastRunSchema = z.object({ status: routineRunStatusSchema, at: z.number(), manual: z.boolean(), threadId: id.nullable(), summary: z.string().nullable() }).strict();
export const routineViewSchema = z.object({
  automationId: id, name: z.string(), prompt: z.string(), enabled: z.boolean(), pausedByHold: z.boolean(), quietEnabled: z.boolean(),
  trigger: routineTriggerSchema.nullable(), target: routineTargetSchema, projectId: id, targetThreadId: id.nullable(),
  execution: routineExecutionSchema.nullable(), nextRunAt: z.number().nullable(), lastRun: routineLastRunSchema.nullable(),
  lastError: z.string().nullable(), problem: z.string().nullable(),
  /** BB's updatedAt for the automation: an edit made from an older copy is refused. */
  revision: z.number(),
}).strict();
export type RoutineView = z.infer<typeof routineViewSchema>;
export type RoutineLastRunView = z.infer<typeof routineLastRunSchema>;
const routineFields = {
  botId: id, name: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1).max(20_000), trigger: routineTriggerSchema,
  target: routineTargetSchema, projectId: id.optional(), execution: routineExecutionSchema.optional(), quietEnabled: z.boolean(),
};
const routineRef = { botId: id, automationId: id };
export const routineRunViewSchema = z.object({ runKey: id, status: routineRunStatusSchema, quiet: z.boolean(), manual: z.boolean(), threadId: id.nullable(), summary: z.string().nullable(), startedAt: z.number(), finishedAt: z.number().nullable() }).strict();
export type RoutineRunView = z.infer<typeof routineRunViewSchema>;
export const checkBackViewSchema = z.object({ id, botId: id, threadId: id, messageId: id.nullable(), dueAt: z.number(), note: z.string(), status: z.enum(["pending", "firing", "done", "cancelled", "failed"]), finishedAt: z.number().nullable() }).strict();
export type CheckBackView = z.infer<typeof checkBackViewSchema>;
export const pauseScopeSchema = z.enum(["bot", "routines", "section", "all"]);
export type PauseScope = z.infer<typeof pauseScopeSchema>;
export const pauseStateSchema = z.object({
  holds: z.array(z.object({ kind: pauseScopeSchema, targetId: id, pausedAt: z.number() }).strict()),
  /** Bots that are paused by their own hold, their section's, or the global one. */
  pausedBotIds: z.array(id),
  /** Bots whose routines are held (a paused bot, or Pause routines). */
  routinesPausedBotIds: z.array(id),
  /** Threads a pause could not stop (or `<botId>:threads` when the bot's threads could not be listed). */
  stopFailed: z.array(z.string()).optional(),
}).strict();
export type PauseState = z.infer<typeof pauseStateSchema>;
const availabilitySchema = { available: z.boolean(), reason: z.string().nullable() };
// Wave 5: the Memory panel, the bot menu and the Team panel.
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const memoryPath = z.string().min(1).max(260).refine((value) => !CONTROL_CHARS.test(value), "Path must not contain control characters.");
const memoryKind = z.enum(["index", "topic", "log", "thread"]);
const memoryFileInfo = z.object({ path: z.string(), name: z.string(), bytes: z.number().int().nonnegative(), modifiedAt: z.number() }).strict();
export const memoryOverviewSchema = z.object({
  botId: id,
  index: z.object({ lines: z.number().int(), chars: z.number().int(), maxLines: z.number().int(), maxChars: z.number().int(), loadedLines: z.number().int(), loadedChars: z.number().int(), truncated: z.boolean(), hash: sha }).strict(),
  topics: z.array(memoryFileInfo.extend({ title: z.string().nullable(), description: z.string().nullable(), aliases: z.array(z.string()) }).strict()),
  logs: z.array(memoryFileInfo),
  threads: z.array(memoryFileInfo.extend({ threadId: id }).strict()),
}).strict();
export type MemoryOverview = z.infer<typeof memoryOverviewSchema>;
export const memoryDocSchema = z.object({ path: z.string(), kind: memoryKind, text: z.string(), hash: sha, exists: z.boolean(), editable: z.boolean(), maxChars: z.number().int().nullable(), maxLines: z.number().int().nullable() }).strict();
export type MemoryPanelDoc = z.infer<typeof memoryDocSchema>;
/** A whole-file save: saved, or the file as it is now when someone (usually the bot) wrote first. */
export const memorySaveSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), doc: memoryDocSchema }).strict(),
  z.object({ status: z.literal("conflict"), doc: memoryDocSchema }).strict(),
]);
export type MemorySave = z.infer<typeof memorySaveSchema>;
export const memoryJournalEntrySchema = z.object({
  id, at: z.number(), path: z.string(), actor: z.enum(["bot", "person", "import"]), via: z.string(), threadId: id.optional(),
  kind: z.enum(["created", "edited", "deleted"]), afterHash: z.string().nullable(), diff: z.string(), added: z.number().int(), removed: z.number().int(),
  canRevert: z.boolean(), revertUnavailableReason: z.string().optional(),
  /** The file is still what this row left, so Undo applies now. */
  current: z.boolean(),
  /** The row's text is kept exactly, so Restore can put the file back to it. */
  restorable: z.boolean(),
}).strict();
export type MemoryJournalView = z.infer<typeof memoryJournalEntrySchema>;
export const teamItemSchema = z.object({
  id: z.string(), source: z.enum(["worker", "raise"]), status: z.enum(["needs-you", "working", "in-review", "done", "stopped"]),
  taskKey: z.string(), threadId: id, botId: id.nullable(), botName: z.string().nullable(), title: z.string().nullable(),
  label: z.string(), detail: z.string(), prNumber: z.number().int().nullable(), at: z.number(),
  /** false when BB could not read the thread just now: shown, but not a link. Deleted threads are left out. */
  available: z.boolean().optional(),
}).strict();
export type TeamItemView = z.infer<typeof teamItemSchema>;
const teamPath = z.string().max(2400).refine((value) => !value.includes("\0"), "Path must not contain NUL");
const teamEntrySchema = z.object({ name: z.string(), path: z.string(), kind: z.enum(["file", "folder"]), bytes: z.number().int().nonnegative(), modifiedAt: z.number() }).strict();
export type TeamEntry = z.infer<typeof teamEntrySchema>;
export const teamFileSchema = z.object({ path: z.string(), text: z.string(), hash: z.string(), bytes: z.number().int().nonnegative(), modifiedAt: z.number(), binary: z.boolean() }).strict();
export type TeamFileView = z.infer<typeof teamFileSchema>;
const teamSaveSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), file: teamFileSchema }).strict(),
  z.object({ status: z.literal("conflict"), file: teamFileSchema.nullable() }).strict(),
]);
export type TeamSave = z.infer<typeof teamSaveSchema>;

/** One open decision as the Questions panel shows it (bot_raise "decide", PR #71's bot_decisions). */
export const openDecisionSchema = z.object({
  id, taskKey: z.string().nullable(), lane: z.string().nullable(), question: z.string(), context: z.string().nullable(),
  options: z.array(z.string()), recommendation: z.string().nullable(), createdAt: z.number(), answeredAt: z.number().nullable(),
}).strict();
export type OpenDecision = z.infer<typeof openDecisionSchema>;
const decisionAnswerSchema = z.object({
  decisionId: id.max(64), selectedOption: z.string().max(160).nullish(), customText: z.string().max(2000).nullish(),
}).strict();
export const rpcContract = defineRpcContract({
  memory_overview: { input: z.object({ botId: id }).strict(), output: memoryOverviewSchema },
  memory_file_read: { input: z.object({ botId: id, path: memoryPath }).strict(), output: memoryDocSchema },
  memory_file_write: { input: z.object({ botId: id, path: memoryPath, text: z.string().max(MEMORY_FILE_MAX_BYTES), expectedHash: sha }).strict(), output: memorySaveSchema },
  memory_file_delete: { input: z.object({ botId: id, path: memoryPath, expectedHash: sha }).strict(), output: memorySaveSchema },
  memory_journal_list: { input: z.object({ botId: id, path: memoryPath.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(), output: z.object({ entries: z.array(memoryJournalEntrySchema), liveHashes: z.record(z.string(), z.string().nullable()) }).strict() },
  memory_journal_undo: { input: z.object({ botId: id, entryId: id }).strict(), output: z.object({ ok: z.literal(true), path: z.string() }).strict() },
  memory_journal_restore: { input: z.object({ botId: id, entryId: id, expectedHash: sha.nullable() }).strict(), output: memorySaveSchema },
  bot_pin_set: { input: z.object({ botId: id, pinned: z.boolean() }).strict(), output: z.object({ pinnedBotIds: z.array(id) }).strict() },
  bot_section_set: { input: z.object({ botId: id, sectionId: id.nullable() }).strict(), output: metadataSchema },
  bot_duplicate: { input: z.object({ botId: id }).strict(), output: metadataSchema },
  conversation_branch: { input: z.object({ botId: id, threadId: id }).strict(), output: z.object({ threadId: id }).strict() },
  team_board: { input: z.null(), output: z.object({ items: z.array(teamItemSchema), hidden: z.record(z.string(), z.number().int().nonnegative()).optional() }).strict() },
  team_files_list: { input: z.object({ path: teamPath }).strict(), output: z.object({ path: z.string(), entries: z.array(teamEntrySchema), truncated: z.boolean() }).strict() },
  team_files_read: { input: z.object({ path: teamPath }).strict(), output: teamFileSchema },
  team_files_write: { input: z.object({ path: teamPath, text: z.string().max(256 * 1024), expectedHash: z.string().max(64).nullable() }).strict(), output: teamSaveSchema },
  team_files_mkdir: { input: z.object({ path: teamPath }).strict(), output: teamEntrySchema },
  team_files_delete: { input: z.object({ path: teamPath, expectedKind: z.enum(["file", "folder"]), expectedHash: z.string().max(64).nullable() }).strict(), output: z.object({ removed: z.boolean() }).strict() },
  bot_skill_catalog: { input: z.null(), output: z.array(skillCatalogItem) },
  bot_directory_search: { input: botDirectorySearchInput, output: z.array(botDirectoryEntry) },
  harness_context: {
    input: z.object({ threadId: id }).strict(),
    output: z.object({
      execution: harnessSelectionSchema, environmentId: id.nullable(), canSwitch: z.boolean(),
      /** Why the switch is unavailable, so the UI can say the real reason. Null when it is available. */
      switchBlock: z.enum(["running", "continued", "archived", "no-workspace"]).nullable().optional(),
      previous: harnessLinkSchema.nullable(), next: harnessLinkSchema.nullable(),
    }).strict().nullable(),
  },
  harness_switch: {
    input: z.object({ sourceThreadId: id, execution: harnessSelectionSchema }).strict(),
    /** `inPlace`: the harness stayed the same, so the model or reasoning level changed on this thread. */
    output: z.object({ threadId: id, inPlace: z.boolean().optional() }).strict(),
  },
  /** What the Provider Rail needs for one thread: its path, the bot's pins and default, and recent switches. */
  provider_rail_context: {
    input: z.object({ threadId: id }).strict(),
    output: z.object({
      botId: id.nullable(),
      /** "switchable": the thread runs on bots-switchable, so every harness change stays on this thread. */
      path: z.enum(["switchable", "native"]),
      favoriteModels: z.array(z.string()),
      botDefault: harnessSelectionSchema.nullable(),
      /** The bot's fallback harness, which the failed-turn bar opens the rail on. */
      fallbackHarness: z.enum(["claude", "codex", "antigravity", "devin"]).nullable(),
      history: z.array(switchHistorySchema),
    }).strict(),
  },
  /** Pins or unpins one rail entry on the thread's bot. */
  provider_rail_favorite: {
    input: z.object({ botId: id, key: z.string().min(3).max(400).refine((value) => !CONTROL_CHARS.test(value), "Invalid model key."), pinned: z.boolean() }).strict(),
    output: z.object({ favoriteModels: z.array(z.string()) }).strict(),
  },
  /**
   * The bot conversation a thread belongs to, as segments (lib/segments.ts): every
   * segment before this one, oldest first, each with the divider after it, and the
   * messages that can anchor its history.
   */
  conversation_segments: {
    input: z.object({ threadId: id }).strict(),
    output: z.object({
      botId: id.nullable(),
      earlier: z.array(z.object({
        threadId: id, title: z.string(),
        divider: z.object({ kind: z.enum(["switch", "continued"]), label: z.string(), reason: harnessLinkSchema.shape.reason.unwrap().nullable(), at: z.number().nullable() }).strict(),
      }).strict()),
      anchorMessageId: z.string().nullable(),
      /**
       * Messages from the first turn and the next user message, in order. The history renders above
       * the first one BB shows. The next user message still works if the opening turn has no visible reply.
       */
      anchorMessageIds: z.array(z.string()).max(50),
      /** False while the first turn may still add messages; ask again later. */
      anchorFinal: z.boolean(),
      /** The conversation's newest segment; equals threadId when this is the live one, null when threadId is not a segment. */
      newestThreadId: id.nullable(),
    }).strict(),
  },
  /** The last assistant message of each thread, for the bot row's subtitle. `updatedAt` keys the cache. */
  thread_last_messages: {
    input: z.object({ threads: z.array(z.object({ threadId: id, updatedAt: z.number().finite() }).strict()).max(200) }).strict(),
    output: z.array(z.object({ threadId: id, text: z.string() }).strict()),
  },
  thread_bot: { input: z.object({ threadId: id }).strict(), output: threadBotSchema },
  thread_bot_prompt: { input: z.object({ threadId: id }).strict(), output: threadBotPromptSchema },
  /** Keyed by BB message id: a label for each user message this plugin sent without a sender (BOT-39), else null. */
  plugin_message_labels: {
    input: z.object({ keys: z.array(z.string().max(200)).max(100) }).strict(),
    output: z.record(z.string(), z.object({ kind: z.enum(["worker-board", "bot-message"]), label: z.string() }).strict().nullable()),
  },
  conversation_set_bot: { input: z.object({ threadId: id, botId: id.nullable() }).strict(), output: z.object({ ok: z.literal(true), threadIds: z.array(id) }).strict() },
  workflow_runs: { input: z.null(), output: z.object({ runs: z.array(workflowRunSchema) }).strict() },
  bots_list: { input: z.null(), output: z.object({ bots: z.array(metadataSchema), hosts: z.array(hostSchema), sections: z.array(sectionSchema), projects: z.array(projectListEntrySchema), threadBindings: z.array(z.object({ threadId: id, botId: id }).strict()), warnings: z.array(z.string()), personalProjectId: id, projectOwners: z.array(projectOwnerSchema).optional(), completions: z.array(z.object({ threadId: id, completedAt: z.number() }).strict()).optional(), detachedThreadIds: z.array(id).optional(), visibleSubagentIds: z.array(id).optional(), harnessLinks: z.array(harnessLinkSchema).optional(), segmentsSince: z.number().optional(), lateBoundThreadIds: z.array(id).optional(), raiseCounts: z.array(raiseCountSchema).optional(), agentLeads: z.array(z.object({ threadId: id, botId: id }).strict()).optional(), pause: pauseStateSchema.optional(), pinnedBotIds: z.array(id).optional() }).strict() },
  /** The Questions panel: open decisions of the bot whose conversation this thread is; empty for any other thread. */
  bot_decisions_list: { input: z.object({ threadId: id }).strict(), output: z.object({ botId: id.nullable(), decisions: z.array(openDecisionSchema) }).strict() },
  /** His answers to some or all of them, sent as one message in his words; only those answered clear. */
  bot_decisions_answer: {
    input: z.object({ threadId: id, answers: z.array(decisionAnswerSchema).min(1).max(20) }).strict(),
    output: z.object({ sent: z.number().int().nonnegative(), remaining: z.number().int().nonnegative() }).strict(),
  },
  raises_mark_seen: { input: z.object({ botId: id }).strict(), output: z.object({ cleared: z.number().int().nonnegative() }).strict() },
  raises_conversation_opened: { input: z.object({ threadId: id, openedAt: z.number().int().nonnegative().optional() }).strict(), output: z.object({ cleared: z.number().int().nonnegative() }).strict() },
  project_browse: { input: projectBrowseInputSchema, output: projectBrowseOutputSchema },
  project_create: { input: projectCreateInputSchema, output: projectSchema },
  bot_create: { input: z.object({ ...editFields, hostId: id, launchPreset: launchPresetSchema.nullable().optional() }).strict(), output: metadataSchema },
  bot_update: { input: z.object({ ...editFields, hostId: id.optional(), launchPreset: launchPresetSchema.nullable().optional(), botId: id, expectedUpdatedAt: z.number().finite(), expectedStateHashes: stateHashesSchema }).strict(), output: metadataSchema },
  bot_prepare: { input: z.object({ botId: id }).strict(), output: metadataSchema },
  bots_reorder: { input: z.object({ bots: z.array(z.object({ botId: id, sectionId: id.nullable() }).strict()).max(500) }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  section_create: { input: z.object({ name: z.string().trim().min(1).max(80) }).strict(), output: sectionSchema },
  section_update: { input: z.object({ sectionId: id, name: z.string().trim().min(1).max(80) }).strict(), output: sectionSchema },
  section_delete: { input: z.object({ sectionId: id }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  bot_delete: { input: z.object({ botId: id }).strict(), output: z.object({ unassignedConversations: z.number().int().nonnegative() }).strict() },
  visibility_set: { input: z.object({ botId: id, hiddenUntilActivity: z.boolean() }).strict(), output: metadataSchema },
  main_set: { input: z.object({ botId: id, threadId: id }).strict(), output: metadataSchema },
  conversation_create: { input: z.object({ botId: id, request: newThreadRequestSchema, makeMain: z.boolean().optional() }).strict(), output: z.object({ threadId: id }).strict() },
  conversation_fork: { input: z.object({ botId: id, sourceThreadId: id, request: newThreadRequestSchema }).strict(), output: z.object({ threadId: id }).strict() },
  conversation_complete: { input: z.object({ threadId: id, completed: z.boolean() }).strict(), output: z.object({ ok: z.literal(true), threadIds: z.array(id) }).strict() },
  subagent_visibility_set: { input: z.object({ threadId: id, visible: z.boolean() }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  conversation_nest: { input: z.object({ threadId: id, parentThreadId: id }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  conversation_reorder: { input: z.object({ botId: id, threadId: id, targetThreadId: id, position: z.enum(["before", "after"]) }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  conversation_assign: { input: z.object({ botId: id, threadId: id, placeFirst: z.boolean().optional() }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  state_read: { input: z.object({ botId: id, file: stateFileSchema }).strict(), output: stateOutput },
  state_update: { input: stateUpdateSchema.safeExtend({ botId: id }), output: stateOutput },
  state_apply: { input: z.object({ botId: id, change: stateMutationSchema }).strict(), output: stateMutationResultSchema },
  // A bot's approvals list (lib/approvals.ts). Set replaces both lists; a loosening edit needs a reason.
  bot_approvals_get: { input: z.object({ botId: id }).strict(), output: approvalsViewSchema },
  bot_approvals_set: { input: z.object({ botId: id, ...approvalListsSchema.shape, expectedRevision: z.number().int().nonnegative(), by: z.string().trim().min(1).max(160), reason: z.string().max(300).nullish() }).strict(), output: approvalsViewSchema },
  routines_list: { input: z.object({ botId: id }).strict(), output: z.object({ ...availabilitySchema, routines: z.array(routineViewSchema), mainThreadId: id.nullable(), defaults: routineExecutionSchema.nullable() }).strict() },
  routine_create: { input: z.object(routineFields).strict(), output: routineViewSchema },
  routine_update: { input: z.object({ ...routineFields, automationId: id, expectedRevision: z.number().finite() }).strict(), output: routineViewSchema },
  routine_delete: { input: z.object(routineRef).strict(), output: z.object({ ok: z.literal(true) }).strict() },
  routine_set_quiet: { input: z.object({ ...routineRef, quietEnabled: z.boolean() }).strict(), output: routineViewSchema },
  routine_set_enabled: { input: z.object({ ...routineRef, enabled: z.boolean() }).strict(), output: routineViewSchema },
  routine_run_now: { input: z.object(routineRef).strict(), output: z.object({ runKey: id, joined: z.boolean().optional() }).strict() },
  routine_runs: { input: z.object({ ...routineRef, limit: z.number().int().min(1).max(200).optional() }).strict(), output: z.object({ runs: z.array(routineRunViewSchema) }).strict() },
  check_backs_list: { input: z.object({ threadId: id }).strict(), output: z.object({ checkBacks: z.array(checkBackViewSchema) }).strict() },
  check_back_cancel: { input: z.object({ id }).strict(), output: checkBackViewSchema },
  pause_set: { input: z.object({ scope: pauseScopeSchema, targetId: id.nullable(), paused: z.boolean() }).strict(), output: pauseStateSchema },
  pause_state: { input: z.null(), output: pauseStateSchema },
  sidebar_toggle: { input: z.null(), output: z.object({ threadList: z.string() }).strict() },
});
