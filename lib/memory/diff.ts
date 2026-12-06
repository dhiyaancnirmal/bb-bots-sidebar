// Browser-safe: the line diff behind the memory journal (journal.ts) and the Memory panel's compare view.
// Ported from OpenMausBot, server/memory-journal.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0.

export const DIFF_CAP = 8_000;
const LCS_CELL_CAP = 4_000_000;
const CONTEXT = 2;

type Op = { tag: " " | "-" | "+"; line: string };
const op = (tag: Op["tag"]) => (line: string): Op => ({ tag, line });

function editScript(fullA: string[], fullB: string[]): Op[] {
  if (fullA.length * fullB.length > LCS_CELL_CAP) return [...fullA.map(op("-")), ...fullB.map(op("+"))];
  let shared = 0;
  while (shared < fullA.length && shared < fullB.length && fullA[shared] === fullB[shared]) shared++;
  const ops = fullA.slice(0, shared).map(op(" "));
  const a = fullA.slice(shared);
  const b = fullB.slice(shared);
  const cols = b.length + 1;
  const table = new Uint32Array((a.length + 1) * cols);
  const at = (i: number, j: number) => table.at(i * cols + j) ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) table[i * cols + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  }
  let i = 0;
  let j = 0;
  for (;;) {
    const x = a.at(i);
    const y = b.at(j);
    if (x === undefined || y === undefined) break;
    if (x === y) {
      ops.push(op(" ")(x));
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      ops.push(op("-")(x));
      i++;
    } else {
      ops.push(op("+")(y));
      j++;
    }
  }
  return [...ops, ...a.slice(i).map(op("-")), ...b.slice(j).map(op("+"))];
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export type UnifiedDiff = { text: string; added: number; removed: number; truncated: boolean };

export function unifiedDiff(before: string, after: string, path: string, cap = DIFF_CAP): UnifiedDiff {
  if (before === after) return { text: "", added: 0, removed: 0, truncated: false };
  const ops = editScript(splitLines(before), splitLines(after));
  const count = (list: Op[], tag: Op["tag"]) => list.filter((entry) => entry.tag === tag).length;
  // Changes at most CONTEXT * 2 + 1 apart share a hunk.
  const hunks: { start: number; last: number }[] = [];
  ops.forEach((entry, k) => {
    if (entry.tag === " ") return;
    const hunk = hunks.at(-1);
    if (hunk && k - hunk.last <= CONTEXT * 2 + 1) hunk.last = k;
    else hunks.push({ start: Math.max(0, k - CONTEXT), last: k });
  });
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const { start, last } of hunks) {
    const before = ops.slice(0, start);
    const oldLine = 1 + before.length - count(before, "+");
    const newLine = 1 + before.length - count(before, "-");
    const slice = ops.slice(start, Math.min(ops.length - 1, last + CONTEXT) + 1);
    const oldCount = slice.length - count(slice, "+");
    const newCount = slice.length - count(slice, "-");
    // an empty side is conventionally anchored on the line before it
    lines.push(`@@ -${oldCount > 0 ? oldLine : oldLine - 1},${oldCount} +${newCount > 0 ? newLine : newLine - 1},${newCount} @@`);
    for (const entry of slice) lines.push(`${entry.tag}${entry.line}`);
  }
  const text = lines.join("\n");
  const truncated = text.length > cap;
  return { text: truncated ? `${text.slice(0, cap)}\n… (diff cut here)` : text, added: count(ops, "+"), removed: count(ops, "-"), truncated };
}
