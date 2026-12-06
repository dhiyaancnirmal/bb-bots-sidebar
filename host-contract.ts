import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** A single path segment: not blank, no separators or NUL, not "." or "..". */
export const isPathSegment = (value: string) => value.trim().length > 0
  && !value.includes("/")
  && !value.includes("\\")
  && !value.includes("\0")
  && value !== "."
  && value !== "..";

const botIdSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Bot IDs may contain only letters, numbers, underscores, and hyphens");
const skillNameSchema = z.string().min(1).max(240).refine(isPathSegment, "Skill names must be single path segments");

export const prepareSkillHomeInputSchema = z.object({
  botId: botIdSchema,
  skillNames: z.array(skillNameSchema).max(50),
}).strict();

export const prepareSkillHomeOutputSchema = z.object({
  root: z.string(),
  home: z.string(),
  linkedSkills: z.array(z.string()),
}).strict();

export const adoptSessionsInputSchema = z.object({
  providerId: z.enum(["claude-code", "codex"]),
  homePath: z.string().min(1).max(4096),
}).strict();

export const adoptSessionsOutputSchema = z.object({
  copied: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
}).strict();

export type PrepareSkillHomeInput = z.infer<typeof prepareSkillHomeInputSchema>;
export type PrepareSkillHomeOutput = z.infer<typeof prepareSkillHomeOutputSchema>;
export type AdoptSessionsInput = z.infer<typeof adoptSessionsInputSchema>;
export type AdoptSessionsOutput = z.infer<typeof adoptSessionsOutputSchema>;

export const hostContract = defineRpcContract({
  prepareSkillHome: {
    input: prepareSkillHomeInputSchema,
    output: prepareSkillHomeOutputSchema,
  },
  adoptSessions: {
    input: adoptSessionsInputSchema,
    output: adoptSessionsOutputSchema,
  },
});
