import { expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { botSkillCatalog, BotSkillError, botSkillInput, readBotSkill } from "../lib/bot-skills";

function skill(id: string, name: string, skillDirectory: string) {
  return {
    id,
    name,
    description: `${name} description`,
    filePath: `/home/user/.agents/skills/${skillDirectory}/SKILL.md`,
    manageable: false,
    pluginId: null,
    providers: [] as string[],
    registrySkillId: null,
    scope: "bb-user" as const,
  };
}

it("keeps real user skills and hides dot-prefixed replacement, temp, or nested system directories", async () => {
  const entries = [
    skill("user:review", "review", "review"),
    skill("user:.replaced-review-1764380000000", ".replaced-review-1764380000000", ".replaced-review-1764380000000"),
    { ...skill("user:replaced-review", "replaced review", "review"), filePath: "/home/user/.agents/skills/.replaced-review-1764380000000" },
    skill("user:.tmp-quality", ".tmp-quality", ".tmp-quality"),
    { ...skill("user:sys-child", "sys-child", "sys-child"), filePath: "/home/user/.codex/skills/.system/sys-child/SKILL.md" },
    { ...skill("project:scoped", "scoped", "scoped"), scope: "project" as const },
    { ...skill("user:shared", "shared", "shared"), providers: ["claude-code", "codex"] },
  ];
  const skills = { list: async () => ({ skills: entries }) } as unknown as BbPluginApi["sdk"]["skills"];

  await expect(botSkillCatalog(skills, "personal")).resolves.toEqual([
    { id: "user:review", name: "review", description: "review description", provider: null },
    { id: "user:shared", name: "shared", description: "shared description", provider: "claude-code, codex" },
  ]);
});

it("rejects traversal, control characters, blank values, Windows drive prefixes, unselected skills, and ambiguous names", async () => {
  for (const bad of [{ skillId: "   " }, { skillId: "a\0b" }, { skillId: "a\nb" }, { path: "   " }, { path: "a\0b" }, { path: "a\rb" }]) {
    expect(botSkillInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  }
  const entries = [
    skill("skill_1", "review", "review"),
    skill("skill_2", "dup", "dup-a"),
    skill("skill_3", "dup", "dup-b"),
    skill("skill_other", "secret", "secret"),
  ];
  const skills = {
    list: async () => ({ skills: entries }),
    getContent: async ({ path }: { path: string }) => ({ content: `body:${path}` }),
    listFiles: async () => ({ files: ["SKILL.md", "references/guide.md"] }),
  } as unknown as BbPluginApi["sdk"]["skills"];

  for (const badPath of ["../secret", "a/../../b", "/etc/passwd", "a\\b", "./SKILL.md", "a//b", "   ", "a\0b", "a\nb", "C:SKILL.md", "c:ref.md"]) {
    await expect(readBotSkill(skills, "personal", ["skill_1"], { skillId: "skill_1", path: badPath })).rejects.toThrow(BotSkillError);
  }
  await expect(readBotSkill(skills, "personal", ["skill_1"], { skillId: "skill_other" })).rejects.toThrow(BotSkillError);
  await expect(readBotSkill(skills, "personal", ["skill_2", "skill_3"], { skillId: "dup" })).rejects.toThrow(BotSkillError);

  const ok = await readBotSkill(skills, "personal", ["skill_1"], { skillId: "review", path: "references/guide.md" });
  expect(ok).toEqual({ skill: "review", path: "references/guide.md", content: "body:references/guide.md", truncated: false, files: [] });
});
