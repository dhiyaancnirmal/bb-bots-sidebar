// Ported in part from OpenMausBot, server/memory-store.test.ts at commit 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3
// (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and OpenMausBot contributors.
// Licensed under the Apache License, Version 2.0. Modified: a folder is passed in and must carry the plugin's bot.json
// marker; sizes are characters; the opener tests are dropped with the opener.
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, MEMORY_MAX_LINES } from "../lib/memory-limit";
import {
  MEMORY_INDEX, MemoryStoreError, deleteMemoryDoc, hashMemoryText, memoryCapacity, memoryOverview, parseMemoryPath,
  readMemoryDoc, resolveMemoryPath, writeMemoryDoc, type MemoryFolder,
} from "../lib/memory/store";
import { fakeKey } from "./fake-keys";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A bot folder as private-state.ts leaves it: a private directory with its bot.json marker. */
function folder(botId = "bot_store"): MemoryFolder & { root: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), "bots-memory-"));
  roots.push(root);
  const dir = join(root, "state", botId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ version: 3, id: botId }), { mode: 0o600 });
  const outside = join(root, "outside");
  mkdirSync(outside);
  return { botId, dir, root, outside };
}

describe("parseMemoryPath", () => {
  it("accepts the three shapes memory has", () => {
    expect(parseMemoryPath("MEMORY.md")).toEqual({ path: "MEMORY.md", kind: "index", name: "MEMORY.md" });
    expect(parseMemoryPath("memory/projects.md")).toEqual({ path: "memory/projects.md", kind: "topic", name: "projects.md" });
    expect(parseMemoryPath("memory/log/2026-09-10.md")).toEqual({ path: "memory/log/2026-09-10.md", kind: "log", name: "2026-09-10.md" });
    expect(parseMemoryPath("memory/my notes.md").kind).toBe("topic");
  });

  it.each([
    [""], ["../MEMORY.md"], ["../../etc/passwd"], ["/etc/passwd"], ["memory/../MEMORY.md"], ["memory/../../evil.md"],
    ["memory/log/../../MEMORY.md"], ["memory\\..\\evil.md"], ["memory/nested/deep.md"], ["memory/log/nested/deep.md"],
    ["memory/.hidden.md"], ["memory/..md"], ["memory/notes.txt"], ["memory/notes"], ["memory/"], ["memory"], ["MEMORY.MD"],
    ["memory.md"], ["SOUL.md"], ["bot.json"], ["settings.json"], ["memory/%2e%2e/x.md"], ["memory/a .md"], ["memory/a\n.md"],
    ["memory/log/notes.md"], ["memory/log/2026-9-1.md"],
  ])("rejects %j", (path) => {
    expect(() => parseMemoryPath(path)).toThrow(MemoryStoreError);
  });

  it("rejects a non-string at the boundary", () => {
    expect(() => parseMemoryPath(42 as unknown as string)).toThrow(MemoryStoreError);
  });
});

describe("resolveMemoryPath", () => {
  it("lands inside the bot's folder", () => {
    const f = folder();
    expect(resolveMemoryPath(f, "MEMORY.md")).toBe(join(f.dir, "MEMORY.md"));
    expect(resolveMemoryPath(f, "memory/a.md")).toBe(join(f.dir, "memory", "a.md"));
    expect(resolveMemoryPath(f, "memory/log/2026-09-10.md")).toBe(join(f.dir, "memory", "log", "2026-09-10.md"));
  });

  it("rejects a bot id that is itself a path", () => {
    const f = folder();
    expect(() => resolveMemoryPath({ ...f, botId: "../other" }, "MEMORY.md")).toThrow(/invalid bot id/);
    expect(() => memoryOverview({ ...f, botId: "a/b" })).toThrow(/invalid bot id/);
  });

  it("refuses a topic file that is a symlink out of the folder", () => {
    const f = folder();
    writeMemoryDoc(f, "memory/real.md", "x");
    const secret = join(f.outside, "secret.txt");
    writeFileSync(secret, "outside text");
    symlinkSync(secret, join(f.dir, "memory", "leak.md"));
    expect(() => readMemoryDoc(f, "memory/leak.md")).toThrow(/link/);
    expect(() => writeMemoryDoc(f, "memory/leak.md", "overwritten")).toThrow(/link/);
    expect(readFileSync(secret, "utf8")).toBe("outside text");
    expect(memoryOverview(f).topics.map((t) => t.name)).toEqual(["real.md"]);
  });

  it("refuses a topic file hard-linked to a file outside the folder", () => {
    const f = folder();
    writeMemoryDoc(f, "memory/real.md", "x");
    const secret = join(f.outside, "secret.txt");
    writeFileSync(secret, "outside text");
    linkSync(secret, join(f.dir, "memory", "hard.md"));
    expect(() => readMemoryDoc(f, "memory/hard.md")).toThrow(/plain file/);
    expect(() => writeMemoryDoc(f, "memory/hard.md", "overwritten")).toThrow(/plain file/);
    expect(readFileSync(secret, "utf8")).toBe("outside text");
    expect(memoryOverview(f).topics.map((t) => t.name)).toEqual(["real.md"]);
  });

  it("refuses when memory/ or memory/log itself links elsewhere", () => {
    const f = folder();
    symlinkSync(f.outside, join(f.dir, "memory"));
    expect(() => readMemoryDoc(f, "memory/anything.md")).toThrow(/escapes|link, not a folder/);
    expect(() => writeMemoryDoc(f, "memory/anything.md", "x")).toThrow();
    expect(existsSync(join(f.outside, "anything.md"))).toBe(false);
    expect(memoryOverview(f).topics).toEqual([]);

    const g = folder("bot_other");
    mkdirSync(join(g.dir, "memory"));
    symlinkSync(g.outside, join(g.dir, "memory", "log"));
    expect(() => writeMemoryDoc(g, "memory/log/2026-09-10.md", "x")).toThrow();
    expect(existsSync(join(g.outside, "2026-09-10.md"))).toBe(false);
  });

  it("refuses when MEMORY.md itself is a symlink", () => {
    const f = folder();
    const target = join(f.outside, "elsewhere.md");
    writeFileSync(target, "outside");
    symlinkSync(target, join(f.dir, "MEMORY.md"));
    expect(() => readMemoryDoc(f, MEMORY_INDEX)).toThrow(/link/);
    expect(() => memoryOverview(f)).toThrow(/link/);
    expect(() => writeMemoryDoc(f, MEMORY_INDEX, "x")).toThrow(/link/);
    expect(readFileSync(target, "utf8")).toBe("outside");
  });
});

describe("the bot's own folder", () => {
  it("writes nothing into a folder without this bot's marker, nor creates the folder", () => {
    const f = folder();
    rmSync(join(f.dir, "bot.json"));
    expect(() => writeMemoryDoc(f, MEMORY_INDEX, "x")).toThrow(/not ready/);
    writeFileSync(join(f.dir, "bot.json"), JSON.stringify({ version: 3, id: "bot_someone_else" }));
    expect(() => writeMemoryDoc(f, MEMORY_INDEX, "x")).toThrow(/not ready/);
    expect(existsSync(join(f.dir, "MEMORY.md"))).toBe(false);
    const missing = { botId: "bot_missing", dir: join(f.root, "state", "bot_missing") };
    expect(() => writeMemoryDoc(missing, MEMORY_INDEX, "x")).toThrow(/not ready/);
    expect(existsSync(missing.dir)).toBe(false);
  });

  it("refuses a folder reached through a symlink", () => {
    const f = folder();
    const linked = join(f.root, "linked");
    symlinkSync(f.dir, linked);
    expect(() => writeMemoryDoc({ botId: f.botId, dir: linked }, MEMORY_INDEX, "x")).toThrow(/not ready/);
    expect(existsSync(join(f.dir, "MEMORY.md"))).toBe(false);
  });

  it("refuses a hard-linked marker", () => {
    const f = folder();
    const copy = join(f.outside, "bot.json");
    writeFileSync(copy, JSON.stringify({ version: 3, id: f.botId }));
    rmSync(join(f.dir, "bot.json"));
    linkSync(copy, join(f.dir, "bot.json"));
    expect(() => writeMemoryDoc(f, MEMORY_INDEX, "x")).toThrow(/not ready/);
  });
});

describe("memoryCapacity", () => {
  it("counts an empty file as zero lines and nothing loaded", () => {
    const cap = memoryCapacity("");
    expect(cap).toMatchObject({ lines: 0, chars: 0, loadedLines: 0, loadedChars: 0, truncated: false });
    expect(cap.hash).toBe(hashMemoryText(""));
  });

  it("reports the budget and the cut the loader makes", () => {
    const long = Array.from({ length: MEMORY_MAX_LINES + 60 }, (_, i) => `line ${i}`).join("\n");
    const cap = memoryCapacity(long);
    expect(cap).toMatchObject({ lines: MEMORY_MAX_LINES + 60, loadedLines: MEMORY_MAX_LINES, truncated: true, maxLines: MEMORY_MAX_LINES, maxChars: MEMORY_MAX_CHARS });
  });

  it("cuts on characters even when lines fit, never leaving half a surrogate pair", () => {
    const cap = memoryCapacity("x".repeat(MEMORY_MAX_CHARS + 10));
    expect(cap).toMatchObject({ lines: 1, truncated: true, loadedChars: MEMORY_MAX_CHARS });
    const emoji = memoryCapacity("x".repeat(MEMORY_MAX_CHARS - 1) + "😀");
    expect(emoji.loadedChars).toBe(MEMORY_MAX_CHARS - 1);
  });
});

describe("memoryOverview", () => {
  it("reports an empty index and no files before anything is written, without creating memory/", () => {
    const f = folder();
    const overview = memoryOverview(f);
    expect(overview.index.lines).toBe(0);
    expect(overview.topics).toEqual([]);
    expect(overview.logs).toEqual([]);
    expect(existsSync(join(f.dir, "memory"))).toBe(false);
  });

  it("lists topics and logs separately, markdown only", () => {
    const f = folder();
    writeMemoryDoc(f, "memory/old.md", "old");
    writeFileSync(join(f.dir, "memory", "notes.txt"), "ignored");
    writeFileSync(join(f.dir, "memory", "log", "notes.md"), "ignored");
    writeMemoryDoc(f, "memory/log/2026-09-10.md", "- did a thing");
    writeMemoryDoc(f, "memory/new.md", "newer");
    const overview = memoryOverview(f);
    expect(overview.topics.map((t) => t.path)).toEqual(["memory/new.md", "memory/old.md"]);
    expect(overview.topics[1]).toMatchObject({ name: "old.md", bytes: 3 });
    expect(overview.logs.map((l) => l.path)).toEqual(["memory/log/2026-09-10.md"]);
  });
});

describe("documents", () => {
  it("reads a missing file as empty with the hash of empty", () => {
    const f = folder();
    expect(readMemoryDoc(f, "memory/never.md")).toEqual({ path: "memory/never.md", text: "", hash: hashMemoryText(""), exists: false });
  });

  it("round-trips a topic, creating it on first write, and reports before/after", () => {
    const f = folder();
    const first = writeMemoryDoc(f, "memory/clients.md", "# Clients\n\nAcme pays on time.\n");
    expect(first.before).toBeNull();
    expect(first.hash).toBe(hashMemoryText(first.after));
    const second = writeMemoryDoc(f, "memory/clients.md", "# Clients\n");
    expect(second.before).toBe("# Clients\n\nAcme pays on time.\n");
    expect(readMemoryDoc(f, "memory/clients.md").text).toBe("# Clients\n");
  });

  it("creates memory/ and memory/log 0700 and writes files 0600", () => {
    const f = folder();
    writeMemoryDoc(f, "memory/log/2026-09-10.md", "- noted\n");
    writeMemoryDoc(f, "memory/x.md", "hi");
    writeMemoryDoc(f, MEMORY_INDEX, "- one\n");
    expect(statSync(join(f.dir, "memory")).mode & 0o777).toBe(0o700);
    expect(statSync(join(f.dir, "memory", "log")).mode & 0o777).toBe(0o700);
    for (const file of ["MEMORY.md", "memory/x.md", "memory/log/2026-09-10.md"]) expect(statSync(join(f.dir, file)).mode & 0o777).toBe(0o600);
  });

  it("redacts secrets before they reach disk and hashes the redacted text", () => {
    const f = folder();
    const key = fakeKey("sk-ant-api03-", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    const result = writeMemoryDoc(f, MEMORY_INDEX, `the key is ${key}\n`);
    const onDisk = readFileSync(join(f.dir, "MEMORY.md"), "utf8");
    expect(onDisk).not.toContain("AAAABBBB");
    expect(onDisk).toContain("«redacted");
    expect(result.hash).toBe(hashMemoryText(onDisk));
  });

  it("refuses a save over a write the caller has not seen, and accepts the current hash", () => {
    const f = folder();
    const opened = writeMemoryDoc(f, MEMORY_INDEX, "- one\n");
    writeFileSync(join(f.dir, "MEMORY.md"), "- one\n- two (bot)\n");
    let caught: MemoryStoreError | null = null;
    try { writeMemoryDoc(f, MEMORY_INDEX, "- one\n- person edit\n", { expectedHash: opened.hash }); } catch (error) { if (error instanceof MemoryStoreError) caught = error; }
    expect(caught?.code).toBe("conflict");
    expect(caught?.currentHash).toBe(hashMemoryText("- one\n- two (bot)\n"));
    expect(readFileSync(join(f.dir, "MEMORY.md"), "utf8")).toBe("- one\n- two (bot)\n");
    expect(writeMemoryDoc(f, MEMORY_INDEX, "- merged\n", { expectedHash: caught!.currentHash }).after).toBe("- merged\n");
  });

  it("accepts the hash of empty as the expectation for a new file", () => {
    const f = folder();
    expect(() => writeMemoryDoc(f, "memory/new.md", "x", { expectedHash: hashMemoryText("") })).not.toThrow();
    expect(() => writeMemoryDoc(f, "memory/new2.md", "x", { expectedHash: "stale" })).toThrow(/changed/);
  });

  it("refuses an oversized write and leaves the file alone", () => {
    const f = folder();
    writeMemoryDoc(f, "memory/big.md", "small");
    let code = "";
    try { writeMemoryDoc(f, "memory/big.md", "x".repeat(MEMORY_FILE_MAX_BYTES + 1)); } catch (error) { if (error instanceof MemoryStoreError) code = error.code; }
    expect(code).toBe("too-large");
    expect(readMemoryDoc(f, "memory/big.md").text).toBe("small");
  });

  it("deletes a topic or a log but never MEMORY.md", () => {
    const f = folder();
    writeMemoryDoc(f, MEMORY_INDEX, "- stays\n");
    writeMemoryDoc(f, "memory/gone.md", "bye");
    writeMemoryDoc(f, "memory/log/2026-09-09.md", "log");
    expect(deleteMemoryDoc(f, "memory/gone.md")).toEqual({ path: "memory/gone.md", before: "bye" });
    expect(deleteMemoryDoc(f, "memory/log/2026-09-09.md").before).toBe("log");
    expect(memoryOverview(f).topics).toEqual([]);
    expect(memoryOverview(f).logs).toEqual([]);
    expect(() => deleteMemoryDoc(f, MEMORY_INDEX)).toThrow(/cannot be deleted/);
    expect(readFileSync(join(f.dir, "MEMORY.md"), "utf8")).toBe("- stays\n");
    expect(deleteMemoryDoc(f, "memory/gone.md")).toEqual({ path: "memory/gone.md", before: null });
  });
});
