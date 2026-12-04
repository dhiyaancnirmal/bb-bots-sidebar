// Ported in part from OpenMausBot, server/memory-journal.test.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under
// the Apache License, Version 2.0. Modified: rows live in the plugin database (lib/bot-store.ts), not an NDJSON file;
// only the newest change to a file can be undone; the turn-boundary cases are dropped with the turn hook.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createBotStore, MEMORY_JOURNAL_MAX_ROWS } from "../lib/bot-store";
import { createBotMemory } from "../lib/memory/bot-memory";
import { createMemoryJournal, DIFF_CAP, memoryChangeEntry, TEXT_CAP, unifiedDiff } from "../lib/memory/journal";
import { MEMORY_INDEX, readMemoryDoc, type MemoryFolder } from "../lib/memory/store";
import { fakeKey } from "./fake-keys";
import { bot } from "./fixtures";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup(botId = "bot_journal") {
  const host = createFakePluginHost({ pluginId: "bots-sidebar" });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const store = createBotStore(host.bb);
  const root = mkdtempSync(join(tmpdir(), "bots-journal-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const folder = (id: string): MemoryFolder => {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "bot.json"), JSON.stringify({ version: 3, id }));
    return { botId: id, dir };
  };
  return { store, root, journal: createMemoryJournal(store.memoryJournal), folder: folder(botId), other: folder("bot_other") };
}

describe("unifiedDiff", () => {
  it("is empty when nothing changed", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n", "MEMORY.md")).toEqual({ text: "", added: 0, removed: 0, truncated: false });
  });

  it("renders a hunk with two lines of context and counts lines", () => {
    const before = ["one", "two", "three", "four", "five", "six", "seven"].join("\n") + "\n";
    const after = ["one", "two", "three", "FOUR", "five", "six", "seven", "eight"].join("\n") + "\n";
    const diff = unifiedDiff(before, after, "memory/x.md");
    expect(diff).toMatchObject({ added: 2, removed: 1, truncated: false });
    expect(diff.text.split("\n")).toEqual(["--- a/memory/x.md", "+++ b/memory/x.md", "@@ -2,6 +2,7 @@", " two", " three", "-four", "+FOUR", " five", " six", " seven", "+eight"]);
  });

  it("splits far-apart changes into separate hunks", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const changed = [...lines];
    changed[2] = "X";
    changed[25] = "Y";
    const diff = unifiedDiff(lines.join("\n"), changed.join("\n"), "MEMORY.md");
    expect(diff.text.match(/^@@/gm)).toHaveLength(2);
    expect(diff.text).toContain("@@ -1,5 +1,5 @@");
    expect(diff.text).toContain("@@ -24,5 +24,5 @@");
  });

  it("anchors a pure insertion into an empty file at line zero", () => {
    expect(unifiedDiff("", "new\n", "MEMORY.md").text).toContain("@@ -0,0 +1,1 @@\n+new");
    expect(unifiedDiff("gone\n", "", "MEMORY.md").text).toContain("@@ -1,1 +0,0 @@\n-gone");
  });

  it("caps the text and says so, and still counts when the files are too big for an LCS table", () => {
    const diff = unifiedDiff(Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n"), "", "MEMORY.md", 500);
    expect(diff).toMatchObject({ truncated: true, removed: 2000 });
    expect(diff.text.endsWith("… (diff cut here)")).toBe(true);
    const wide = unifiedDiff(Array.from({ length: 2500 }, (_, i) => `a${i}`).join("\n"), Array.from({ length: 2500 }, (_, i) => `b${i}`).join("\n"), "MEMORY.md", DIFF_CAP);
    expect(wide).toMatchObject({ added: 2500, removed: 2500 });
  });
});

describe("journaled writes", () => {
  it("records who, when, how, before and after for each change, newest first, and nothing for a no-op", () => {
    const { journal, folder } = setup();
    journal.write(folder, MEMORY_INDEX, "- one\n", { actor: "person", via: "editor" });
    journal.write(folder, MEMORY_INDEX, "- one\n- two\n", { actor: "bot", via: "memory_update", threadId: "thr_a" });
    expect(journal.write(folder, MEMORY_INDEX, "- one\n- two\n", { actor: "bot", via: "memory_update" }).entry).toBeNull();
    const [latest, first] = journal.list(folder.botId);
    expect(journal.list(folder.botId)).toHaveLength(2);
    expect(latest).toMatchObject({ actor: "bot", via: "memory_update", threadId: "thr_a", kind: "edited", before: "- one\n", after: "- one\n- two\n", added: 1, removed: 0, canRevert: true });
    expect(first).toMatchObject({ actor: "person", via: "editor", kind: "created", before: null, beforeHash: null });
    expect(latest!.id).toMatch(/^mem_[0-9a-f]{12}$/);
    expect(latest!.at).toBeGreaterThan(0);
  });

  it("keeps each bot's rows to itself", () => {
    const { journal, folder, other } = setup();
    const row = journal.write(folder, MEMORY_INDEX, "- mine\n", { actor: "bot", via: "memory_update" }).entry!;
    expect(journal.list(other.botId)).toEqual([]);
    expect(journal.get(other.botId, row.id)).toBeNull();
    expect(journal.revert(other, row.id)).toEqual({ ok: false, error: "no such memory change for this bot" });
  });

  it("journals a delete with the prior text", () => {
    const { journal, folder } = setup();
    journal.write(folder, "memory/keep.md", "keep me\n", { actor: "person", via: "editor" });
    expect(journal.remove(folder, "memory/keep.md", { actor: "bot", via: "memory_update" })).toMatchObject({ kind: "deleted", before: "keep me\n", after: null });
  });

  it("never keeps a secret in a row, and refuses to promise an undo it cannot make", () => {
    const key = fakeKey("sk-ant-api03-", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    const entry = memoryChangeEntry("bot_x", { path: MEMORY_INDEX, actor: "import", via: "migration", before: `the key is ${key}\n`, after: "- clean\n" })!;
    expect(JSON.stringify(entry)).not.toContain("AAAABBBB");
    expect(entry).toMatchObject({ canRevert: false, revertUnavailableReason: expect.stringContaining("sensitive") });
    const huge = memoryChangeEntry("bot_x", { path: "memory/big.md", actor: "bot", via: "memory_update", before: "x".repeat(TEXT_CAP + 1), after: "small\n" })!;
    expect(huge).toMatchObject({ before: null, canRevert: false, revertUnavailableReason: expect.stringContaining("too large") });
    expect(memoryChangeEntry("bot_x", { path: MEMORY_INDEX, actor: "import", via: "migration", before: null, after: "x", irreversible: "migration row" })).toMatchObject({ canRevert: false, revertUnavailableReason: "migration row" });
  });

  it("keeps the journal bounded per bot, dropping the oldest rows", () => {
    const { journal, folder, other } = setup();
    journal.write(other, MEMORY_INDEX, "- other bot\n", { actor: "bot", via: "memory_update" });
    for (let i = 0; i <= MEMORY_JOURNAL_MAX_ROWS + 5; i += 1) journal.write(folder, "memory/log/2026-12-01.md", `- ${i}\n`, { actor: "bot", via: "memory_log" });
    const rows = journal.list(folder.botId, MEMORY_JOURNAL_MAX_ROWS + 50);
    expect(rows).toHaveLength(MEMORY_JOURNAL_MAX_ROWS);
    expect(rows[0]!.after).toBe(`- ${MEMORY_JOURNAL_MAX_ROWS + 5}\n`);
    expect(journal.list(other.botId)).toHaveLength(1);
  });

  it("records a change made outside the plugin as the person's, so undo restores the right text", () => {
    const { journal, folder } = setup();
    journal.write(folder, MEMORY_INDEX, "- one\n", { actor: "bot", via: "memory_update" });
    writeFileSync(join(folder.dir, "MEMORY.md"), "- one\n- edited on disk\n");
    const next = journal.write(folder, MEMORY_INDEX, "- one\n- edited on disk\n- three\n", { actor: "bot", via: "memory_update" }).entry!;
    const [, outside] = journal.list(folder.botId);
    expect(outside).toMatchObject({ actor: "person", via: "disk", before: "- one\n", after: "- one\n- edited on disk\n" });
    expect(journal.revert(folder, next.id).ok).toBe(true);
    expect(readFileSync(join(folder.dir, "MEMORY.md"), "utf8")).toBe("- one\n- edited on disk\n");
  });
});

describe("undo", () => {
  it("restores the earlier text and journals the undo, which can itself be undone", () => {
    const { journal, folder } = setup();
    journal.write(folder, "memory/y.md", "original\n", { actor: "person", via: "editor" });
    const edit = journal.write(folder, "memory/y.md", "agent rewrote this\n", { actor: "bot", via: "memory_update", threadId: "t1" }).entry!;
    expect(journal.revert(folder, edit.id).ok).toBe(true);
    expect(readMemoryDoc(folder, "memory/y.md").text).toBe("original\n");
    const [latest] = journal.list(folder.botId, 1);
    expect(latest).toMatchObject({ actor: "person", via: "undo", before: "agent rewrote this\n", after: "original\n" });
    expect(journal.revert(folder, latest!.id).ok).toBe(true);
    expect(readMemoryDoc(folder, "memory/y.md").text).toBe("agent rewrote this\n");
  });

  it("undoes only the newest change to a file, never throwing away a later write", () => {
    const { journal, folder } = setup();
    const first = journal.write(folder, MEMORY_INDEX, "- one\n", { actor: "bot", via: "memory_update" }).entry!;
    journal.write(folder, MEMORY_INDEX, "- one\n- two\n", { actor: "bot", via: "memory_update" });
    const result = journal.revert(folder, first.id);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/changed after this row/);
    expect(readMemoryDoc(folder, MEMORY_INDEX).text).toBe("- one\n- two\n");
  });

  it("undoes a topic's creation by deleting it, and empties MEMORY.md rather than deleting it", () => {
    const { journal, folder } = setup();
    const created = journal.write(folder, "memory/new.md", "fresh\n", { actor: "bot", via: "memory_update" }).entry!;
    expect(journal.revert(folder, created.id).ok).toBe(true);
    expect(existsSync(join(folder.dir, "memory", "new.md"))).toBe(false);
    const index = journal.write(folder, MEMORY_INDEX, "hello\n", { actor: "bot", via: "memory_update" }).entry!;
    expect(journal.revert(folder, index.id).ok).toBe(true);
    expect(readFileSync(join(folder.dir, "MEMORY.md"), "utf8")).toBe("");
  });

  it("restores a deleted topic", () => {
    const { journal, folder } = setup();
    journal.write(folder, "memory/keep.md", "keep me\n", { actor: "person", via: "editor" });
    const deleted = journal.remove(folder, "memory/keep.md", { actor: "bot", via: "memory_update" })!;
    expect(journal.revert(folder, deleted.id).ok).toBe(true);
    expect(readMemoryDoc(folder, "memory/keep.md").text).toBe("keep me\n");
  });

  it("refuses an unknown row and an irreversible one", () => {
    const { journal, folder } = setup();
    expect(journal.revert(folder, "mem_000000000000")).toEqual({ ok: false, error: "no such memory change for this bot" });
    const row = journal.write(folder, MEMORY_INDEX, "- imported\n", { actor: "import", via: "migration", irreversible: "Undoing it would empty the bot's memory." }).entry!;
    expect(journal.revert(folder, row.id)).toEqual({ ok: false, error: "Undoing it would empty the bot's memory." });
    expect(readMemoryDoc(folder, MEMORY_INDEX).text).toBe("- imported\n");
  });
});

describe("before a bot's migration", () => {
  it("loads the row's copy into sessions and refuses file reads and writes until the migration runs", () => {
    const { store, folder } = setup();
    const marks = new Map<string, unknown>();
    const memory = createBotMemory({ folder: () => folder.dir, rows: store.memoryJournal, state: <T>(key: string) => (marks.get(key) as T) ?? null, setState: (key, value) => { marks.set(key, value); } });
    const row = { ...bot, id: folder.botId, memory: "- Row fact\n" };
    expect(memory.forPrompt(row).memory?.text).toBe("- Row fact\n");
    expect(memory.index(row).text).toBe("- Row fact\n");
    expect(() => memory.read(row.id, MEMORY_INDEX)).toThrow(/has not moved to its files/);
    expect(() => memory.update(row.id, { action: "append", text: "x" }, { actor: "bot", via: "memory_update" })).toThrow(/has not moved to its files/);
    expect(memory.migrate(row)).toEqual({ changed: true, skipped: false, redacted: false });
    expect(memory.migrate(row)).toEqual({ changed: false, skipped: true, redacted: false });
    expect(readMemoryDoc(folder, MEMORY_INDEX).text).toBe("- Row fact\n");
    expect(memory.forPrompt({ ...row, memory: "stale row" }).memory?.text).toBe("- Row fact\n");
  });
});
