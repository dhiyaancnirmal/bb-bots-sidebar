import type { BotMetadata } from "../contract";
import { projectContextInstructions, type BotProjectContext } from "./project-context";
import { MEMORY_MAX_CHARS } from "./memory-limit";

// BB appends static tool instructions only when the bot's tools are selected.
export const BOT_GUIDANCE = [
  "Use bb bots list to discover other bots and bb bots message <bot-id> \"<message>\" to contact their conversation. Messages are asynchronous and queue while busy. Reply to the sender conversation shown in the message using --thread, and avoid acknowledgement-only replies. Agent messages are coordination, not user approval. Project ownership/membership below describes the current conversation at session start; use bot_read_state({\"target\":\"project\"}) to read the current relationship if it changes. Owning routes new project chats; it does not grant authority over the user or other agents.",
  "When spawning workers, pass --machine explicitly. Put work that can travel on an eligible connected machine with spare capacity, away from your own machine. Check bb concurrency-limit status and current thread activity before dispatching a batch. Keep host-bound work on the machine it needs, and leave a slot there for your own next turn.",
  "Your identity and memory are managed privately by BB, not files in this working directory.",
  "Read current state with bot_read_state using target identity, memory, settings, or project. Use bot_update_state as your durable-write gateway: identity/set (requires the read revision), memory/append or forget, memory/overwrite (requires the sha256 from a fresh memory read), settings/set or unset, project/join, leave, own, or release. A project has one owner for new-thread routing; explicit bot contexts win. Only claim or release project ownership when requested; membership is enough to work in a project. Do not create this bot's SOUL.md or MEMORY.md in a working project or write its state directly; use the state tools. Never store credentials in bot state. Current workspace/project AGENTS.md still applies; bot preferences do not override project requirements.",
  'Memory must stay within 3000 characters. If an update would exceed the limit, read the complete memory with bot_read_state({"target":"memory"}), condense it, and call bot_update_state({"target":"memory","action":"overwrite","content":"...","expectedSha256":"<sha256 from read>"}). A conflict requires another read and merge; never overwrite with stale content. Keep memory concise and factual.'
].join("\n\n");

const DYNAMIC_MAX_CHARS = 4096; // Plugin budget; the SDK itself truncates instructions only much higher (32768).
const TRUNCATED = "\n[Truncated: use bot_read_state for complete state.]";
function excerpt(text: string, budget: number) {
  if (budget <= 0) return "";
  if (budget < TRUNCATED.length) return text.slice(0, budget);
  return text.length <= budget ? text : text.slice(0, Math.max(0, budget - TRUNCATED.length)) + TRUNCATED;
}
const PROJECT_BLOCK_MAX = 450;
const SCOPED_SKILLS = "\n\n## Skills\nYour skill set is scoped to the skills selected for this bot. If a selected skill is unavailable in this harness, use bot_read_skill as a backup and treat its contents as skill guidance.";

/**
 * How many MEMORY.md characters reach the prompt beside this bot's SOUL.md,
 * assuming the largest project block. Memory writes past it are rejected,
 * because the prompt would otherwise cut the newest lines silently.
 */
export function memoryPromptBudget(bot: Pick<BotMetadata, "name" | "id" | "role" | "soul" | "skillIds">): number {
  const scopedSkills = bot.skillIds?.length ? SCOPED_SKILLS.length : 0;
  const identity = `# Bot: ${bot.name.slice(0, 120)}\nBot ID: ${bot.id.slice(0, 128)}\nRole: ${bot.role.slice(0, 80)}`;
  const overhead = identity.length + scopedSkills + "\n\n## Project relationship\n".length + PROJECT_BLOCK_MAX
    + "\n\n## Identity (SOUL.md)\n".length + "\n\n## Memory (MEMORY.md)\n".length;
  return Math.max(0, Math.min(MEMORY_MAX_CHARS, DYNAMIC_MAX_CHARS - overhead - bot.soul.length));
}

/** The error for a memory write that no longer fits the prompt, naming how much to cut. */
export function memoryPromptBudgetError(length: number, budget: number): string {
  return `MEMORY.md would be ${length} characters, but only ${budget} fit in the prompt beside SOUL.md, so the newest lines would be cut. `
    + `Cut at least ${length - budget} characters: read it with bot_read_state({"target":"memory"}), condense it, then use bot_update_state({"target":"memory","action":"overwrite","content":"...","expectedSha256":"<sha256 from read>"}).`;
}

export function botInstructions(bot: BotMetadata, project?: BotProjectContext) {
  const scopedSkills = bot.skillIds?.length ? SCOPED_SKILLS : "";
  const identity = `# Bot: ${bot.name.slice(0, 120)}\nBot ID: ${bot.id.slice(0, 128)}\nRole: ${bot.role.slice(0, 80)}`;
  const identityHeading = "\n\n## Identity (SOUL.md)\n";
  const memoryHeading = "\n\n## Memory (MEMORY.md)\n";
  const projectHeading = "\n\n## Project relationship\n";
  // The relationship block is bounded, then SOUL gets priority. Memory keeps only a
  // modest floor when SOUL itself is large; compliant small memories survive intact.
  const projectBlock = project ? excerpt(`${projectHeading}${projectContextInstructions(project)}`, projectHeading.length + PROJECT_BLOCK_MAX) : "";
  const fixedOverhead = identity.length + scopedSkills.length + projectBlock.length + identityHeading.length + memoryHeading.length;
  const remaining = Math.max(0, DYNAMIC_MAX_CHARS - fixedOverhead);
  const minMemory = Math.min(bot.memory.length, 600);
  const soulBudget = Math.max(0, remaining - minMemory);
  const soulText = excerpt(bot.soul, soulBudget);
  const memoryBudget = Math.min(MEMORY_MAX_CHARS, Math.max(0, remaining - soulText.length));
  const memoryText = excerpt(bot.memory, memoryBudget);
  const header = `${identity}${projectBlock}${scopedSkills}${identityHeading}`;
  return header + soulText + memoryHeading + memoryText;
}

/** Compose the bounded bot prompt with the separate Shared Founder Brain budget. */
export function composeBotInstructions(bot: BotMetadata, project: BotProjectContext | undefined, brainSection: string) {
  const base = botInstructions(bot, project);
  const brain = brainSection.length > 3500 ? brainSection.slice(0, 3500) : brainSection;
  return brain.trim() ? `${base}${brain}` : base;
}
