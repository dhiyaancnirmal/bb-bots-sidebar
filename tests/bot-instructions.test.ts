import { expect, it } from "vitest";
import { botInstructions, BOT_GUIDANCE, DYNAMIC_MAX_CHARS } from "../lib/bot-instructions";
import { MEMORY_MAX_CHARS, MEMORY_MAX_LINES, SOUL_MAX_CHARS } from "../lib/memory-limit";
import { loadedMemory } from "../lib/memory/notes";
import { renderTopicIndex } from "../lib/memory/topics";
import type { PromptMemory } from "../lib/memory/bot-memory";
import { bot } from "./fixtures";

const empty: PromptMemory = { memory: null, topicIndex: "", logDays: [], today: "2026-12-04" };
const largestContext = { id: '"'.repeat(80), name: '"'.repeat(100), role: "unjoined" as const, ownerBotId: '"'.repeat(80), ownerName: '"'.repeat(120) };
const largestBot = { ...bot, id: "i".repeat(128), name: "n".repeat(120), role: "r".repeat(80), soul: "s".repeat(SOUL_MAX_CHARS), skillIds: ["user:review"] };
/** MEMORY.md at both limits at once: MEMORY_MAX_LINES lines making exactly MEMORY_MAX_CHARS characters. */
const fullMemory = Array.from({ length: MEMORY_MAX_LINES }, (_, index) => `${String(index).padStart(3, "0")} ${"m".repeat(MEMORY_MAX_CHARS / MEMORY_MAX_LINES - 5)}`).join("\n") + "\n";
/** Far more topics than the index lists, each with the longest title, description and aliases. */
const largestIndex = renderTopicIndex(Array.from({ length: 200 }, (_, index) => ({ name: `${"t".repeat(190)}${index}.md`, header: { title: "T".repeat(160), description: "D".repeat(160), aliases: Array.from({ length: 12 }, () => "a".repeat(40)) } })));

it("fits the largest identity, project block, SOUL.md, MEMORY.md, topic index and log list whole inside BB's cap", () => {
  expect(fullMemory.length).toBe(MEMORY_MAX_CHARS);
  const memory: PromptMemory = { memory: loadedMemory(fullMemory), topicIndex: largestIndex, logDays: Array.from({ length: 30 }, (_, day) => `2026-11-${String(30 - day).padStart(2, "0")}`), today: "2026-12-04" };
  expect(memory.memory?.truncated).toBe(false);
  const result = botInstructions(largestBot, largestContext, memory);
  expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
  // Only the project block has its own cap (450 characters); nothing after it is cut.
  expect(result.slice(result.indexOf("## Identity (SOUL.md)"))).not.toContain("[Truncated");
  expect(result).toContain(largestBot.soul);
  expect(result).toContain(fullMemory);
  expect(result).toContain(largestIndex);
  expect(result).toContain("2026-11-30, 2026-11-29");
  expect(result).not.toContain("2026-11-23");
  expect(result.indexOf("## Identity (SOUL.md)")).toBeLessThan(result.indexOf("## Memory (MEMORY.md)"));
});

it("says when MEMORY.md is over what loads, and loads only its first lines", () => {
  const long = Array.from({ length: MEMORY_MAX_LINES + 5 }, (_, index) => `- line ${index}`).join("\n");
  const result = botInstructions(bot, undefined, { ...empty, memory: loadedMemory(long) });
  expect(result).toContain(`- line ${MEMORY_MAX_LINES - 1}`);
  expect(result).not.toContain(`- line ${MEMORY_MAX_LINES}\n`);
  expect(result).toContain(`[MEMORY.md is ${MEMORY_MAX_LINES + 5} lines`);
});

it("tells a bot with no memory, topics or logs how to start, and that the block is a session-start snapshot", () => {
  const result = botInstructions(bot, undefined, empty);
  expect(result).toContain("MEMORY.md is empty.");
  expect(result).toContain("## Memory topics\nNone yet.");
  expect(result).toContain("No log days yet.");
  expect(result).toContain("snapshot taken when this session started; memory_read gives the current text");
});

it("keeps the static tool guidance under BB's 4096-character snippet limit", () => {
  expect(BOT_GUIDANCE.length).toBeLessThanOrEqual(4096);
});
