import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, decideCompletion, hiddenCompletedIds, isCompleted, normalizeCompletionSettings, type CompletionRecord, type CompletionThread } from "../lib/completion";
import { ownersByThread } from "../lib/completion-server";
import { conversationSegments } from "../lib/segments";

const now = 100 * DAY_MS;
const settings = { autoComplete: true, autoCompleteAfterHours: 24, autoArchive: false, autoArchiveAfterDays: 7 };
function row(id: string, idleHours: number, extra: Partial<CompletionThread> = {}): CompletionThread {
  const at = now - idleHours * HOUR_MS;
  return { id, parentThreadId: null, createdAt: at - HOUR_MS, updatedAt: at, latestAttentionAt: at, pinned: false, busy: false, ...extra };
}
const records = (entries: Array<[string, number | null, number?]>) => new Map<string, CompletionRecord>(entries.map(([threadId, completedAt, reopenedAt]) => [threadId, { threadId, completedAt, reopenedAt: reopenedAt ?? null }]));

describe("auto-complete", () => {
  it("completes bot conversations idle for 24h but never the main conversation", () => {
    const threads = [row("main", 72), row("old", 25), row("fresh", 23)];
    expect(decideCompletion({ threads, records: new Map(), mainId: "main", now, settings }).complete).toEqual(["old"]);
  });

  it("leaves workers on open BB Tasks to the worker board, but still completes workers with no task", () => {
    const threads = [row("main", 1), row("worker", 48), row("parent", 48), row("task-child", 48, { parentThreadId: "parent" }), row("loose", 48)];
    const decision = decideCompletion({ threads, records: new Map(), mainId: "main", now, settings, exempt: new Set(["worker", "task-child"]) });
    // A parent never completes over an exempt child, so the worker stays visible under it.
    expect(decision.complete).toEqual(["loose"]);
    const done = records([["worker", now - 9 * DAY_MS]]);
    expect(decideCompletion({ threads, records: done, mainId: "main", now, settings: { ...settings, autoComplete: false, autoArchive: true }, exempt: new Set(["worker"]) }).archive).toEqual([]);
  });

  it("keeps pinned, working, and waiting conversations", () => {
    const threads = [row("main", 1), row("pinned", 48, { pinned: true }), row("busy", 48, { busy: true })];
    expect(decideCompletion({ threads, records: new Map(), mainId: "main", now, settings }).complete).toEqual([]);
  });

  it("completes a parent only once its whole subtree qualifies", () => {
    const threads = [row("main", 1), row("parent", 48), row("child", 2, { parentThreadId: "parent" }), row("idle-child", 48, { parentThreadId: "parent" })];
    expect(decideCompletion({ threads, records: new Map(), mainId: "main", now, settings }).complete).toEqual(["idle-child"]);
    const later = decideCompletion({ threads: threads.map(t => t.id === "child" ? row("child", 30, { parentThreadId: "parent" }) : t), records: new Map(), mainId: "main", now, settings });
    expect(later.complete.sort()).toEqual(["child", "idle-child", "parent"]);
  });

  it("restarts the idle clock when a conversation is explicitly reopened", () => {
    const threads = [row("main", 1), row("reopened", 48)];
    const reopened = records([["reopened", null, now - 2 * HOUR_MS]]);
    expect(decideCompletion({ threads, records: reopened, mainId: "main", now, settings }).complete).toEqual([]);
  });

  it("does nothing when disabled", () => {
    expect(decideCompletion({ threads: [row("main", 1), row("old", 48)], records: new Map(), mainId: "main", now, settings: { ...settings, autoComplete: false } }).complete).toEqual([]);
  });
});

describe("completion visibility", () => {
  it("reopens on newer attention or live work", () => {
    const record = { threadId: "x", completedAt: now - HOUR_MS, reopenedAt: null };
    expect(isCompleted(record, { latestAttentionAt: now - 2 * HOUR_MS, busy: false })).toBe(true);
    expect(isCompleted(record, { latestAttentionAt: now, busy: false })).toBe(false);
    expect(isCompleted(record, { latestAttentionAt: now - 2 * HOUR_MS, busy: true })).toBe(false);
  });

  it("hides completed trees but keeps ancestors of anything still shown", () => {
    const threads = [row("a", 48), row("a1", 48, { parentThreadId: "a" }), row("b", 48), row("b1", 1, { parentThreadId: "b" })];
    const done = records([["a", now - HOUR_MS], ["a1", now - HOUR_MS], ["b", now - HOUR_MS]]);
    expect([...hiddenCompletedIds(threads, done)].sort()).toEqual(["a", "a1"]);
    expect([...hiddenCompletedIds(threads, done, t => t.id === "a1")].sort()).toEqual([]);
  });

  it("makes the newest segment main, completed or not, and never a child thread", () => {
    const threads = [row("old", 1, { createdAt: now - 30 * HOUR_MS }), row("newest", 48, { createdAt: now - 10 * HOUR_MS }), row("child", 0, { parentThreadId: "old", createdAt: now })];
    const main = (rows: typeof threads) => conversationSegments(rows, (id) => rows.some((thread) => thread.id === id) ? "bot" : null, "bot").at(-1)?.id ?? null;
    expect(main(threads)).toBe("newest");
    expect(main([])).toBeNull();
  });

  it("inherits ownership through the parent chain", () => {
    const owners = ownersByThread([{ id: "root", parentThreadId: null }, { id: "child", parentThreadId: "root" }, { id: "loose", parentThreadId: null }], id => id === "root" ? "bot" : null);
    expect([...owners]).toEqual([["root", "bot"], ["child", "bot"]]);
  });
});

describe("auto-archive", () => {
  const archiveSettings = { ...settings, autoComplete: false, autoArchive: true };
  it("archives top-most fully completed subtrees after the configured days", () => {
    const threads = [row("main", 1), row("parent", 300), row("child", 300, { parentThreadId: "parent" }), row("recent", 30)];
    const done = records([["parent", now - 8 * DAY_MS], ["child", now - 8 * DAY_MS], ["recent", now - DAY_MS]]);
    expect(decideCompletion({ threads, records: done, mainId: "main", now, settings: archiveSettings }).archive).toEqual(["parent"]);
  });

  it("never archives main, pinned, or a subtree with an open child", () => {
    const threads = [row("main", 300), row("pinned", 300, { pinned: true }), row("parent", 300), row("open", 1, { parentThreadId: "parent" })];
    const done = records([["main", now - 9 * DAY_MS], ["pinned", now - 9 * DAY_MS], ["parent", now - 9 * DAY_MS]]);
    expect(decideCompletion({ threads, records: done, mainId: "main", now, settings: archiveSettings }).archive).toEqual([]);
  });

  it("archives as soon as a conversation auto-completes when set to 0 days", () => {
    const threads = [row("main", 1), row("old", 48)];
    const decision = decideCompletion({ threads, records: new Map(), mainId: "main", now, settings: { ...settings, autoArchive: true, autoArchiveAfterDays: 0 } });
    expect(decision).toEqual({ complete: ["old"], archive: ["old"] });
  });

  it("clamps invalid settings to safe defaults", () => {
    expect(normalizeCompletionSettings({ autoCompleteAfterHours: 0, autoArchiveAfterDays: -1, autoArchive: "yes" })).toEqual({ autoComplete: true, autoCompleteAfterHours: 72, autoArchive: false, autoArchiveAfterDays: 7 });
  });
});
