// Wave 5: the Memory panel's RPCs over a real plugin on the SDK fake host, and conversation notes.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import { rpcContract } from "../contract";
import { MEMORY_MAX_LINES, THREAD_NOTE_MAX_CHARS } from "../lib/memory-limit";
import { memoryDate } from "../lib/memory/notes";
import { backend, hash } from "./backend-fixture";
import { fakeKey } from "./fake-keys";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
const EMPTY = hash("");

async function setup() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project" }));
  host.store.bind(bot.id, bot.id);
  const rpc = async <M extends keyof typeof rpcContract>(method: M, input: unknown) => rpcContract[method].output.parse(await host.harness.behavior.callRpc(method, input)) as never;
  const tool = async (name: string, input: unknown, threadId = bot.id) => JSON.parse(await host.harness.behavior.callAgentTool(name, input, { threadId, projectId: "project" }) as string);
  const file = (path: string) => readFileSync(join(host.stateDirectory(bot.id), path), "utf8");
  const exists = (path: string) => existsSync(join(host.stateDirectory(bot.id), path));
  return { host, bot, rpc, tool, file, exists };
}

describe("memory panel", () => {
  it("reports MEMORY.md's budget, topics with their headers, logs newest first, and conversation notes", async () => {
    const { bot, rpc, tool } = await setup();
    await tool("memory_update", { action: "append", text: "Loaded fact" });
    await tool("memory_update", { action: "append", topic: "clients", title: "Clients", description: "Who we bill", text: "Acme" });
    await tool("memory_log", { text: "shipped it" });
    await tool("memory_update", { action: "append", thread: true, text: "This matter is Acme v. Beta" });
    const overview: { index: { lines: number; maxLines: number; truncated: boolean }; topics: { path: string; title: string; description: string }[]; logs: { name: string }[]; threads: { threadId: string }[] } = await rpc("memory_overview", { botId: bot.id });
    expect(overview.index).toMatchObject({ lines: 1, maxLines: MEMORY_MAX_LINES, truncated: false });
    expect(overview.topics).toEqual([expect.objectContaining({ path: "memory/clients.md", title: "Clients", description: "Who we bill" })]);
    expect(overview.logs.map((log) => log.name)).toEqual([`${memoryDate()}.md`]);
    expect(overview.threads).toEqual([expect.objectContaining({ threadId: bot.id, path: `memory/threads/${bot.id}.md` })]);
  });

  it("saves against the hash it read, and returns the bot's newer text as a conflict instead of overwriting it", async () => {
    const { bot, rpc, tool, file } = await setup();
    const read: { hash: string; text: string } = await rpc("memory_file_read", { botId: bot.id, path: "MEMORY.md" });
    expect(read).toMatchObject({ text: "", hash: EMPTY });
    // The bot writes while the person is editing.
    await tool("memory_update", { action: "append", text: "Written by the bot" });
    const stale: { status: string; doc: { text: string; hash: string } } = await rpc("memory_file_write", { botId: bot.id, path: "MEMORY.md", text: "- My draft\n", expectedHash: read.hash });
    expect(stale.status).toBe("conflict");
    expect(stale.doc.text).toContain("Written by the bot");
    expect(file("MEMORY.md")).toContain("Written by the bot");
    // Overwrite with mine: the person saves again against the hash the conflict returned.
    const saved: { status: string; doc: { text: string } } = await rpc("memory_file_write", { botId: bot.id, path: "MEMORY.md", text: "- My draft\n", expectedHash: stale.doc.hash });
    expect(saved).toMatchObject({ status: "saved", doc: { text: "- My draft\n" } });
    expect(file("MEMORY.md")).toBe("- My draft\n");
  });

  it("refuses MEMORY.md past what loads, edits to a work log, deleting MEMORY.md, and paths outside memory", async () => {
    const { bot, rpc, tool } = await setup();
    const tooLong = Array.from({ length: MEMORY_MAX_LINES + 1 }, (_, index) => `- ${index}`).join("\n");
    await expect(rpc("memory_file_write", { botId: bot.id, path: "MEMORY.md", text: tooLong, expectedHash: EMPTY })).rejects.toThrow(/what loads/);
    await tool("memory_log", { text: "a day" });
    const log: { hash: string; editable: boolean } = await rpc("memory_file_read", { botId: bot.id, path: `memory/log/${memoryDate()}.md` });
    expect(log.editable).toBe(false);
    await expect(rpc("memory_file_write", { botId: bot.id, path: `memory/log/${memoryDate()}.md`, text: "rewritten", expectedHash: log.hash })).rejects.toThrow(/Work logs/);
    await expect(rpc("memory_file_delete", { botId: bot.id, path: "MEMORY.md", expectedHash: EMPTY })).rejects.toThrow(/cannot be deleted/);
    for (const path of ["../bot.json", "memory/../../x.md", "memory/threads/../x.md", "SOUL.md", "memory/threads/a/b.md", "memory/threads/.x.md"]) {
      await expect(rpc("memory_file_read", { botId: bot.id, path }), path).rejects.toThrow(/not a memory file/);
    }
  });

  it("creates, edits and deletes a topic; deleting is journaled and undo brings it back", async () => {
    const { bot, rpc, exists } = await setup();
    const created: { status: string; doc: { hash: string } } = await rpc("memory_file_write", { botId: bot.id, path: "memory/plans.md", text: "# Plans\n- Ship\n", expectedHash: EMPTY });
    expect(created.status).toBe("saved");
    const removed: { status: string } = await rpc("memory_file_delete", { botId: bot.id, path: "memory/plans.md", expectedHash: created.doc.hash });
    expect(removed.status).toBe("saved");
    expect(exists("memory/plans.md")).toBe(false);
    const { entries }: { entries: { id: string; kind: string; current: boolean; via: string; actor: string }[] } = await rpc("memory_journal_list", { botId: bot.id, path: "memory/plans.md" });
    expect(entries.map((entry) => [entry.kind, entry.actor, entry.via])).toEqual([["deleted", "person", "editor"], ["created", "person", "editor"]]);
    expect(entries[0]!.current).toBe(true);
    expect(entries[1]!.current).toBe(false);
    await rpc("memory_journal_undo", { botId: bot.id, entryId: entries[0]!.id });
    expect(exists("memory/plans.md")).toBe(true);
    // Undo is itself a row; the delete it undid is no longer current, so it cannot be undone twice.
    const again: { entries: { id: string; via: string; kind: string; current: boolean }[] } = await rpc("memory_journal_list", { botId: bot.id, path: "memory/plans.md" });
    expect(again.entries.map((entry) => [entry.kind, entry.via, entry.current])).toEqual([["created", "undo", true], ["deleted", "editor", false], ["created", "editor", true]]);
    await expect(rpc("memory_journal_undo", { botId: bot.id, entryId: entries[0]!.id })).rejects.toThrow(/changed after this row/);
  });

  it("restores an older version as a new change, checked against the hash the person saw", async () => {
    const { bot, rpc, file } = await setup();
    const first: { doc: { hash: string } } = await rpc("memory_file_write", { botId: bot.id, path: "MEMORY.md", text: "- One\n", expectedHash: EMPTY });
    const second: { doc: { hash: string } } = await rpc("memory_file_write", { botId: bot.id, path: "MEMORY.md", text: "- Two\n", expectedHash: first.doc.hash });
    const { entries, liveHashes }: { entries: { id: string; restorable: boolean; current: boolean }[]; liveHashes: Record<string, string | null> } = await rpc("memory_journal_list", { botId: bot.id, path: "MEMORY.md" });
    const older = entries[1]!;
    expect(older).toMatchObject({ restorable: true, current: false });
    expect(liveHashes["MEMORY.md"]).toBe(second.doc.hash);
    const stale: { status: string } = await rpc("memory_journal_restore", { botId: bot.id, entryId: older.id, expectedHash: first.doc.hash });
    expect(stale.status).toBe("conflict");
    expect(file("MEMORY.md")).toBe("- Two\n");
    const restored: { status: string } = await rpc("memory_journal_restore", { botId: bot.id, entryId: older.id, expectedHash: liveHashes["MEMORY.md"] });
    expect(restored.status).toBe("saved");
    expect(file("MEMORY.md")).toBe("- One\n");
    const after: { entries: { via: string }[] } = await rpc("memory_journal_list", { botId: bot.id, path: "MEMORY.md", limit: 1 });
    expect(after.entries[0]!.via).toBe("restore");
  });

  it("keeps a redacted version out of restore and undo", async () => {
    const { bot, rpc } = await setup();
    const secret: { doc: { hash: string } } = await rpc("memory_file_write", { botId: bot.id, path: "memory/keys.md", text: `token ${fakeKey("sk-proj-", "abcdefghijklmnopqrstuvwxyz")}\n`, expectedHash: EMPTY });
    await rpc("memory_file_write", { botId: bot.id, path: "memory/keys.md", text: "clean\n", expectedHash: secret.doc.hash });
    const { entries }: { entries: { canRevert: boolean; restorable: boolean; revertUnavailableReason?: string }[] } = await rpc("memory_journal_list", { botId: bot.id, path: "memory/keys.md" });
    expect(entries[0]).toMatchObject({ canRevert: true });
    // The saved file was redacted on the way in, so its kept text is exact; what was typed is never on disk.
    expect(JSON.stringify(entries)).not.toContain(fakeKey("sk-proj-", "abcdefghijklmnopqrstuvwxyz"));
    expect(entries.every((entry) => entry.restorable)).toBe(true);
  });

  it("refuses a bot that does not exist", async () => {
    const { rpc } = await setup();
    await expect(rpc("memory_overview", { botId: "bot_missing" })).rejects.toThrow(/no longer exists/);
  });
});

describe("conversation notes", () => {
  it("load only into their own conversation, and are capped", async () => {
    const { host, bot, rpc, tool } = await setup();
    const other = "thread-other";
    host.threads.set(other, makeThreadResponse({ id: other, projectId: "project" }));
    host.store.bind(other, bot.id);
    await tool("memory_update", { action: "append", thread: true, text: "Only in the first conversation" });
    await rpc("memory_file_write", { botId: bot.id, path: `memory/threads/${other}.md`, text: "- Only in the other conversation\n", expectedHash: EMPTY });
    const here = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: bot.id }, project: { id: "project" } }));
    expect(here.instructions).toContain("## This conversation's note");
    expect(here.instructions).toContain("Only in the first conversation");
    expect(here.instructions).not.toContain("Only in the other conversation");
    // Search never reaches a conversation's note.
    expect((await tool("memory_search", { query: "other conversation" })).hits).toEqual([]);
    await expect(tool("memory_update", { action: "append", thread: true, text: "x".repeat(900) })).resolves.toBeTruthy();
    await expect(tool("memory_update", { action: "append", thread: true, text: "y".repeat(900) })).rejects.toThrow(/over what loads/);
    expect((await tool("memory_read", { thread: true })).text.length).toBeLessThanOrEqual(THREAD_NOTE_MAX_CHARS);
    await expect(rpc("memory_file_write", { botId: bot.id, path: `memory/threads/${other}.md`, text: "z".repeat(THREAD_NOTE_MAX_CHARS + 1), expectedHash: EMPTY })).rejects.toThrow(/over what loads/);
  });

  it("are deleted with their thread, journal rows included, and leave other notes alone", async () => {
    const { host, bot, rpc, tool, exists } = await setup();
    const other = "thread-other";
    host.threads.set(other, makeThreadResponse({ id: other, projectId: "project" }));
    await tool("memory_update", { action: "append", thread: true, text: "Gone with the thread" });
    await rpc("memory_file_write", { botId: bot.id, path: `memory/threads/${other}.md`, text: "- Stays\n", expectedHash: EMPTY });
    const { errors } = await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: { ...host.threads.get(bot.id)!, deletedAt: Date.now() } });
    expect(errors).toEqual([]);
    expect(exists(`memory/threads/${bot.id}.md`)).toBe(false);
    expect(exists(`memory/threads/${other}.md`)).toBe(true);
    expect(host.store.memoryJournal.list(bot.id, 100).filter((row) => row.path === `memory/threads/${bot.id}.md`)).toEqual([]);
    expect(host.store.memoryJournal.list(bot.id, 100).some((row) => row.path === `memory/threads/${other}.md`)).toBe(true);
  });

  it("never write through a threads folder that links out of the bot's folder", async () => {
    const { host, bot, tool } = await setup();
    const outside = join(tmpdir(), `bots-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    try {
      await tool("memory_update", { action: "append", text: "make memory/ exist" });
      symlinkSync(outside, join(host.stateDirectory(bot.id), "memory", "threads"));
      await expect(tool("memory_update", { action: "append", thread: true, text: "escape" })).rejects.toThrow(/link|escapes/);
      writeFileSync(join(outside, "probe"), "");
      expect(existsSync(join(outside, `${bot.id}.md`))).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});
