import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

export const botSkillInput = z.object({
  skillId: z.string().min(1).max(512).refine((value) => value.trim().length > 0 && !CONTROL_CHARS.test(value), "Invalid skill ID.").nullish().describe("A skill ID from this bot's list. Omit to list the bot's skills."),
  path: z.string().min(1).max(512).refine((value) => value.trim().length > 0 && !CONTROL_CHARS.test(value), "Invalid relative skill path.").nullish().describe("Relative file in the skill. Defaults to SKILL.md."),
}).strict();

export const USER_SKILL_SCOPES = new Set(["bb-user", "shared-user", "provider-user"]);

export function isHiddenSkillEntry(entry: { id: string; name: string; filePath: string }) {
  const parts = entry.filePath.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1);
  const directory = leaf?.toLowerCase() === "skill.md" ? parts.at(-2) : leaf;
  const skillsRootIndex = parts.lastIndexOf("skills");
  const underSkillsRoot = skillsRootIndex >= 0 ? parts.slice(skillsRootIndex + 1, leaf?.toLowerCase() === "skill.md" ? -1 : undefined) : [];
  const idLeaf = entry.id.split(/[:/\\]/).filter(Boolean).at(-1) ?? entry.id;
  return [directory, idLeaf, entry.name.trim(), ...underSkillsRoot].some((value) => value?.startsWith("."));
}

export async function botSkillCatalog(skills: BbPluginApi["sdk"]["skills"], projectId: string) {
  const { skills: entries } = await skills.list({ projectId, environmentId: null });
  return entries.filter((entry) => USER_SKILL_SCOPES.has(entry.scope) && !isHiddenSkillEntry(entry))
    .map(({ id, name, description, providers }) => ({ id, name, description, provider: providers.length ? providers.join(", ") : null }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export class BotSkillError extends Error {
  override name = "BotSkillError";
}

export async function readBotSkill(
  skills: BbPluginApi["sdk"]["skills"],
  projectId: string,
  selected: readonly string[],
  input: z.infer<typeof botSkillInput>,
) {
  if (input.skillId && !selected.length) {
    throw new BotSkillError("This skill is outside the bot's selection. Call bot_read_skill with no arguments to list selected skills (workers can read host skills directly from ~/.agents/skills/<name>/SKILL.md).");
  }
  const catalog = await botSkillCatalog(skills, projectId);
  const selectedSet = new Set(selected);
  if (!input.skillId) return { skills: catalog.filter((entry) => selectedSet.has(entry.id)) };
  let skill = selectedSet.has(input.skillId) ? catalog.find((entry) => entry.id === input.skillId) : undefined;
  if (!skill && !selectedSet.has(input.skillId)) {
    // Live BB skill IDs are opaque hashes (`skill_<sha256>`), so accept a selected skill's exact name when unique.
    const byName = catalog.filter((entry) => selectedSet.has(entry.id) && entry.name === input.skillId);
    if (byName.length === 1) skill = byName[0];
    else {
      throw new BotSkillError("This skill is outside the bot's selection. Call bot_read_skill with no arguments to list selected skills (workers can read host skills directly from ~/.agents/skills/<name>/SKILL.md).");
    }
  }
  if (!skill) throw new BotSkillError("The selected skill is no longer installed.");
  const path = input.path ?? "SKILL.md";
  if (
    !path.trim()
    || CONTROL_CHARS.test(path)
    || path.includes("\\")
    || WINDOWS_DRIVE_PREFIX.test(path)
    || path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new BotSkillError("Use a relative skill file path.");
  }
  const args = { projectId, environmentId: null, skillId: skill.id };
  const [{ content }, { files }] = await Promise.all([
    skills.getContent({ ...args, path }),
    path === "SKILL.md" ? skills.listFiles(args) : Promise.resolve<{ files: string[] }>({ files: [] }),
  ]);
  const maxCharacters = 32_000;
  return { skill: skill.name, path, content: content.slice(0, maxCharacters), truncated: content.length > maxCharacters, files: files.slice(0, 100) };
}
