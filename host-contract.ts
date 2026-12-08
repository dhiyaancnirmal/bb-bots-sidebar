import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isSafeSkillName(value: string): boolean {
  const trimmed = value.trim();
  return value.length > 0
    && value.length <= 240
    && trimmed.length > 0
    && !CONTROL_CHARS.test(value)
    && !value.includes("/")
    && !value.includes("\\")
    && !trimmed.startsWith(".")
    && trimmed !== "."
    && trimmed !== "..";
}

export const PRESET_NAME_MAX_LENGTH = 160;
export const WORKER_SKILL_HOME_MAX_SKILLS = 50;
export const WORKER_SKILL_HOME_MAX_KEEP_HASHES = 512;

const botIdSchema = z.string().min(1).max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Bot IDs may contain only letters, numbers, underscores, and hyphens")
  .refine((value) => value !== "workers", "Bot ID 'workers' is reserved");
const presetNameSchema = z.string().min(1).max(PRESET_NAME_MAX_LENGTH).regex(/^[a-z0-9][a-z0-9_-]*$/, "Preset names may contain only lowercase letters, numbers, underscores, and hyphens");
const workerHashSchema = z.string().regex(/^[0-9a-f]{32}$/, "Worker skill-home hashes must be 32 lowercase hex characters");
const skillNameSchema = z.string().min(1).max(240).refine(isSafeSkillName, "Skill names must be single path segments");

export const prepareSkillHomeInputSchema = z.object({
  botId: botIdSchema,
  skillNames: z.array(skillNameSchema).max(WORKER_SKILL_HOME_MAX_SKILLS),
}).strict();

export const prepareSkillHomeOutputSchema = z.object({
  root: z.string(),
  home: z.string(),
  linkedSkills: z.array(z.string()),
  codexHome: z.string().min(1),
  claude: z.object({ configDir: z.string().min(1), secureStorageDir: z.string() }).strict().nullable(),
}).strict();

export const prepareWorkerSkillHomeInputSchema = z.object({
  skillNames: z.array(skillNameSchema).max(WORKER_SKILL_HOME_MAX_SKILLS),
  presetName: presetNameSchema.optional(),
  requireMatch: z.boolean().optional(),
  keepHashes: z.array(workerHashSchema).max(WORKER_SKILL_HOME_MAX_KEEP_HASHES).optional(),
}).strict().refine(
  (input) => input.skillNames.length > 0 || input.presetName !== undefined || input.requireMatch === false,
  "Provide at least one skill name or a preset name",
);

export const prepareWorkerSkillHomeOutputSchema = prepareSkillHomeOutputSchema.extend({
  contentHash: workerHashSchema,
  matchedRequested: z.array(z.string()),
  userOnlySkills: z.array(z.string()),
  cacheHit: z.boolean(),
  evictedHashes: z.array(workerHashSchema),
}).strict().nullable();

export const adoptSessionsInputSchema = z.object({
  providerId: z.enum(["claude-code", "codex"]),
  homePath: z.string().min(1).max(4096).refine((value) => value.trim().length > 0 && !value.includes("\0"), "Home path must be non-empty and must not contain NUL"),
}).strict();

export const adoptSessionsOutputSchema = z.object({
  copied: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
}).strict();

export const prepareSpawnGuardInputSchema = z.object({}).strict();

export const prepareSpawnGuardOutputSchema = z.object({
  wrapper: z.string().min(1),
  realCli: z.string().min(1).nullable(),
}).strict().nullable();

export type PrepareSkillHomeInput = z.infer<typeof prepareSkillHomeInputSchema>;
export type PrepareSkillHomeOutput = z.infer<typeof prepareSkillHomeOutputSchema>;
export type PrepareWorkerSkillHomeInput = z.infer<typeof prepareWorkerSkillHomeInputSchema>;
export type PrepareWorkerSkillHomeOutput = z.infer<typeof prepareWorkerSkillHomeOutputSchema>;
export type AdoptSessionsInput = z.infer<typeof adoptSessionsInputSchema>;
export type AdoptSessionsOutput = z.infer<typeof adoptSessionsOutputSchema>;
export type PrepareSpawnGuardInput = z.infer<typeof prepareSpawnGuardInputSchema>;
export type PrepareSpawnGuardOutput = z.infer<typeof prepareSpawnGuardOutputSchema>;

export const hostContract = defineRpcContract({
  prepareSkillHome: {
    input: prepareSkillHomeInputSchema,
    output: prepareSkillHomeOutputSchema,
  },
  prepareWorkerSkillHome: {
    input: prepareWorkerSkillHomeInputSchema,
    output: prepareWorkerSkillHomeOutputSchema,
  },
  adoptSessions: {
    input: adoptSessionsInputSchema,
    output: adoptSessionsOutputSchema,
  },
  prepareSpawnGuard: {
    input: prepareSpawnGuardInputSchema,
    output: prepareSpawnGuardOutputSchema,
  },
});
