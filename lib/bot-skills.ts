import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const botSkillInput = z.object({
  skillId: z.string().min(1).max(512).nullish().describe("A skill ID from this bot's list. Omit to list the bot's skills."),
  path: z.string().min(1).max(512).nullish().describe("Relative file in the skill. Defaults to SKILL.md."),
}).strict();

const userScopes = new Set(["bb-user", "shared-user", "provider-user"]);

function hiddenSkillEntry(entry: { id: string; name: string; filePath: string }) {
  const parts = entry.filePath.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1);
  const directory = leaf?.toLowerCase() === "skill.md" ? parts.at(-2) : leaf;
  const idLeaf = entry.id.split(/[:/\\]/).filter(Boolean).at(-1) ?? entry.id;
  return [directory, idLeaf, entry.name.trim()].some((value) => value?.startsWith("."));
}

export async function botSkillCatalog(skills: BbPluginApi["sdk"]["skills"], projectId: string) {
  const { skills: entries } = await skills.list({ projectId, environmentId: null });
  return entries.filter((entry) => userScopes.has(entry.scope) && !hiddenSkillEntry(entry))
    .map(({ id, name, description, providers }) => ({ id, name, description, provider: providers.length ? providers.join(", ") : null }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export async function readBotSkill(
  skills: BbPluginApi["sdk"]["skills"],
  projectId: string,
  selected: readonly string[],
  input: z.infer<typeof botSkillInput>,
) {
  if (input.skillId && !selected.includes(input.skillId)) throw new Error("This skill is outside the bot's selection.");
  const catalog = await botSkillCatalog(skills, projectId);
  if (!input.skillId) return { skills: catalog.filter((entry) => selected.includes(entry.id)) };
  const skill = catalog.find((entry) => entry.id === input.skillId);
  if (!skill) throw new Error("The selected skill is no longer installed.");
  const path = input.path ?? "SKILL.md";
  if (path.includes("\\") || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Use a relative skill file path.");
  }
  const args = { projectId, environmentId: null, skillId: skill.id };
  const { content } = await skills.getContent({ ...args, path });
  const { files } = path === "SKILL.md" ? await skills.listFiles(args) : { files: [] };
  const maxCharacters = 32_000;
  return { skill: skill.name, path, content: content.slice(0, maxCharacters), truncated: content.length > maxCharacters, files: files.slice(0, 100) };
}
