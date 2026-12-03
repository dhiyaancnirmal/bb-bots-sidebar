import { expect, it } from "vitest";
import { botInstructions, DYNAMIC_MAX_CHARS, memoryPromptBudget } from "../lib/bot-instructions";
import { MEMORY_MAX_CHARS, SOUL_MAX_CHARS } from "../lib/memory-limit";
import { bot } from "./fixtures";

it("never exceeds the instruction cap with maximum identity, skills, project, soul, and memory content", () => {
  const input = {
    ...bot,
    id: "i".repeat(128),
    name: "n".repeat(120),
    role: "r".repeat(80),
    soul: "s".repeat(SOUL_MAX_CHARS),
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
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
  expect(botInstructions(input, context)).toBe(result);
  expect(result).toContain("## Skills");
  expect(result).toContain("## Identity (SOUL.md)");
  expect(result).toContain("m".repeat(400));
  expect(result).toContain("[Truncated: use bot_read_state for complete state.]");
});


it("preserves a 2000-character SOUL completely when memory is empty", () => {
  const soul = "s".repeat(2000);
  const result = botInstructions({ ...bot, soul, memory: "" });
  expect(result).toContain(soul);
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
});

it("preserves a 6300-character SOUL completely and truncates oversized memory cleanly", () => {
  const soul = "s".repeat(6300);
  const result = botInstructions({ ...bot, soul, memory: "m".repeat(2900) });
  expect(result).toContain(soul);
  expect(result).not.toContain("m".repeat(2900));
  expect(result).toContain("[Truncated: use bot_read_state for complete state.]");
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
});

it("preserves a small SOUL and a compliant 3000-character memory completely", () => {
  const soul = "s".repeat(400);
  const memory = "m".repeat(3000);
  const result = botInstructions({ ...bot, soul, memory });
  expect(result).toContain(soul);
  expect(result).toContain(memory);
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
});

it("prioritizes a huge SOUL while leaving memory its reserved floor", () => {
  const soul = "s".repeat(8000);
  const memory = "m".repeat(3000);
  const result = botInstructions({ ...bot, soul, memory });
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
  expect(result).toContain("s".repeat(1000));
  expect(result.indexOf("s".repeat(100))).toBeLessThan(result.indexOf("## Memory (MEMORY.md)"));
  const memorySection = result.split("## Memory (MEMORY.md)")[1] ?? "";
  expect(memorySection.length).toBeGreaterThanOrEqual(600);
  expect(memorySection).toContain("[Truncated: use bot_read_state for complete state.]");
});

it("memoryPromptBudget is exact: memory at the budget survives whole beside SOUL and the largest project block", () => {
  const input = { ...bot, id: "i".repeat(128), name: "n".repeat(120), role: "r".repeat(80), soul: "s".repeat(6300), skillIds: ["user:review"] };
  const context = { id: '"'.repeat(80), name: '"'.repeat(100), role: "unjoined" as const, ownerBotId: '"'.repeat(80), ownerName: '"'.repeat(120) };
  const budget = memoryPromptBudget(input);
  // The SOUL must be large enough that the prompt budget, not the 3000-character memory cap, binds.
  expect(budget).toBeLessThan(MEMORY_MAX_CHARS);
  expect(budget).toBeGreaterThan(0);
  const memory = "m".repeat(budget);
  const result = botInstructions({ ...input, memory }, context);
  expect(result).toContain(input.soul);
  expect(result.endsWith(memory)).toBe(true);
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
});
