// Ported from OpenMausBot, server/memory-entries.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0. Modified: the fact-identity and passage helpers are dropped.
// MEMORY.md entry grammar: `- YYYY-MM-DD · from <source> · text[ · until YYYY-MM-DD]`, struck through when superseded.

const DATED = /^(- (\d{4}-\d{2}-\d{2}) · (?:from [^·\n]* · )?)(.*)$/;
const UNTIL_MARK = / · until (\d{4}-\d{2}-\d{2})(?= · |$)/;
const TRAILING_MARKS = /(?: · (?:updated|confirmed|until|expired|superseded|moved) \d{4}-\d{2}-\d{2})+$/;
/** A safety or health fact always loads: neither organize nor the size rule moves one out of MEMORY.md. */
const ALWAYS_CORE = /\b(?:allerg\w*|anaphyla\w*|intoleran\w*|vegetarian|vegan|halal|kosher|gluten|lactose|diet\w*|diabet\w*|asthma\w*|epilep\w*|pregnan\w*|medicat\w*|medicine|medical|disabilit\w*|wheelchair|blind|deaf|health)\b/i;

export const alwaysCore = (body: string): boolean => ALWAYS_CORE.test(body);

export type MemoryEntryLine = { line: number; end: number; raw: string; prefix: string; body: string; date: string; until: string | null; struck: boolean };

export function isMemoryDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const togglesFence = (line: string) => (line.match(/```/g)?.length ?? 0) % 2 === 1;

/** Undated hand-written lines are not entries and upkeep never touches them. */
export function parseMemoryEntries(text: string): MemoryEntryLine[] {
  const out: MemoryEntryLine[] = [];
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  for (let line = 0; line < lines.length;) {
    const raw = lines[line] ?? "";
    const m = DATED.exec(raw);
    if (!m) {
      line += 1;
      continue;
    }
    let open = togglesFence(raw);
    let end = line + 1;
    for (let next = line + 1; next < lines.length; next += 1) {
      const text = lines[next] ?? "";
      if (DATED.test(text) || (!open && !/^[ \t]/.test(text) && !text.startsWith("```"))) break;
      if (togglesFence(text)) open = !open;
      if (!open) end = next + 1;
    }
    const rest = m[3] ?? "";
    const struck = rest.startsWith("~~");
    const until = UNTIL_MARK.exec(rest)?.[1] ?? null;
    const body = rest.replace(TRAILING_MARKS, "").replace(/^~~/, "").replace(/~~$/, "").trim();
    out.push({ line, end, raw, prefix: m[1] ?? "", body, date: m[2] ?? "", until, struck });
    line = end;
  }
  return out;
}

/** The lines of `text` outside the given entries. */
export function withoutEntries(text: string, entries: readonly MemoryEntryLine[]): string[] {
  const dropped = new Set(entries.flatMap((entry) => Array.from({ length: entry.end - entry.line }, (_, index) => entry.line + index)));
  return text.split("\n").filter((_, index) => !dropped.has(index));
}

/** Hand-written lines outside every dated entry: the size rule can never move them. */
export function undatedLines(text: string): string[] {
  return withoutEntries(text, parseMemoryEntries(text)).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

export function isExpired(entry: Pick<MemoryEntryLine, "until" | "struck">, today: string): boolean {
  return !entry.struck && entry.until !== null && entry.until < today;
}

export function withoutExpired(text: string, today: string): { text: string; hidden: number } {
  const expired = parseMemoryEntries(text).filter((e) => isExpired(e, today));
  if (expired.length === 0) return { text, hidden: 0 };
  return { text: withoutEntries(text, expired).join("\n"), hidden: expired.length };
}

/** Case, width, curly quotes and spacing aside, so a passage matches however the note was typed. */
export function foldForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, "\"").replace(/\s+/g, " ").trim();
}
