import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

// A bot from before one-conversation-per-bot: twelve top-level conversations in two projects,
// one archived, one with a forked child, plus a subagent of another bot's conversation.
async function migrated() {
  const host = await backend(); hosts.push(host);
  const bot = await host.create("Atlas");
  const other = await host.create("Beryl");
  const roots = Array.from({ length: 12 }, (_, index) => makeThreadResponse({
    id: `root-${String(index).padStart(2, "0")}`, projectId: index % 2 ? "project" : "personal-project", providerId: index < 6 ? "claude-code" : "codex",
    title: `Old conversation ${index}`, createdAt: 1_000 + index * 10, archivedAt: index === 3 ? 5_000 : null,
  }));
  const child = makeThreadResponse({ id: "child", projectId: "project", parentThreadId: "root-05", sourceThreadId: "root-05", createdAt: 1_051 });
  const elsewhere = makeThreadResponse({ id: "elsewhere", projectId: "project", createdAt: 2_000 });
  const adopted = makeThreadResponse({ id: "adopted", projectId: "project", parentThreadId: "elsewhere", createdAt: 2_001 });
  for (const thread of [...roots, child, elsewhere, adopted]) host.threads.set(thread.id, thread);
  for (const thread of [...roots, child]) host.store.bind(thread.id, bot.id);
  host.store.bind(elsewhere.id, other.id);
  host.store.bind(adopted.id, bot.id);
  return { host, bot, other, roots };
}

describe("migrating a bot with several conversations", () => {
  it("lists the newest root as the conversation and every older one as an earlier segment, in time order", async () => {
    const { host, bot, other } = await migrated();
    const result = await host.harness.behavior.runCli(["segments", "--json"]);
    expect(result.exitCode).toBe(0);
    const value = JSON.parse(result.stdout!) as { bots: { id: string; conversationThreadId: string | null; segments: { threadId: string; archived: boolean; dividerAfter: string | null }[] }[]; writes: number };
    const atlas = value.bots.find((entry) => entry.id === bot.id)!;
    // The bot's thread under another bot's conversation counts as a segment of its own; the fork does not.
    expect(atlas.segments.map((segment) => segment.threadId)).toEqual([...Array.from({ length: 12 }, (_, index) => `root-${String(index).padStart(2, "0")}`), "adopted"]);
    expect(atlas.conversationThreadId).toBe("adopted");
    expect(atlas.segments.find((segment) => segment.threadId === "root-03")?.archived).toBe(true);
    expect(atlas.segments[4]!.dividerAfter).toBe("Claude Code · new session");
    expect(atlas.segments[5]!.dividerAfter).toBe("Claude Code → Codex · new session");
    expect(atlas.segments.at(-1)!.dividerAfter).toBeNull();
    expect(value.bots.find((entry) => entry.id === other.id)).toMatchObject({ conversationThreadId: "elsewhere" });
    expect(value.writes).toBe(0);
  });

  it("writes nothing: no binding, link, completion or thread changes", async () => {
    const { host } = await migrated();
    const db = host.bb.storage.database();
    // Every table of the plugin database, row for row.
    const snapshot = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all())]);
    const before = snapshot();
    const threadsBefore = JSON.stringify([...host.threads.values()]);
    const text = await host.harness.behavior.runCli(["segments"]);
    expect(text.stdout).toContain("Read-only: nothing was moved, archived, rebound or written.");
    expect(text.stdout).toMatch(/Atlas \(.+\): 13 segments, conversation adopted/);
    expect(snapshot()).toEqual(before);
    expect(JSON.stringify([...host.threads.values()])).toBe(threadsBefore);
    expect(host.updates).toEqual([]);
    for (const method of ["threads.update", "threads.archive", "threads.spawn", "threads.send"]) expect(host.harness.inspection.sdk.callsTo(method as never)).toHaveLength(0);
  });

  it("opens and messages the newest segment", async () => {
    const { host, bot } = await migrated();
    const listed = JSON.parse((await host.harness.behavior.runCli(["list", "--json"])).stdout!) as { bots: { id: string; mainThreadId: string | null }[] };
    expect(listed.bots.find((entry) => entry.id === bot.id)?.mainThreadId).toBe("adopted");
    const segments = await host.harness.behavior.callRpc("conversation_segments", { threadId: "adopted" }) as { earlier: { threadId: string }[]; newestThreadId: string };
    expect(segments.newestThreadId).toBe("adopted");
    expect(segments.earlier).toHaveLength(12);
  });
});
