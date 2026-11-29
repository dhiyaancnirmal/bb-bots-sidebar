import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const safeName = (value: string) => value.trim().length > 0
  && !value.includes("/")
  && !value.includes("\\")
  && !value.includes("\0")
  && value !== "."
  && value !== "..";

const botIdSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Bot IDs may contain only letters, numbers, underscores, and hyphens");
const skillNameSchema = z.string().min(1).max(240).refine(safeName, "Skill names must be single path segments");

export const prepareSkillHomeInputSchema = z.object({
  botId: botIdSchema,
  skillNames: z.array(skillNameSchema).max(50),
}).strict();

export const prepareSkillHomeOutputSchema = z.object({
  root: z.string(),
  claude: z.string(),
  codex: z.string(),
  home: z.string(),
  linkedSkills: z.array(z.string()),
  codexHiddenCount: z.number().int().nonnegative(),
}).strict();

export type PrepareSkillHomeInput = z.infer<typeof prepareSkillHomeInputSchema>;
export type PrepareSkillHomeOutput = z.infer<typeof prepareSkillHomeOutputSchema>;

export const hostContract = defineRpcContract({
  prepareSkillHome: {
    input: prepareSkillHomeInputSchema,
    output: prepareSkillHomeOutputSchema,
  },
});
