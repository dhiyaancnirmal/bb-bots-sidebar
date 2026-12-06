import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import type { BotMetadata } from "../contract";
import { memoryMarkerKey } from "../lib/memory/bot-memory";
import { memoryDate } from "../lib/memory/notes";
import { backend, hash } from "./backend-fixture";
import { fakeKey } from "./fake-keys";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
const asJSON = (value: unknown) => JSON.parse(value as string);

async function setup() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas"), other = await host.create("Beryl");
  for (const each of [bot, other]) {
    host.threads.set(each.id, makeThreadResponse({ id: each.id, projectId: "project" }));
    host.store.bind(each.id, each.id);
  }
  const dir = (id = bot.id) => host.stateDirectory(id);
  const file = (path: string, id = bot.id) => readFileSync(join(dir(id), path), "utf8");
  const tool = async (name: string, input: unknown, threadId = bot.id) => asJSON(await host.harness.behavior.callAgentTool(name, input, { threadId, projectId: "project" }));
  const cli = (args: string[], threadId?: string) => host.harness.behavior.runCli(["memory", ...args], threadId ? { threadId } : {});
  /** A refused command: exit 1, and stderr says why. */
  const refused = async (args: string[], threadId?: string) => { const result = await cli(args, threadId); expect(result.exitCode).toBe(1); return result.stderr ?? ""; };
  return { host, bot, other, dir, file, tool, cli, refused };
}
const today = () => memoryDate(new Date());

describe("memory tools", () => {
  it("memory_update appends a dated, sourced entry to MEMORY.md, journals it, and keeps the file 0600", async () => {
    const { bot, file, dir, tool, host } = await setup();
    const result = await tool("memory_update", { action: "append", text: "Dhiyaan prefers short PR titles" });
    expect(result).toMatchObject({ saved: "MEMORY.md", entry: `- ${today()} · from thread ${bot.id} · Dhiyaan prefers short PR titles` });
    expect(file("MEMORY.md")).toBe(`${result.entry}\n`);
    expect(statSync(join(dir(), "MEMORY.md")).mode & 0o777).toBe(0o600);
    const [row] = host.store.memoryJournal.list(bot.id, 5);
    expect(row).toMatchObject({ actor: "bot", via: "memory_update", threadId: bot.id, path: "MEMORY.md", kind: "edited", added: 1 });
  });

  it("memory_update supersedes, replaces and removes entries, and refuses an ambiguous passage", async () => {
    const { file, tool } = await setup();
    await tool("memory_update", { action: "append", text: "Office: Berlin" });
    await tool("memory_update", { action: "supersede", old_text: "Office: Berlin", text: "Office: Lisbon" });
    expect(file("MEMORY.md")).toMatch(/~~Office: Berlin~~ · superseded \d{4}-\d{2}-\d{2}\n.*Office: Lisbon\n$/);
    await tool("memory_update", { action: "replace", old_text: "Office: Lisbon", text: "Office: Porto" });
    expect(file("MEMORY.md")).toContain("Office: Porto");
    await tool("memory_update", { action: "remove", old_text: "Office: Porto" });
    expect(file("MEMORY.md")).not.toContain("Porto");
    await tool("memory_update", { action: "append", text: "Office hours: 9 to 5" });
    const before = file("MEMORY.md");
    await expect(tool("memory_update", { action: "replace", old_text: "Office", text: "x" })).rejects.toThrow();
    expect(file("MEMORY.md")).toBe(before);
  });

  it("memory_update writes a topic, creating it with a header on append, and keeps the archive remove-only", async () => {
    const { file, tool } = await setup();
    const created = await tool("memory_update", { action: "append", topic: "clients", title: "Clients", description: "Who we bill", text: "Acme pays on time" });
    expect(created.saved).toBe("memory/clients.md");
    expect(file("memory/clients.md")).toMatch(/title: Clients[\s\S]*Who we bill[\s\S]*Acme pays on time/);
    await expect(tool("memory_update", { action: "replace", topic: "missing", old_text: "a", text: "b" })).rejects.toThrow(/does not exist yet/);
    await expect(tool("memory_update", { action: "append", topic: "archive", text: "x" })).rejects.toThrow(/only remove/);
    await expect(tool("memory_update", { action: "append", topic: "../SOUL", text: "x" })).rejects.toThrow(/not a topic name/);
  });

  it("memory_read returns MEMORY.md with its topics and log days, a topic, or a day's log", async () => {
    const { tool } = await setup();
    await tool("memory_update", { action: "append", text: "Fact one" });
    await tool("memory_update", { action: "append", topic: "clients", text: "Acme" });
    await tool("memory_log", { text: "Shipped the release" });
    const index = await tool("memory_read", {});
    expect(index).toMatchObject({ path: "MEMORY.md", exists: true, topics: ["memory/clients.md"], logDays: [today()] });
    expect(index.text).toContain("Fact one");
    expect(index.sha256).toBe(hash(index.text));
    expect((await tool("memory_read", { topic: "clients" })).text).toContain("Acme");
    expect((await tool("memory_read", { day: today() })).text).toMatch(/^- \d{2}:\d{2} · from thread \S+ · Shipped the release\n$/);
    expect(await tool("memory_read", { topic: "never" })).toMatchObject({ exists: false, text: "" });
    await expect(tool("memory_read", { day: "yesterday" })).rejects.toThrow(/invalid/);
  });

  it("memory_log appends redacted lines to today's log, never to MEMORY.md", async () => {
    const { file, tool } = await setup();
    const key = fakeKey("sk-ant-api03-", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    await tool("memory_log", { text: "Ran the deploy" });
    await tool("memory_log", { text: `Used ${key} by mistake` });
    const log = file(`memory/log/${today()}.md`);
    expect(log.split("\n").filter(Boolean)).toHaveLength(2);
    expect(log).not.toContain("AAAABBBB");
    expect(log).toContain("«redacted");
    expect(file("MEMORY.md")).toBe("");
  });

  it("memory_search finds lines across MEMORY.md, topics, the archive and logs, for its own bot only", async () => {
    const { tool, other } = await setup();
    await tool("memory_update", { action: "append", text: "The staging host is kestrel" });
    await tool("memory_update", { action: "append", topic: "infra", text: "Kestrel runs Ubuntu" });
    await tool("memory_log", { text: "Rebooted kestrel" });
    await tool("memory_update", { action: "append", text: "kestrel is private to Beryl" }, other.id);
    const found = await tool("memory_search", { query: "KESTREL" });
    expect(found.total).toBe(3);
    expect(found.hits.map((hit: { path: string }) => hit.path)).toEqual(["MEMORY.md", "memory/infra.md", `memory/log/${today()}.md`]);
    expect(JSON.stringify(found)).not.toContain("Beryl");
    await expect(tool("memory_search", { query: "  " })).rejects.toThrow();
  });

  it("lands two concurrent appends from different conversations, neither lost", async () => {
    const { bot, host, file, tool } = await setup();
    host.threads.set("side", makeThreadResponse({ id: "side", projectId: "project" }));
    host.store.bind("side", bot.id);
    await Promise.all([tool("memory_update", { action: "append", text: "From the main conversation" }), tool("memory_update", { action: "append", text: "From the side thread" }, "side")]);
    expect(file("MEMORY.md")).toContain("From the main conversation");
    expect(file("MEMORY.md")).toContain("From the side thread");
  });

  it("refuses an unassigned conversation and never writes another bot's folder", async () => {
    const { host, tool, other, file } = await setup();
    host.threads.set("loose", makeThreadResponse({ id: "loose", projectId: "project" }));
    await expect(tool("memory_update", { action: "append", text: "x" }, "loose")).rejects.toThrow(/not assigned to a bot/);
    expect(file("MEMORY.md", other.id)).toBe("");
  });

  it("refuses to write through a memory/ that links out of the bot's folder", async () => {
    const { tool, dir } = await setup();
    const outside = mkdtempSync(join(tmpdir(), "bots-outside-"));
    try {
      rmSync(join(dir(), "memory"), { recursive: true, force: true });
      symlinkSync(outside, join(dir(), "memory"));
      await expect(tool("memory_update", { action: "append", topic: "leak", text: "x" })).rejects.toThrow();
      await expect(tool("memory_log", { text: "x" })).rejects.toThrow();
      expect(existsSync(join(outside, "leak.md"))).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("offers the memory tools to the bot's own conversation and loads its topics and log days", async () => {
    const { host, bot, tool } = await setup();
    await tool("memory_update", { action: "append", text: "Loaded fact" });
    await tool("memory_update", { action: "append", topic: "clients", title: "Clients", text: "Acme" });
    await tool("memory_log", { text: "did a thing" });
    const configuration = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: bot.id }, project: { id: "project" } }));
    expect(configuration.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["memory_update", "memory_read", "memory_log", "memory_search"]));
    expect(configuration.instructions).toContain("Loaded fact");
    expect(configuration.instructions).toContain("- memory/clients.md — Clients");
    expect(configuration.instructions).toContain(today());
    expect(configuration.instructions).not.toContain("did a thing");
  });
});

describe("the files are the source of truth", () => {
  it("never rewrites MEMORY.md from the database row: a tool write survives bots_list, prepare and a reload", async () => {
    const { host, bot, file, tool } = await setup();
    await tool("memory_update", { action: "append", text: "Written by the tool" });
    const written = file("MEMORY.md");
    expect(host.store.require(bot.id).memory).toBe("");
    const listed = await host.harness.behavior.callRpc("bots_list", null) as { bots: BotMetadata[] };
    expect(listed.bots.find((each) => each.id === bot.id)).toMatchObject({ memory: written, stateHashes: { "MEMORY.md": hash(written) } });
    await host.harness.behavior.callRpc("bot_prepare", { botId: bot.id });
    await host.harness.behavior.callRpc("bot_update", { botId: bot.id, name: "Renamed", role: bot.role, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, soul: bot.soul, expectedUpdatedAt: host.store.require(bot.id).updatedAt, expectedStateHashes: listed.bots.find((each) => each.id === bot.id)!.stateHashes });
    await host.reload();
    await host.harness.behavior.callRpc("bots_list", null);
    expect(file("MEMORY.md")).toBe(written);
  });

  it("shows a MEMORY.md longer than the old 16,384-character row cap whole, and still saves other edits", async () => {
    const { host, bot, file, dir } = await setup();
    const long = Array.from({ length: 400 }, (_, i) => `- note ${i} ${"x".repeat(50)}`).join("\n") + "\n";
    expect(long.length).toBeGreaterThan(16_384);
    writeFileSync(join(dir(), "MEMORY.md"), long);
    const listed = await host.harness.behavior.callRpc("bots_list", null) as { bots: BotMetadata[] };
    const shown = listed.bots.find((each) => each.id === bot.id)!;
    expect(shown.memory).toBe(long);
    const renamed = await host.harness.behavior.callRpc("bot_update", { botId: bot.id, name: "Renamed", role: bot.role, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, soul: bot.soul, expectedUpdatedAt: shown.updatedAt, expectedStateHashes: shown.stateHashes }) as BotMetadata;
    expect(renamed.name).toBe("Renamed");
    expect(file("MEMORY.md")).toBe(long);
  });
});

describe("saving memory with other fields", () => {
  it("refuses a bot_update whose memory cannot be written before saving any other field", async () => {
    const { host, bot, dir, file } = await setup();
    const row = host.store.require(bot.id);
    const listed = await host.harness.behavior.callRpc("bot_prepare", { botId: bot.id }) as BotMetadata;
    // A folder without its ownership marker stays unsafe: prepare's mirror refuses to adopt it.
    rmSync(join(dir(), "bot.json"));
    await expect(host.harness.behavior.callRpc("bot_update", { botId: bot.id, name: "Must not save", role: bot.role, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, soul: "Must not save", memory: "- New memory\n", expectedUpdatedAt: listed.updatedAt, expectedStateHashes: listed.stateHashes })).rejects.toThrow(/not ready or not safe/);
    expect(host.store.require(bot.id)).toMatchObject({ name: row.name, soul: row.soul });
    expect(file("MEMORY.md")).toBe("");
  });

  it("deletes a bot's whole folder, topics and logs included, with its journal and marker", async () => {
    const { host, bot, dir, tool, other } = await setup();
    await tool("memory_update", { action: "append", topic: "clients", text: "Acme" });
    await tool("memory_log", { text: "did a thing" });
    await tool("memory_update", { action: "append", text: "Beryl's own" }, other.id);
    await host.harness.behavior.callRpc("bot_delete", { botId: bot.id });
    expect(existsSync(dir())).toBe(false);
    expect(host.store.memoryJournal.list(bot.id, 10)).toEqual([]);
    expect(host.store.state(memoryMarkerKey(bot.id))).toBeNull();
    expect(host.store.memoryJournal.list(other.id, 10)).toHaveLength(1);
    expect(existsSync(join(dir(other.id), "MEMORY.md"))).toBe(true);
  });
});

describe("migration", () => {
  it("keeps a password on a continuation line out of the stored diff and the --log output", async () => {
    const { host, bot, file, cli, dir } = await setup();
    const secret = "Zq9hunter2Xy";
    host.store.save({ ...host.store.require(bot.id), memory: `- password:\n  ${secret}\n` });
    host.store.deleteState(memoryMarkerKey(bot.id));
    // The pre-BOT-40 mirror exported the row as it was, so the migration's "before" holds the password.
    writeFileSync(join(dir(), "MEMORY.md"), `- password:\n  ${secret}\n`);
    await host.reload();
    expect(file("MEMORY.md")).not.toContain(secret);
    const [row] = host.store.memoryJournal.list(bot.id, 1);
    expect(row).toMatchObject({ via: "migration" });
    expect(row!.diff).not.toContain(secret);
    expect((await cli([bot.id, "--log", "--json"])).stdout).not.toContain(secret);
  });

  it("moves each bot's row memory into MEMORY.md once, journaled, without changing the row; a second start changes nothing", async () => {
    const { host, bot, other, file, dir } = await setup();
    // Two bots as BOT-40 finds them: memory only in the row, the marker absent, and the old export either missing or equal.
    for (const [each, memory] of [[bot, "- Row fact one\n"], [other, "- Row fact two\n"]] as const) {
      host.store.save({ ...host.store.require(each.id), memory });
      host.store.deleteState(memoryMarkerKey(each.id));
    }
    rmSync(join(dir(bot.id), "MEMORY.md"));
    writeFileSync(join(dir(other.id), "MEMORY.md"), "- Row fact two\n");
    const rowsBefore = { bot: host.store.require(bot.id), other: host.store.require(other.id) };
    await host.reload();
    expect(file("MEMORY.md")).toBe("- Row fact one\n");
    expect(file("MEMORY.md", other.id)).toBe("- Row fact two\n");
    expect(host.store.require(bot.id)).toEqual(rowsBefore.bot);
    expect(host.store.require(other.id)).toEqual(rowsBefore.other);
    const [imported] = host.store.memoryJournal.list(bot.id, 1);
    expect(imported).toMatchObject({ actor: "import", via: "migration", canRevert: false });
    // The other bot's file already held its row's text: marked, no write, no row.
    expect(host.store.memoryJournal.list(other.id, 5).filter((row) => row.via === "migration")).toEqual([]);
    const markers = [bot.id, other.id].map((id) => host.store.state(memoryMarkerKey(id)));
    expect(markers.every(Boolean)).toBe(true);
    const journalCount = host.store.memoryJournal.list(bot.id, 100).length + host.store.memoryJournal.list(other.id, 100).length;

    await host.reload();
    expect(file("MEMORY.md")).toBe("- Row fact one\n");
    expect([bot.id, other.id].map((id) => host.store.state(memoryMarkerKey(id)))).toEqual(markers);
    expect(host.store.memoryJournal.list(bot.id, 100).length + host.store.memoryJournal.list(other.id, 100).length).toBe(journalCount);
  });

  it("redacts a secret in row memory on the way into the file, even when the old export already held it, and keeps the row", async () => {
    const { host, bot, file, dir } = await setup();
    const key = fakeKey("sk-ant-api03-", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");
    host.store.save({ ...host.store.require(bot.id), memory: `- The key is ${key}\n` });
    host.store.deleteState(memoryMarkerKey(bot.id));
    // The pre-BOT-40 mirror exported the row as it was.
    writeFileSync(join(dir(), "MEMORY.md"), `- The key is ${key}\n`);
    await host.reload();
    expect(file("MEMORY.md")).toBe(`- The key is «redacted ${key.length} chars»\n`);
    expect(host.store.memoryJournal.list(bot.id, 1)[0]).toMatchObject({ via: "migration", canRevert: false });
    expect(JSON.stringify(host.store.memoryJournal.list(bot.id, 5))).not.toContain("AAAABBBB");
    expect(host.store.require(bot.id).memory).toContain(key);
    const marker = z.object({ rowSha256: z.string(), fileSha256: z.string() }).parse(host.store.state(memoryMarkerKey(bot.id)));
    expect(marker.rowSha256).not.toBe(marker.fileSha256);
  });
});

describe("bb bots memory", () => {
  it("shows MEMORY.md with its size, topics and log days, and one file with --file", async () => {
    const { tool, cli, refused } = await setup();
    await tool("memory_update", { action: "append", text: "Shown fact" });
    await tool("memory_update", { action: "append", topic: "clients", text: "Acme" });
    await tool("memory_log", { text: "logged" });
    const shown = await cli(["Atlas"]);
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toMatch(/Atlas \(bot_[^)]+\) · MEMORY\.md · 1\/200 lines/);
    expect(shown.stdout).toContain("Shown fact");
    expect(shown.stdout).toContain("Topics: memory/clients.md");
    expect(shown.stdout).toContain(`Log days: ${today()}`);
    const topic = JSON.parse((await cli(["Atlas", "--file", "memory/clients.md", "--json"])).stdout!);
    expect(topic).toMatchObject({ path: "memory/clients.md", exists: true });
    expect(topic.text).toContain("Acme");
    expect(await refused(["Atlas", "--file", "../SOUL.md"])).toMatch(/not a memory file/);
  });

  it("lists the journal newest first without the before and after text, and undoes one change", async () => {
    const { tool, cli, refused, file, bot } = await setup();
    await tool("memory_update", { action: "append", text: "First" });
    await tool("memory_update", { action: "append", text: "Second" });
    const log = JSON.parse((await cli([bot.id, "--log", "--json", "--limit", "2"])).stdout!);
    expect(log.entries).toHaveLength(2);
    expect(log.entries[0]).not.toHaveProperty("before");
    expect(log.entries[0]).not.toHaveProperty("after");
    expect(log.entries[0].diff).toContain("+");
    const text = await cli([bot.id, "--log"]);
    expect(text.stdout!.split("\n")[0]).toBe("ENTRY\tWHEN\tWHO\tFILE\tCHANGE\tUNDO");
    expect(await refused([bot.id, "--undo", log.entries[1].id])).toMatch(/changed after this row/);
    const undone = await cli([bot.id, "--undo", log.entries[0].id]);
    expect(undone.stdout).toMatch(/^Undid mem_[0-9a-f]{12} on MEMORY\.md for Atlas/);
    expect(file("MEMORY.md")).toContain("First");
    expect(file("MEMORY.md")).not.toContain("Second");
  });

  it("lets a bot's conversation reach only its own bot's memory", async () => {
    const { cli, refused, bot, other } = await setup();
    expect(await refused([other.id], bot.id)).toMatch(/only its own bot's memory/);
    expect((await cli([bot.id], bot.id)).exitCode).toBe(0);
    expect((await cli([other.id])).exitCode).toBe(0);
  });

  it("rejects mixed or misplaced options", async () => {
    const { refused, bot } = await setup();
    expect(await refused([bot.id, "--log", "--undo", "mem_000000000000"])).toMatch(/one of --file, --log or --undo/);
    expect(await refused([bot.id, "--limit", "5"])).toMatch(/--limit goes with --log/);
    expect(await refused([])).toMatch(/one bot ID or exact name/);
    expect(await refused([bot.id, "--undo", "mem_000000000000"])).toMatch(/no such memory change/);
  });
});
