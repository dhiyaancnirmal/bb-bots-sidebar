// Browser-safe: the bot editor imports these. The node-only memory code lives in lib/memory/.

/** What of MEMORY.md loads into a session: the first MEMORY_MAX_LINES lines, then MEMORY_MAX_CHARS characters. */
export const MEMORY_MAX_LINES = 200;
/**
 * Characters, not bytes: BB cuts one plugin's instructions at 32,768 characters. This leaves room for the identity,
 * project block, SOUL.md (SOUL_MAX_CHARS), the topic and log indexes and the memory note (lib/bot-instructions.ts).
 */
export const MEMORY_MAX_CHARS = 18_000;
/** One memory_update entry. */
export const MEMORY_ENTRY_MAX_CHARS = 1_000;
export const MEMORY_ENTRY_MAX_LINES = 20;
/** Any one memory file (MEMORY.md, a topic, a log day, the archive). */
export const MEMORY_FILE_MAX_BYTES = 256 * 1024;
export const MEMORY_LIMIT_ERROR = `MEMORY.md would be over what loads each session (${MEMORY_MAX_LINES} lines, ${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters). Move longer notes into topics with memory_update({"action":"append","topic":"<name>","text":"..."}) and condense MEMORY.md, or add entries with memory_update append, which moves the oldest dated entries to memory/archive.md.`;
export function validateMemory(content: string) {
  const lines = content ? content.replace(/\n$/, "").split("\n").length : 0;
  if (content.length > MEMORY_MAX_CHARS || lines > MEMORY_MAX_LINES) throw new Error(MEMORY_LIMIT_ERROR);
  return content;
}
/**
 * SOUL.md (a bot's instructions) cap. The prompt budget in bot-instructions.ts holds the largest SOUL.md beside the
 * largest MEMORY.md.
 */
export const SOUL_MAX_CHARS = 8192;
