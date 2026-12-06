import type { BotStateMutation } from "../contract";
import { parseMemoryEntries } from "./memory/entries";

type SettingsChange = Extract<BotStateMutation, { target: "settings" }>;

/** MEMORY.md's facts as bot_read_state lists them: each dated entry's text (struck-through ones left out), and each
 * hand-written `- ` bullet as written. */
export function memoryFacts(content: string): string[] {
  const entries = new Map(parseMemoryEntries(content).map((entry) => [entry.line, entry]));
  return content.split(/\r?\n/).flatMap((line, index) => {
    const entry = entries.get(index);
    if (entry) return entry.struck ? [] : [entry.body];
    return line.startsWith("- ") && line.length > 2 ? [line.slice(2)] : [];
  });
}

export function mutateSettings(content: string, change: SettingsChange): string {
  const current: unknown = JSON.parse(content);
  if (typeof current !== "object" || current === null || Array.isArray(current)) throw new Error("settings.json must contain a JSON object");
  const entries: [string, unknown][] = Object.entries(current);
  const next = change.action === "set"
    ? Object.fromEntries([...entries, ...Object.entries(change.values)])
    : Object.fromEntries(entries.filter(([key]) => !change.keys.includes(key)));
  if (JSON.stringify(next) === JSON.stringify(current)) return content;
  return `${JSON.stringify(next, null, 2)}\n`;
}
