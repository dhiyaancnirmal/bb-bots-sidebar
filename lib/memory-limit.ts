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
/** Lines as BB counts them: a final newline does not start another. */
export const memoryLineCount = (text: string): number => text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
function within(content: string, maxLines: number, maxChars: number, error: string) {
  if (content.length > maxChars || memoryLineCount(content) > maxLines) throw new Error(error);
  return content;
}
export const validateMemory = (content: string) => within(content, MEMORY_MAX_LINES, MEMORY_MAX_CHARS, MEMORY_LIMIT_ERROR);
/**
 * A conversation's own note, memory/threads/<thread id>.md: loaded only into that conversation, after MEMORY.md. Small
 * on purpose: it shares BB's 32,768-character instruction cap with the largest SOUL.md and MEMORY.md
 * (tests/bot-instructions.test.ts). Longer notes about one matter belong in a topic.
 */
export const THREAD_NOTE_MAX_LINES = 40;
export const THREAD_NOTE_MAX_CHARS = 1_400;
export const THREAD_NOTE_LIMIT_ERROR = `This conversation's note would be over what loads (${THREAD_NOTE_MAX_LINES} lines, ${THREAD_NOTE_MAX_CHARS.toLocaleString("en-US")} characters). Keep it to the few facts this conversation needs; put longer notes in a topic.`;
export const validateThreadNote = (content: string) => within(content, THREAD_NOTE_MAX_LINES, THREAD_NOTE_MAX_CHARS, THREAD_NOTE_LIMIT_ERROR);
/**
 * SOUL.md (a bot's instructions) cap. The prompt budget in bot-instructions.ts holds the largest SOUL.md beside the
 * largest MEMORY.md.
 */
export const SOUL_MAX_CHARS = 8192;
