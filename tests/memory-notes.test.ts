// Ported in part from OpenMausBot, server/memory-entries.test.ts and server/workspace.test.ts at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and
// OpenMausBot contributors. Licensed under the Apache License, Version 2.0. Modified: updateMemory's file writes are
// replaced by the pure planIndexUpdate over an in-memory MEMORY.md and archive; the budget counts characters.
import { describe, expect, it } from "vitest";

import { MEMORY_ENTRY_MAX_CHARS, MEMORY_ENTRY_MAX_LINES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../lib/memory-limit";
import { factIdentity, isExpired, isMemoryDate, lineFactIdentity, notebookIdentities, parseMemoryEntries, withoutExpired } from "../lib/memory/entries";
import { appendLine, loadedMemory, memoryDate, memoryEntry, memoryLogLine, planIndexUpdate, type MemoryUpdate, type MemoryUpdateOptions } from "../lib/memory/notes";
import { memoryLineCount } from "../lib/memory/store";
import { mergeTopicText, parseTopicHeader, renderTopicIndex, TOPIC_INDEX_MAX_TOPICS } from "../lib/memory/topics";

/** MEMORY.md and memory/archive.md in memory, updated the way bot-memory.ts writes them. */
function notebook(memory = "") {
  const state = { memory, archive: "" };
  return {
    state,
    update(update: MemoryUpdate, opts: MemoryUpdateOptions = {}) {
      const plan = planIndexUpdate(state.memory, state.archive, update, opts);
      if (plan.ok) {
        if (plan.archiveNext !== undefined) state.archive = plan.archiveNext;
        state.memory = plan.next;
      }
      return plan;
    },
  };
}
const withinBudget = (text: string) => memoryLineCount(text) <= MEMORY_MAX_LINES && text.length <= MEMORY_MAX_CHARS;

describe("memory entry grammar", () => {
  it.each(["\n", "\r\n"])("parses dates, sources, until marks and strike-throughs with %j line endings", (newline) => {
    const text = [
      "# Memory",
      "- 2026-09-10 · from chat \"Plans\" · Exams this weekend · until 2026-09-14",
      "- 2026-09-11 · ~~Office is in Pune~~ · superseded 2026-09-12",
      "- 2026-09-12 · Office is in Mumbai · updated 2026-09-13",
      "a hand-written line",
    ].join(newline);
    const entries = parseMemoryEntries(text);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ line: 1, date: "2026-09-10", body: "Exams this weekend", until: "2026-09-14", struck: false });
    expect(entries[1]).toMatchObject({ body: "Office is in Pune", struck: true, until: null });
    expect(entries[2]).toMatchObject({ body: "Office is in Mumbai", struck: false });
  });

  it("gives an entry the lines under it: indented ones and a code block it opens, never a fence that does not close", () => {
    const lines = [
      "- 2026-09-01 · Deploy command:", "  ```sh", "  railway up", "", "  ```", "  run it from the repo root",
      "- 2026-09-02 · Older shape:", "```sh", "railway up", "```",
      "- 2026-09-03 · Snippet ```", "x", "```",
      "- 2026-09-04 · Code blocks start with ```",
      "## Notes",
      "- 2026-09-05 · plain",
      "a hand-written line",
    ];
    expect(parseMemoryEntries(lines.join("\n")).map((e) => [e.line, e.end])).toEqual([[0, 6], [6, 10], [10, 13], [13, 14], [15, 16]]);
  });

  it("expires a live entry only after its until day, never a struck one", () => {
    expect(isExpired({ until: "2026-09-14", struck: false }, "2026-09-14")).toBe(false);
    expect(isExpired({ until: "2026-09-14", struck: false }, "2026-09-15")).toBe(true);
    expect(isExpired({ until: "2026-09-14", struck: true }, "2026-09-20")).toBe(false);
    expect(isExpired({ until: null, struck: false }, "2099-01-01")).toBe(false);
    const hidden = withoutExpired("- 2026-09-10 · Exams this weekend · until 2026-09-14\n- 2026-09-10 · Likes tea\n", "2026-09-15");
    expect(hidden).toEqual({ text: "- 2026-09-10 · Likes tea\n", hidden: 1 });
  });

  it("accepts only real calendar dates", () => {
    expect(isMemoryDate("2026-09-30")).toBe(true);
    expect(isMemoryDate("2026-02-30")).toBe(false);
    expect(isMemoryDate("next week")).toBe(false);
    expect(isMemoryDate(20260930)).toBe(false);
  });

  it.each([
    ["Balance is -10", "Balance is 10"], ["Uses C++", "Uses C"], ["Rate is 1.5", "Rate is 15"],
    ["Key name is API_KEY", "Key name is api_key"], ["Budget is $100", "Budget is 100"],
  ])("keeps %s and %s as different facts", (a, b) => {
    expect(factIdentity(a)).not.toBe(factIdentity(b));
  });

  it("reads a notebook's live facts, ignoring struck ones and entry prefixes", () => {
    expect(factIdentity("-  Prefers   short replies.")).toBe(factIdentity("Prefers short replies"));
    const ids = notebookIdentities("- 2026-09-10 · from chat \"A\" · Likes tea · until 2026-10-01\n- 2026-09-10 · ~~Lives in Pune~~ · superseded 2026-09-11\n");
    expect(ids.has("Likes tea")).toBe(true);
    expect(ids.has("Lives in Pune")).toBe(false);
    expect(lineFactIdentity("- 2026-09-10 · Balance is -10")).toBe("Balance is -10");
  });
});

describe("topic headers and the index", () => {
  it("reads title, description and aliases in both list styles", () => {
    expect(parseTopicHeader("---\ntitle: Clients\ndescription: \"Who we bill\"\naliases: [customers, accounts]\n---\nbody")).toEqual({ title: "Clients", description: "Who we bill", aliases: ["customers", "accounts"] });
    expect(parseTopicHeader("---\naliases:\n  - food\n  - lunch\ntags: dining\n---\n").aliases).toEqual(["food", "lunch", "dining"]);
    expect(parseTopicHeader("no frontmatter here")).toEqual({ aliases: [] });
    expect(parseTopicHeader("# Dining\n\n- Loves pasta\n")).toEqual({ title: "Dining", aliases: [] });
  });

  it("lists topics by name, the archive last, and caps the list", () => {
    const text = renderTopicIndex([{ name: "archive.md", header: { aliases: [] } }, { name: "dining.md", header: { title: "Dining", aliases: ["food"] } }]);
    expect(text.split("\n")).toEqual(["- memory/dining.md — Dining (also: food)", "- memory/archive.md — older notes moved out of MEMORY.md, kept for the record"]);
    const many = renderTopicIndex(Array.from({ length: TOPIC_INDEX_MAX_TOPICS + 5 }, (_, i) => ({ name: `t${String(i).padStart(2, "0")}.md`, header: { aliases: [] } })));
    expect(many.split("\n").filter((line) => line.startsWith("- memory/"))).toHaveLength(TOPIC_INDEX_MAX_TOPICS);
  });

  it("writes a new topic with its header above the first lines", () => {
    const text = mergeTopicText(null, { title: "Clients", description: "Who we bill", aliases: [], lines: ["- 2026-09-10 · Acme pays on time"] });
    expect(parseTopicHeader(text)).toMatchObject({ title: "Clients", description: "Who we bill" });
    expect(text).toContain("- 2026-09-10 · Acme pays on time");
  });
});

describe("memory entries and updates", () => {
  it("formats an entry as one dated, sourced line and keeps fenced blocks whole", () => {
    const now = new Date(2026, 8, 10, 12);
    expect(memoryDate(now)).toBe("2026-09-10");
    expect(memoryEntry("  - The user's name is Ada  ", { source: 'chat "Follow-up"', now })).toBe('- 2026-09-10 · from chat "Follow-up" · The user\'s name is Ada');
    expect(memoryEntry("Deploys on Fridays", { now })).toBe("- 2026-09-10 · Deploys on Fridays");
    expect(memoryEntry("first line\n   second line", { source: 'chat "A · B"', now })).toBe('- 2026-09-10 · from chat "A - B" · first line second line');
    expect(memoryEntry("Deploy command:\n```sh\nrailway up\n```", { now })).toBe("- 2026-09-10 · Deploy command:\n  ```sh\n  railway up\n  ```");
  });

  it("applies appends and targeted edits without losing other lines", () => {
    const opts = { source: 'chat "Setup"', now: new Date(2026, 8, 10, 12) };
    const book = notebook();
    expect(book.update({ action: "append", text: "- Preferred package manager: npm" }, opts)).toMatchObject({ ok: true, entry: '- 2026-09-10 · from chat "Setup" · Preferred package manager: npm' });
    expect(book.update({ action: "append", text: "Shipping day: Friday" }, opts).ok).toBe(true);
    const later = { source: 'chat "Setup"', now: new Date(2026, 8, 12, 12) };
    expect(book.update({ action: "replace", oldText: "manager: npm", text: "manager: pnpm" }, later)).toMatchObject({ ok: true, entry: '- 2026-09-10 · from chat "Setup" · Preferred package manager: pnpm · updated 2026-09-12' });
    expect(book.state.memory).toBe('- 2026-09-10 · from chat "Setup" · Preferred package manager: pnpm · updated 2026-09-12\n- 2026-09-10 · from chat "Setup" · Shipping day: Friday\n');
    const before = book.state.memory;
    expect(book.update({ action: "replace", oldText: "manager: npm", text: "manager: yarn" }, later)).toMatchObject({ ok: false, code: "conflict" });
    expect(book.state.memory).toBe(before);
    expect(book.update({ action: "remove", oldText: '- 2026-09-10 · from chat "Setup" · Shipping day: Friday' })).toMatchObject({ ok: true });
    expect(book.state.memory).toBe('- 2026-09-10 · from chat "Setup" · Preferred package manager: pnpm · updated 2026-09-12\n');
  });

  it("supersede strikes the old entry through with the day it stopped being true and appends the new one", () => {
    const book = notebook();
    book.update({ action: "append", text: "Office: Berlin" }, { source: 'chat "Setup"', now: new Date(2026, 8, 10, 12) });
    book.state.memory += "- Old hand-written office: Paris\n";
    const later = { source: 'chat "Move"', now: new Date(2026, 8, 20, 12) };
    expect(book.update({ action: "supersede", oldText: "Office: Berlin", text: "Office: Lisbon" }, later)).toMatchObject({ ok: true, entry: '- 2026-09-20 · from chat "Move" · Office: Lisbon' });
    expect(book.update({ action: "supersede", oldText: "office: Paris", text: "office: Porto" }, later).ok).toBe(true);
    expect(book.state.memory).toBe(
      '- 2026-09-10 · from chat "Setup" · ~~Office: Berlin~~ · superseded 2026-09-20\n' +
      "- ~~Old hand-written office: Paris~~ · superseded 2026-09-20\n" +
      '- 2026-09-20 · from chat "Move" · Office: Lisbon\n' +
      '- 2026-09-20 · from chat "Move" · office: Porto\n',
    );
    expect(book.update({ action: "supersede", oldText: "Office: Berlin", text: "Office: Rome" }, later)).toMatchObject({ ok: false, code: "conflict" });
    expect(book.update({ action: "supersede", oldText: "Office: Lisbon" }, later)).toMatchObject({ ok: false, code: "invalid" });
  });

  it("rejects ambiguous, invalid and over-long changes without changing saved notes", () => {
    const book = notebook("repeated repeated");
    for (const action of ["replace", "remove"] as const) {
      expect(book.update({ action, oldText: "repeated", ...(action === "replace" ? { text: "new" } : {}) })).toMatchObject({ ok: false, code: "conflict" });
    }
    expect(book.update({ action: "append", text: " " })).toMatchObject({ ok: false, code: "invalid" });
    expect(book.update({ action: "replace", oldText: "", text: "replacement" })).toMatchObject({ ok: false, code: "invalid" });
    expect(book.update({ action: "replace", oldText: "repeated repeated", text: " \n " })).toMatchObject({ ok: false, code: "invalid" });
    const long = book.update({ action: "append", text: "x".repeat(MEMORY_ENTRY_MAX_CHARS + 1) });
    expect(long).toMatchObject({ ok: false, code: "invalid" });
    const tall = book.update({ action: "append", text: `Snippet\n\`\`\`\n${"x\n".repeat(MEMORY_ENTRY_MAX_LINES - 2)}\`\`\`` });
    expect(tall).toMatchObject({ ok: false, code: "invalid" });
    expect(book.state.memory).toBe("repeated repeated");
    expect(book.update({ action: "append", text: "x".repeat(MEMORY_ENTRY_MAX_CHARS) })).toMatchObject({ ok: true });
  });

  it("removes a hand-written bullet whose whole text is named, never leaving an empty bullet behind", () => {
    const book = notebook("# Notes\n- Old run log: Oct 3 done\n* Second fact\n2. Third fact\n- Keep this one\n");
    for (const oldText of ["Old run log: Oct 3 done", "Second fact", "Third fact"]) expect(book.update({ action: "remove", oldText })).toMatchObject({ ok: true });
    expect(book.state.memory).toBe("# Notes\n- Keep this one\n");
  });
});

describe("making room", () => {
  it("never refuses for size: a write to a full file moves the oldest entry to the archive", () => {
    const now = new Date(2026, 9, 3, 12);
    const entries = ["- 2026-09-01 · The staging host is kestrel", ...Array.from({ length: MEMORY_MAX_LINES - 2 }, (_, i) => `- 2026-09-02 · fact ${i}`)];
    const book = notebook(`# Memory\n${entries.join("\n")}\n`);
    expect(memoryLineCount(book.state.memory)).toBe(MEMORY_MAX_LINES);
    expect(book.update({ action: "append", text: "one fact too many" }, { source: 'chat "Full"', now })).toMatchObject({ ok: true, truncated: false, moved: ["- 2026-09-01 · The staging host is kestrel"] });
    expect(withinBudget(book.state.memory)).toBe(true);
    expect(book.state.memory.startsWith("# Memory\n- 2026-09-02 · fact 0\n")).toBe(true);
    expect(book.state.memory).toContain('- 2026-10-03 · from chat "Full" · one fact too many\n');
    expect(book.state.archive).toBe("- 2026-09-01 · The staging host is kestrel · moved 2026-10-03\n");
  });

  it("makes room on characters as well as lines, losing no line", () => {
    const now = new Date(2026, 9, 3, 12);
    const big = Array.from({ length: 20 }, (_, i) => `- 2026-09-0${1 + (i % 9)} · big ${i} ${"x".repeat(1_000)}`);
    const book = notebook(`${big.join("\n")}\n`);
    expect(withinBudget(book.state.memory)).toBe(false);
    const result = book.update({ action: "append", text: "small fact" }, { now });
    expect(result.ok && result.moved.length).toBeGreaterThan(0);
    expect(withinBudget(book.state.memory)).toBe(true);
    for (const line of big) expect(book.state.memory.includes(line) !== book.state.archive.includes(`${line} · moved`)).toBe(true);
  });

  it("moves struck lines first, then expired ones, then the oldest live ones, never a health fact or a hand-written line", () => {
    const now = new Date(2026, 9, 3, 12);
    const fillers = Array.from({ length: MEMORY_MAX_LINES - 5 }, (_, i) => `- 2026-09-25 · filler ${i}`);
    const book = notebook(["# Memory", "- 2026-08-01 · The person is vegetarian", "- 2026-08-02 · old live fact", "- 2026-09-22 · exam on Friday · until 2026-09-26", "- 2026-09-24 · Office: Berlin", ...fillers].join("\n") + "\n");
    const moved = (result: ReturnType<typeof book.update>) => (result.ok ? result.moved : ["refused"]);
    expect(moved(book.update({ action: "supersede", oldText: "Office: Berlin", text: "Office: Rome" }, { now }))).toEqual(["- 2026-09-24 · ~~Office: Berlin~~ · superseded 2026-10-03"]);
    expect(moved(book.update({ action: "append", text: "fact a" }, { now }))).toEqual(["- 2026-09-22 · exam on Friday · until 2026-09-26"]);
    expect(moved(book.update({ action: "append", text: "fact b" }, { now }))).toEqual(["- 2026-08-02 · old live fact"]);
    expect(moved(book.update({ action: "append", text: "fact c" }, { now }))).toEqual(["- 2026-09-25 · filler 0"]);
    expect(book.state.memory.startsWith("# Memory\n- 2026-08-01 · The person is vegetarian\n")).toBe(true);
    expect(withinBudget(book.state.memory)).toBe(true);
    expect(book.state.archive.split("\n").filter((line) => line.endsWith(" · moved 2026-10-03"))).toHaveLength(4);
  });

  it("moves an entry with a code block whole, never leaving its fence behind", () => {
    const now = new Date(2026, 9, 3, 12);
    const book = notebook();
    expect(book.update({ action: "append", text: "Deploy command:\n```\npnpm deploy --prod\n```" }, { now: new Date(2026, 0, 1, 12) })).toMatchObject({ ok: true });
    book.state.memory += `${Array.from({ length: MEMORY_MAX_LINES - 4 }, (_, i) => `- 2026-09-02 · fact ${i}`).join("\n")}\n`;
    expect(book.update({ action: "append", text: "one more" }, { now })).toMatchObject({ ok: true, truncated: false, moved: ["- 2026-01-01 · Deploy command:\n  ```\n  pnpm deploy --prod\n  ```"] });
    expect(book.state.memory.startsWith("- 2026-09-02 · fact 0\n")).toBe(true);
    expect(book.state.archive).toBe("- 2026-01-01 · Deploy command: · moved 2026-10-03\n  ```\n  pnpm deploy --prod\n  ```\n");
  });

  it("names the undated lines that stayed, and saves the entry even when hand-written lines alone fill what loads", () => {
    const now = new Date(2026, 9, 3, 12);
    const hand = Array.from({ length: MEMORY_MAX_LINES - 2 }, (_, i) => `- old run note ${i}`);
    expect(notebook(`# Memory\n${hand.join("\n")}\n- 2026-10-01 · current fact\n`).update({ action: "append", text: "newest fact" }, { now }))
      .toMatchObject({ ok: true, truncated: false, moved: ["- 2026-10-01 · current fact"], undated: hand });
    const full = Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- note ${i}`);
    const book = notebook(`${full.join("\n")}\n`);
    expect(book.update({ action: "append", text: "still saved" }, { now })).toMatchObject({ ok: true, truncated: true, moved: [] });
    expect(book.state.memory).toBe(`${full.join("\n")}\n- 2026-10-03 · still saved\n`);
    expect(book.state.archive).toBe("");
  });

  it("brings a file grown past the budget back within it on the next write", () => {
    const lines = Array.from({ length: MEMORY_MAX_LINES + 50 }, (_, i) => `- 2026-09-01 · fact ${i}`);
    const book = notebook(`${lines.join("\n")}\n`);
    const result = book.update({ action: "remove", oldText: "- 2026-09-01 · fact 7\n" }, { now: new Date(2026, 9, 3, 12) });
    expect(result.ok && result.moved.length).toBe(49);
    expect(memoryLineCount(book.state.memory)).toBe(MEMORY_MAX_LINES);
  });

  it("appends to an archive that already has text, keeping it", () => {
    const book = notebook(`${Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- 2026-09-01 · old ${i}`).join("\n")}\n`);
    book.state.archive = "---\ntitle: Archive\n---\n- 2026-01-01 · kept for the record";
    book.update({ action: "append", text: "one more" }, { now: new Date(2026, 9, 3, 12) });
    expect(book.state.archive).toBe("---\ntitle: Archive\n---\n- 2026-01-01 · kept for the record\n- 2026-09-01 · old 0 · moved 2026-10-03\n");
  });
});

describe("what loads and the log", () => {
  it("hides expired entries and cuts to the budget, and reads an empty file as nothing", () => {
    expect(loadedMemory(" \n")).toBeNull();
    const loaded = loadedMemory("- 2026-09-10 · Exams · until 2026-09-14\n- 2026-09-10 · Likes tea\n", new Date(2026, 8, 20, 12));
    expect(loaded).toMatchObject({ text: "- 2026-09-10 · Likes tea\n", expired: 1, truncated: false });
  });

  it("writes one timestamped, redacted log line", () => {
    const line = memoryLogLine("Shipped\n the release", { source: "thread thr_1", now: new Date(2026, 8, 10, 9, 5) });
    expect(line).toBe("- 09:05 · from thread thr_1 · Shipped the release");
    expect(memoryLogLine("used --password=hunter2", { now: new Date(2026, 8, 10, 9, 5) })).toBe("- 09:05 · used --password=«redacted 7 chars»");
    expect(appendLine("- 09:00 · one", line)).toBe(`- 09:00 · one\n${line}\n`);
  });
});
