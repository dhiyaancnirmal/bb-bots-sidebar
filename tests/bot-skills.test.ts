import { expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { botSkillCatalog } from "../lib/bot-skills";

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

it("keeps real user skills and hides dot-prefixed replacement or temp directories", async () => {
  const entries = [
    skill("user:review", "review", "review"),
    skill("user:.replaced-review-1764380000000", ".replaced-review-1764380000000", ".replaced-review-1764380000000"),
    { ...skill("user:replaced-review", "replaced review", "review"), filePath: "/home/user/.agents/skills/.replaced-review-1764380000000" },
    skill("user:.tmp-quality", ".tmp-quality", ".tmp-quality"),
    { ...skill("user:shared", "shared", "shared"), providers: ["claude-code", "codex"] },
  ];
  const skills = { list: async () => ({ skills: entries }) } as unknown as BbPluginApi["sdk"]["skills"];

  await expect(botSkillCatalog(skills, "personal")).resolves.toEqual([
    { id: "user:review", name: "review", description: "review description", provider: null },
    { id: "user:shared", name: "shared", description: "shared description", provider: "claude-code, codex" },
  ]);
});
