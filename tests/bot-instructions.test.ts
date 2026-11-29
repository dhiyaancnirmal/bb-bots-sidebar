import { expect, it } from "vitest";
import { botInstructions } from "../lib/bot-instructions";
import { bot } from "./fixtures";

it("never exceeds the instruction cap with maximum identity, skills, project, soul, and memory content", () => {
  const input = {
    ...bot,
    id: "i".repeat(128),
    name: "n".repeat(120),
    role: "r".repeat(80),
    soul: "s".repeat(4096),
    memory: "m".repeat(16384),
    skillIds: ["user:review"],
  };
  const context = {
    id: '"'.repeat(80),
    name: '"'.repeat(100),
    role: "unjoined" as const,
    ownerBotId: '"'.repeat(80),
    ownerName: '"'.repeat(120),
  };

  const result = botInstructions(input, context);
  expect(result.length).toBeLessThanOrEqual(4096);
  expect(botInstructions(input, context)).toBe(result);
  expect(result).toContain("## Skills");
  expect(result).toContain("## Identity (SOUL.md)");
  expect(result).toContain("m".repeat(1500));
  expect(result).toContain("[Truncated: use bot_read_state for complete state.]");
});
