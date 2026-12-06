// Wave 5: shared team files (strict root confinement), the Team board, and the recent-work brief.
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import { rpcContract } from "../contract";
import { botInstructions, DYNAMIC_MAX_CHARS } from "../lib/bot-instructions";
import { MEMORY_MAX_CHARS, MEMORY_MAX_LINES, SOUL_MAX_CHARS, THREAD_NOTE_MAX_CHARS } from "../lib/memory-limit";
import { loadedMemory } from "../lib/memory/notes";
import { renderTopicIndex } from "../lib/memory/topics";
import type { Raise } from "../lib/raises";
import { RECENT_WORK_MAX_CHARS, RECENT_WORK_MAX_LINES, recentWorkBrief, type RecentWorker } from "../lib/recent-work";
import { teamBoard } from "../lib/team-board";
import { createTeamFiles, TEAM_FILES_DIR } from "../lib/team-files";
import { backend } from "./backend-fixture";
import { bot } from "./fixtures";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sha = (text: string) => require("node:crypto").createHash("sha256").update(text).digest("hex") as string;

function files() {
  const dir = mkdtempSync(join(tmpdir(), "team-files-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, root: join(dir, TEAM_FILES_DIR), team: createTeamFiles(join(dir, "data.db")) };
}

describe("team files", () => {
  it("creates, lists, reads, edits with a hash check, and deletes files and empty folders", () => {
    const { team } = files();
    expect(team.list("")).toEqual({ path: "", entries: [], truncated: false });
    team.mkdir("notes");
    const created = team.write("notes/plan.md", "# Plan\n", null);
    expect(created).toMatchObject({ path: "notes/plan.md", text: "# Plan\n", binary: false, hash: sha("# Plan\n") });
    expect(team.list("").entries.map((entry) => [entry.name, entry.kind])).toEqual([["notes", "folder"]]);
    expect(() => team.write("notes/plan.md", "again", null)).toThrow(/already has that name/);
    expect(() => team.write("notes/plan.md", "stale", sha("nope"))).toThrow(/changed since you opened it/);
    expect(team.write("notes/plan.md", "# Plan v2\n", created.hash).text).toBe("# Plan v2\n");
    expect(() => team.remove("notes", "folder", null)).toThrow(/Empty the folder/);
    expect(() => team.remove("notes/plan.md", "file", created.hash)).toThrow(/changed since/);
    expect(team.remove("notes/plan.md", "file", sha("# Plan v2\n"))).toEqual({ removed: true });
    expect(team.remove("notes", "folder", null)).toEqual({ removed: true });
  });

  it("rejects traversal, absolute paths, dot-files, control characters and empty segments", () => {
    const { team } = files();
    for (const path of ["..", "../x", "a/../../x", "/etc/passwd", "a//b", ".env", "a/.git", "a\\b", "x\u0000y", "a/", " lead", "trail ", "a/\nb"]) {
      expect(() => team.read(path), JSON.stringify(path)).toThrow(/Not a team file path/);
      expect(() => team.write(path, "x", null), JSON.stringify(path)).toThrow(/Not a team file path/);
    }
  });

  it("never follows a symlink or a hard link out of the root", () => {
    const { dir, root, team } = files();
    team.list("");
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(outside, join(root, "linked"));
    symlinkSync(join(outside, "secret.txt"), join(root, "file-link.txt"));
    linkSync(join(outside, "secret.txt"), join(root, "hard.txt"));
    expect(team.list("").entries.map((entry) => entry.name)).toEqual([]);
    expect(() => team.list("linked")).toThrow(/links/);
    expect(() => team.read("linked/secret.txt")).toThrow(/links/);
    expect(() => team.write("linked/new.txt", "x", null)).toThrow(/links/);
    expect(() => team.read("file-link.txt")).toThrow(/links/);
    expect(() => team.write("file-link.txt", "x", sha("outside"))).toThrow(/links/);
    expect(() => team.read("hard.txt")).toThrow(/hard links/);
    expect(() => team.remove("hard.txt", "file", sha("outside"))).toThrow(/hard links/);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  it("refuses a root that is itself a link", () => {
    const { dir, team } = files();
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, TEAM_FILES_DIR));
    expect(() => team.list("")).toThrow(/link, not a folder/);
  });

  it("is served by the plugin's RPCs, redacting credentials and returning conflicts", async () => {
    const host = await backend(); cleanups.push(() => host.harness.lifecycle.dispose());
    const call = (method: keyof typeof rpcContract, input: unknown) => host.harness.behavior.callRpc(method, input);
    const saved = rpcContract.team_files_write.output.parse(await call("team_files_write", { path: "brief.md", text: "hello\n", expectedHash: null }));
    expect(saved.status).toBe("saved");
    const stale = rpcContract.team_files_write.output.parse(await call("team_files_write", { path: "brief.md", text: "mine\n", expectedHash: sha("old") }));
    expect(stale).toMatchObject({ status: "conflict", file: { text: "hello\n" } });
    const listed = rpcContract.team_files_list.output.parse(await call("team_files_list", { path: "" }));
    expect(listed.entries.map((entry) => entry.path)).toEqual(["brief.md"]);
    await expect(call("team_files_read", { path: "../data.db" })).rejects.toThrow(/Not a team file path/);
  });
});

const raise = (fields: Partial<Raise>): Raise => ({ id: "r1", botId: "bot_a", taskKey: "GRAIL-1", kind: "done", threadId: "t1", summary: "Shipped", proof: "#1", needed: null, outOfScope: null, raisedAt: 1, seenAt: null, clearedAt: null, notifiedAt: null, reviewedAt: null, reviewOutcome: null, reviewNote: null, ...fields });
const day = (iso: string) => new Date(`${iso}T12:00:00`).getTime();

describe("team board", () => {
  it("speaks one calm vocabulary, needs-you first, and drops closed work older than a week", () => {
    const now = day("2026-12-06");
    const { items } = teamBoard({
      now, leadBot: (threadId) => threadId === "lead" ? "bot_a" : null,
      workers: [
        { taskId: "a", threadId: "w1", taskKey: "GRAIL-1", stage: "working", ticks: 0, reason: "", prNumber: null, leadThreadId: "lead", changedAt: now - 10, closedAt: null },
        { taskId: "b", threadId: "w2", taskKey: "GRAIL-2", stage: "blocked", ticks: 0, reason: "thread in error", prNumber: 12, leadThreadId: null, changedAt: now - 20, closedAt: null },
        { taskId: "c", threadId: "w3", taskKey: "GRAIL-3", stage: "done", ticks: 0, reason: "merged", prNumber: 13, leadThreadId: "lead", changedAt: now, closedAt: day("2026-11-20") },
      ],
      raises: [raise({ id: "s", kind: "stuck", taskKey: "GRAIL-4", needed: "a token", raisedAt: now - 5 }), raise({ id: "d", taskKey: "GRAIL-5", raisedAt: now - 1 })],
    });
    expect(items.map((item) => [item.taskKey, item.status, item.label])).toEqual([
      ["GRAIL-4", "needs-you", "Stuck"], ["GRAIL-2", "needs-you", "Blocked"], ["GRAIL-1", "working", "Working"], ["GRAIL-5", "in-review", "Awaiting review"],
    ]);
    expect(items.find((item) => item.taskKey === "GRAIL-1")!.botId).toBe("bot_a");
  });
});

describe("recent-work brief", () => {
  const worker = (fields: Partial<RecentWorker>): RecentWorker => ({ taskKey: "GRAIL-9", stage: "working", reason: "", prNumber: null, changedAt: day("2026-12-05"), closedAt: null, ...fields });

  it("is empty when there is nothing to say, so the prompt stays exactly as it was", () => {
    expect(recentWorkBrief({ raises: [], workers: [], logLines: [], today: "2026-12-06" })).toBe("");
    expect(botInstructions(bot, undefined, { memory: null, topicIndex: "", logDays: [], today: "2026-12-06" }, { recentWork: "" }))
      .toBe(botInstructions(bot, undefined, { memory: null, topicIndex: "", logDays: [], today: "2026-12-06" }));
  });

  it("lists stuck, open workers, awaiting review, landings and log lines with absolute dates only", () => {
    const brief = recentWorkBrief({
      today: "2026-12-06",
      raises: [
        raise({ id: "a", kind: "stuck", taskKey: "GRAIL-1", needed: "the staging token", raisedAt: day("2026-12-04") }),
        raise({ id: "b", taskKey: "GRAIL-2", summary: "Billing page", raisedAt: day("2026-12-05") }),
        raise({ id: "c", taskKey: "GRAIL-3", summary: "Search", reviewedAt: day("2026-12-03"), reviewOutcome: "accepted" }),
        raise({ id: "d", taskKey: "GRAIL-4", summary: "Old", reviewedAt: day("2026-11-01"), reviewOutcome: "accepted" }),
      ],
      workers: [worker({ prNumber: 41, stage: "watching", reason: "checks pending" })],
      logLines: [{ day: "2026-12-06", line: "- 09:10 · from thread t2 · Opened the PR" }],
    });
    expect(brief.split("\n").slice(2)).toEqual([
      '- Stuck GRAIL-1 since 2026-12-04: needs "the staging token"',
      '- Worker on GRAIL-9: checks running (PR #41), "checks pending"',
      '- Done GRAIL-2 on 2026-12-05, awaiting review: "Billing page"',
      '- Landed GRAIL-3 on 2026-12-03: "Search"',
      '- Log 2026-12-06: "09:10 · from thread t2 · Opened the PR"',
    ]);
    expect(brief).not.toMatch(/\bago\b|GRAIL-4/);
  });

  it("is byte-identical for the same rows in any order, and bounded at 350 tokens and 10 lines", () => {
    const raises = Array.from({ length: 40 }, (_, index) => raise({ id: `r${index}`, kind: "stuck", taskKey: `GRAIL-${index}`, needed: "x".repeat(400), raisedAt: day("2026-12-01") + index }));
    const one = recentWorkBrief({ raises, workers: [], logLines: [], today: "2026-12-06" });
    const two = recentWorkBrief({ raises: [...raises].reverse(), workers: [], logLines: [], today: "2026-12-06" });
    expect(one).toBe(two);
    expect(one.length).toBeLessThanOrEqual(RECENT_WORK_MAX_CHARS);
    // The heading and the intro count toward the 10 lines.
    expect(one.split("\n").length).toBeLessThanOrEqual(RECENT_WORK_MAX_LINES);
    expect(one).toMatch(/…and \d+ more/);
  });

  it("comes last, after memory and the conversation note, inside BB's cap at every maximum", () => {
    const largestContext = { id: '"'.repeat(80), name: '"'.repeat(100), role: "unjoined" as const, ownerBotId: '"'.repeat(80), ownerName: '"'.repeat(120) };
    const largestBot = { ...bot, id: "i".repeat(128), name: "n".repeat(120), role: "r".repeat(80), soul: "s".repeat(SOUL_MAX_CHARS), skillIds: ["user:review"] };
    const fullMemory = Array.from({ length: MEMORY_MAX_LINES }, (_, index) => `${String(index).padStart(3, "0")} ${"m".repeat(MEMORY_MAX_CHARS / MEMORY_MAX_LINES - 5)}`).join("\n") + "\n";
    const largestIndex = renderTopicIndex(Array.from({ length: 200 }, (_, index) => ({ name: `${"t".repeat(190)}${index}.md`, header: { title: "T".repeat(160), description: "D".repeat(160), aliases: Array.from({ length: 12 }, () => "a".repeat(40)) } })));
    const brief = recentWorkBrief({ raises: Array.from({ length: 40 }, (_, index) => raise({ id: `r${index}`, kind: "stuck", needed: "x".repeat(400), raisedAt: index })), workers: [], logLines: [], today: "2026-12-06" });
    const note = "n".repeat(THREAD_NOTE_MAX_CHARS);
    const result = botInstructions(largestBot, largestContext, { memory: loadedMemory(fullMemory), topicIndex: largestIndex, logDays: ["2026-12-05"], today: "2026-12-06" }, { threadNote: note, recentWork: brief });
    expect(result.length).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
    // Only the project block has its own cap; nothing after it is cut.
    expect(result.slice(result.indexOf("## Identity (SOUL.md)"))).not.toContain("[Truncated");
    expect(result).toContain(fullMemory);
    expect(result).toContain(note);
    expect(result.endsWith(brief)).toBe(true);
    expect(result.indexOf("## Memory (MEMORY.md)")).toBeLessThan(result.indexOf("## This conversation's note"));
  });

  it("reaches the bot's session from its raises, excluding this conversation's own log lines", async () => {
    const host = await backend(); cleanups.push(() => host.harness.lifecycle.dispose());
    const atlas = await host.create("Atlas");
    host.threads.set(atlas.id, makeThreadResponse({ id: atlas.id, projectId: "project" }));
    host.store.bind(atlas.id, atlas.id);
    host.bb.storage.database().prepare("INSERT INTO bot_raises(id, bot_id, task_key, kind, thread_id, summary, needed, raised_at) VALUES ('r1', ?, 'GRAIL-7', 'stuck', ?, 'tried', 'the deploy key', ?)").run(atlas.id, atlas.id, Date.now());
    await host.harness.behavior.callAgentTool("memory_log", { text: "logged here" }, { threadId: atlas.id, projectId: "project" });
    const config = await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: atlas.id }, project: { id: "project" } }));
    expect(config.instructions).toContain("## Recent work");
    expect(config.instructions).toContain("Stuck GRAIL-7");
    expect(config.instructions).not.toContain("logged here");
    const prompt = rpcContract.thread_bot_prompt.output.parse(await host.harness.behavior.callRpc("thread_bot_prompt", { threadId: atlas.id }));
    // The Info tab's prompt preview shows the same brief.
    expect(prompt.sections[0]!.text.slice(prompt.sections[0]!.text.indexOf("## Recent work"))).toBe(config.instructions!.slice(config.instructions!.indexOf("## Recent work")));
  });
});
