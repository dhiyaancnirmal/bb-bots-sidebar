import { z } from "zod";

export const BOARD_MESSAGE_KINDS = ["status", "claim", "artifact", "blocker", "handoff", "decision", "note"] as const;
export const BOARD_CLAIM_SCOPES = ["file", "task", "lane"] as const;
export const BOARD_DECISION_STATUSES = ["pending", "approved", "rejected", "snoozed", "converted"] as const;
export const BOARD_RESOLUTION_STATUSES = ["approved", "rejected", "snoozed", "converted"] as const;
export const BOARD_TASK_STATUSES = ["triage", "in_progress", "blocked", "done"] as const;
export const BOARD_TASK_PRIORITIES = ["p0", "p1", "p2", "p3"] as const;
export const BOARD_DEFAULT_CLAIM_TTL_MS = 30 * 60 * 1000;
export const BOARD_MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

export const boardMessageKindSchema = z.enum(BOARD_MESSAGE_KINDS);
export const boardClaimScopeSchema = z.enum(BOARD_CLAIM_SCOPES);
export const boardDecisionStatusSchema = z.enum(BOARD_DECISION_STATUSES);
export const boardResolutionStatusSchema = z.enum(BOARD_RESOLUTION_STATUSES);
export const boardTaskStatusSchema = z.enum(BOARD_TASK_STATUSES);
export const boardTaskPrioritySchema = z.enum(BOARD_TASK_PRIORITIES);
export type BoardMessageKind = z.infer<typeof boardMessageKindSchema>;
export type BoardClaimScope = z.infer<typeof boardClaimScopeSchema>;
export type BoardDecisionStatus = z.infer<typeof boardDecisionStatusSchema>;
export type BoardResolutionStatus = z.infer<typeof boardResolutionStatusSchema>;
export type BoardTaskStatus = z.infer<typeof boardTaskStatusSchema>;
export type BoardTaskPriority = z.infer<typeof boardTaskPrioritySchema>;

const boardId = z.string().trim().min(1).max(160);
const timestamp = z.number().int().nonnegative();
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const boundedJson = (value: unknown, bytes: number) => jsonBytes(value) <= bytes;

export const boardChannelSlugSchema = z.preprocess(
  (value) => typeof value === "string" ? value.trim().replace(/^#/, "").toLowerCase() : value,
  z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, numbers, and hyphens"),
);
export const boardRefSchema = z.object({
  type: z.enum(["thread", "task", "decision", "claim", "message", "file", "url", "project", "other"]),
  id: z.string().trim().min(1).max(200).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  url: z.string().trim().min(1).max(1000).optional(),
  path: z.string().trim().min(1).max(1000).optional(),
}).strict().refine((value) => Boolean(value.id || value.label || value.url || value.path), "A reference needs an id, label, URL, or path");
export const boardRefsSchema = z.array(boardRefSchema).max(20).refine((value) => boundedJson(value, 8192), "At most 20 references and 8 KiB of reference JSON");
export const boardMentionSchema = z.object({
  botId: boardId.optional(), threadId: boardId.optional(), label: z.string().trim().min(1).max(120).optional(),
}).strict().refine((value) => Boolean(value.botId || value.threadId || value.label), "A mention needs a bot, thread, or label");
export const boardMentionsSchema = z.array(boardMentionSchema).max(20).refine((value) => boundedJson(value, 4096), "At most 20 mentions and 4 KiB of mention JSON");
export const boardDecisionOptionsSchema = z.array(z.object({
  id: z.string().trim().min(1).max(80).optional(), label: z.string().trim().min(1).max(160), description: z.string().trim().max(1000).optional(),
}).strict()).max(12).refine((value) => boundedJson(value, 8192), "At most 12 options and 8 KiB of option JSON");
export const boardAttachmentsSchema = z.array(boardRefSchema).max(10).refine((value) => boundedJson(value, 8192), "At most 10 attachments and 8 KiB of attachment JSON");
export const boardTagsSchema = z.array(z.string().trim().min(1).max(40)).max(20)
  .refine((value) => new Set(value).size === value.length, "Tags must be unique");

export const boardChannelSchema = z.object({
  id: boardId, slug: z.string().min(1).max(80), name: z.string().min(1).max(120), projectId: boardId.nullable(),
  description: z.string().max(1000), createdAt: timestamp, archivedAt: timestamp.nullable(),
}).strict();
export type BoardChannel = z.infer<typeof boardChannelSchema>;
export const boardMessageSchema = z.object({
  id: boardId, channelId: boardId, authorBotId: boardId.nullable(), authorThreadId: boardId.nullable(), authorLabel: z.string().min(1).max(160),
  kind: boardMessageKindSchema, body: z.string().min(1).max(4000), refs: boardRefsSchema, mentions: boardMentionsSchema, createdAt: timestamp,
}).strict();
export type BoardMessage = z.infer<typeof boardMessageSchema>;
export const boardClaimSchema = z.object({
  id: boardId, channelId: boardId, resourceKey: z.string().min(1).max(240), scope: boardClaimScopeSchema,
  ownerBotId: boardId.nullable(), ownerThreadId: boardId, ownerLabel: z.string().min(1).max(160),
  summary: z.string().min(1).max(500), expiresAt: timestamp, createdAt: timestamp, releasedAt: timestamp.nullable(),
  active: z.boolean(), expired: z.boolean(),
}).strict();
export type BoardClaim = z.infer<typeof boardClaimSchema>;
export const boardDecisionSchema = z.object({
  id: boardId, channelId: boardId, messageId: boardId, botId: boardId.nullable(), threadId: boardId.nullable(),
  title: z.string().min(1).max(200), summary: z.string().max(2000), options: boardDecisionOptionsSchema, attachments: boardAttachmentsSchema,
  status: boardDecisionStatusSchema, resolutionNote: z.string().max(2000).nullable(), resolvedAt: timestamp.nullable(), createdAt: timestamp,
}).strict();
export type BoardDecision = z.infer<typeof boardDecisionSchema>;
export const boardTaskSchema = z.object({
  id: boardId, title: z.string().min(1).max(200), notes: z.string().max(4000), status: boardTaskStatusSchema, priority: boardTaskPrioritySchema,
  tags: boardTagsSchema, projectId: boardId.nullable(), botId: boardId.nullable(), linkedThreadId: boardId.nullable(), sourceDecisionId: boardId.nullable(),
  createdAt: timestamp, updatedAt: timestamp,
}).strict();
export type BoardTask = z.infer<typeof boardTaskSchema>;

const channelSelectionShape = {
  channelId: boardId.optional(),
  channel: boardChannelSlugSchema.optional(),
  projectId: boardId.nullish(),
};
function validateChannelSelection(value: { channelId?: string; channel?: string }, ctx: z.RefinementCtx) {
  if (value.channelId && value.channel) ctx.addIssue({ code: "custom", path: ["channel"], message: "Choose channelId or channel, not both" });
}
const postFields = {
  ...channelSelectionShape,
  kind: boardMessageKindSchema.optional(),
  body: z.string().trim().min(1).max(4000),
  refs: boardRefsSchema.optional(),
  mentions: boardMentionsSchema.optional(),
};
export const boardPostInputSchema = z.object({ ...postFields, authorThreadId: boardId.optional() }).strict().superRefine(validateChannelSelection);
export const boardPostToolSchema = z.object(postFields).strict().superRefine(validateChannelSelection);
export type BoardPostInput = z.infer<typeof boardPostInputSchema>;
export type BoardPostToolInput = z.infer<typeof boardPostToolSchema>;

export const boardReadInputSchema = z.object({
  ...channelSelectionShape,
  kinds: z.array(boardMessageKindSchema).min(1).max(BOARD_MESSAGE_KINDS.length).refine((value) => new Set(value).size === value.length, "Choose each kind once").optional(),
  sinceCreatedAt: timestamp.optional(), beforeCreatedAt: timestamp.optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict().superRefine(validateChannelSelection);
export type BoardReadInput = z.infer<typeof boardReadInputSchema>;

const claimFields = {
  ...channelSelectionShape,
  resourceKey: z.string().trim().min(1).max(240),
  scope: boardClaimScopeSchema,
  summary: z.string().trim().min(1).max(500),
  ttlMs: z.number().int().min(1000).max(BOARD_MAX_CLAIM_TTL_MS).optional(),
};
export const boardClaimInputSchema = z.object({ ...claimFields, ownerThreadId: boardId }).strict().superRefine(validateChannelSelection);
export const boardClaimToolSchema = z.object(claimFields).strict().superRefine(validateChannelSelection);
export type BoardClaimInput = z.infer<typeof boardClaimInputSchema>;
export type BoardClaimToolInput = z.infer<typeof boardClaimToolSchema>;

const releaseTargetShape = { claimId: boardId.optional(), resourceKey: z.string().trim().min(1).max(240).optional() };
function validateReleaseTarget(value: { claimId?: string; resourceKey?: string }, ctx: z.RefinementCtx) {
  if (Boolean(value.claimId) === Boolean(value.resourceKey)) ctx.addIssue({ code: "custom", message: "Choose exactly one of claimId or resourceKey" });
}
export const boardReleaseInputSchema = z.object({
  ...releaseTargetShape,
  ownerThreadId: boardId.optional(),
  force: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  validateReleaseTarget(value, ctx);
  if (value.force !== true && !value.ownerThreadId) ctx.addIssue({ code: "custom", path: ["ownerThreadId"], message: "Manual release requires force or an owning thread" });
});
export const boardReleaseToolSchema = z.object(releaseTargetShape).strict().superRefine(validateReleaseTarget);
export type BoardReleaseInput = z.infer<typeof boardReleaseInputSchema>;
export type BoardReleaseToolInput = z.infer<typeof boardReleaseToolSchema>;

const decisionFields = {
  ...channelSelectionShape,
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(2000).optional(),
  options: boardDecisionOptionsSchema.optional(),
  attachments: boardAttachmentsSchema.optional(),
};
export const boardDecisionInputSchema = z.object({ ...decisionFields, authorThreadId: boardId.optional() }).strict().superRefine(validateChannelSelection);
export const boardDecisionToolSchema = z.object(decisionFields).strict().superRefine(validateChannelSelection);
export type BoardDecisionInput = z.infer<typeof boardDecisionInputSchema>;
export type BoardDecisionToolInput = z.infer<typeof boardDecisionToolSchema>;

export const boardConversionTaskSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().max(4000).optional(),
  priority: boardTaskPrioritySchema.optional(),
  tags: boardTagsSchema.optional(),
  projectId: boardId.nullish(), botId: boardId.nullish(), linkedThreadId: boardId.nullish(),
}).strict();
export const boardResolveDecisionInputSchema = z.object({
  decisionId: boardId,
  status: boardResolutionStatusSchema,
  resolutionNote: z.string().trim().max(2000).optional(),
  task: boardConversionTaskSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.status !== "converted" && value.task) ctx.addIssue({ code: "custom", path: ["task"], message: "Task fields are only valid when converting a decision" });
});
export type BoardResolveDecisionInput = z.infer<typeof boardResolveDecisionInputSchema>;

export const boardTaskCreateInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(4000).optional(),
  status: boardTaskStatusSchema.optional(),
  priority: boardTaskPrioritySchema.optional(),
  tags: boardTagsSchema.optional(),
  projectId: boardId.nullish(), botId: boardId.nullish(), linkedThreadId: boardId.nullish(), sourceDecisionId: boardId.nullish(),
}).strict();
export type BoardTaskCreateInput = z.infer<typeof boardTaskCreateInputSchema>;
export const boardTaskListInputSchema = z.object({
  statuses: z.array(boardTaskStatusSchema).min(1).max(BOARD_TASK_STATUSES.length).refine((value) => new Set(value).size === value.length, "Choose each status once").optional(),
  priorities: z.array(boardTaskPrioritySchema).min(1).max(BOARD_TASK_PRIORITIES.length).refine((value) => new Set(value).size === value.length, "Choose each priority once").optional(),
  projectId: boardId.nullish(), botId: boardId.nullish(), linkedThreadId: boardId.nullish(), sourceDecisionId: boardId.nullish(),
  tags: boardTagsSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).max(10000).optional(),
}).strict();
export type BoardTaskListInput = z.infer<typeof boardTaskListInputSchema>;
export const boardTaskUpdateInputSchema = z.object({
  taskId: boardId,
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().max(4000).optional(),
  status: boardTaskStatusSchema.optional(),
  priority: boardTaskPrioritySchema.optional(),
  tags: boardTagsSchema.optional(),
  projectId: boardId.nullish(), botId: boardId.nullish(), linkedThreadId: boardId.nullish(),
}).strict().superRefine((value, ctx) => {
  if (!Object.entries(value).some(([key, field]) => key !== "taskId" && field !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Provide at least one task field to update" });
  }
});
export type BoardTaskUpdateInput = z.infer<typeof boardTaskUpdateInputSchema>;

export const boardChannelListInputSchema = z.object({
  projectId: boardId.nullish(), includeArchived: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional(),
}).strict();
export type BoardChannelListInput = z.infer<typeof boardChannelListInputSchema>;
export const boardChannelCreateInputSchema = z.object({
  slug: boardChannelSlugSchema, name: z.string().trim().min(1).max(120), projectId: boardId.nullish(), description: z.string().trim().max(1000).optional(),
}).strict();
export type BoardChannelCreateInput = z.infer<typeof boardChannelCreateInputSchema>;
export const boardChannelArchiveInputSchema = z.object({ channelId: boardId }).strict();

export const boardClaimResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("claimed"), claim: boardClaimSchema }).strict(),
  z.object({ status: z.literal("conflict"), claim: boardClaimSchema }).strict(),
]);
export type BoardClaimResult = z.infer<typeof boardClaimResultSchema>;
export const boardChannelListOutputSchema = z.object({ channels: z.array(boardChannelSchema) }).strict();
export const boardChannelOutputSchema = z.object({ channel: boardChannelSchema }).strict();
export const boardChannelArchiveOutputSchema = z.object({ channel: boardChannelSchema, changed: z.boolean() }).strict();
export const boardPostOutputSchema = z.object({ message: boardMessageSchema }).strict();
export const boardReadOutputSchema = z.object({
  channel: boardChannelSchema, messages: z.array(boardMessageSchema), claims: z.array(boardClaimSchema), decisions: z.array(boardDecisionSchema), hasMore: z.boolean(),
}).strict();
export const boardReleaseOutputSchema = z.object({ claim: boardClaimSchema, changed: z.boolean() }).strict();
export const boardDecisionOutputSchema = z.object({ decision: boardDecisionSchema, message: boardMessageSchema }).strict();
export const boardResolveDecisionOutputSchema = z.object({ decision: boardDecisionSchema, task: boardTaskSchema.nullable() }).strict();
export const boardTaskOutputSchema = z.object({ task: boardTaskSchema }).strict();
export const boardTaskListOutputSchema = z.object({ tasks: z.array(boardTaskSchema), total: z.number().int().nonnegative(), hasMore: z.boolean() }).strict();
