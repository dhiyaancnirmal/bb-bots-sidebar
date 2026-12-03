import { describe, expect, it } from "vitest";
import type { HarnessLink } from "../contract";
import { conversationSegments, earlierSegments, isBotRoot, segmentDivider } from "../lib/segments";

const seg = (id: string, createdAt: number, patch: { parentThreadId?: string | null; providerId?: string; title?: string; titleFallback?: string | null } = {}) =>
  ({ id, createdAt, parentThreadId: null, providerId: "claude-code", title: id, ...patch });
const link = (sourceThreadId: string, threadId: string, patch: Partial<HarnessLink> = {}): HarnessLink =>
  ({ sourceThreadId, threadId, fromProviderId: "claude-code", providerId: "codex", fromModel: "a", model: "b", switchedAt: 500, reason: "manual", ...patch });

describe("conversation segments", () => {
  const owners = new Map([["a", "bot"], ["b", "bot"], ["c", "bot"], ["child", "bot"], ["sub", "other"]]);
  const ownerOf = (id: string) => owners.get(id);

  it("are the bot's threads not below another of its threads, oldest first, ties by id", () => {
    const threads = [seg("c", 30), seg("child", 40, { parentThreadId: "a" }), seg("a", 10), seg("b", 10), seg("orphan", 5, { parentThreadId: "gone" })];
    expect(conversationSegments(threads, ownerOf, "bot").map((t) => t.id)).toEqual(["orphan", "a", "b", "c"]);
    expect(isBotRoot(seg("x", 1, { parentThreadId: "sub" }), ownerOf, "bot")).toBe(true);
    expect(isBotRoot(seg("x", 1, { parentThreadId: "a" }), ownerOf, "bot")).toBe(false);
  });

  it("after the cutover grow only by harness switches out of a segment; history from before it stays whole", () => {
    const own = new Map(["old1", "old2", "first", "owned", "switched", "handoff", "fromSide"].map((id) => [id, "bot"]));
    const of = (id: string) => own.get(id);
    const since = 100;
    const links = [link("old2", "switched"), link("handoff", "fromSide")];
    // Before the cutover every root is history; after it the owner default and a BB handoff stand alone,
    // a switch out of the conversation extends it, and a switch out of a side thread does not.
    const migrated = [seg("old1", 10), seg("old2", 20), seg("owned", 110), seg("switched", 120), seg("handoff", 130), seg("fromSide", 140)];
    expect(conversationSegments(migrated, of, "bot", { links, since }).map((t) => t.id)).toEqual(["old1", "old2", "switched"]);
    // A bot made after the cutover: its first thread is the conversation.
    const fresh = [seg("first", 110), seg("owned", 120), seg("switched", 130)];
    expect(conversationSegments(fresh, of, "bot", { links: [link("first", "switched")], since }).map((t) => t.id)).toEqual(["first", "switched"]);
    expect(conversationSegments(fresh, of, "bot", { since }).map((t) => t.id)).toEqual(["first"]);
    // No cutover (the offline dry run before deploy): everything is history.
    expect(conversationSegments(fresh, of, "bot").map((t) => t.id)).toEqual(["first", "owned", "switched"]);
  });

  it("label a harness switch with its route and reason", () => {
    expect(segmentDivider(seg("a", 1), seg("b", 2), [link("a", "b")])).toEqual({ kind: "switch", label: "Claude Code → Codex · handoff", reason: "manual", at: 500 });
    expect(segmentDivider(seg("a", 1), seg("b", 2), [link("a", "b", { reason: "usage-limit" })]).label).toBe("Claude Code → Codex · usage limit");
    expect(segmentDivider(seg("a", 1), seg("b", 2), [link("a", "b", { reason: "provider-error" })]).label).toBe("Claude Code → Codex · provider error");
    expect(segmentDivider(seg("a", 1), seg("b", 2), [link("a", "b", { reason: "model-removed" })]).label).toBe("Claude Code → Codex · model unavailable");
  });

  it("label any other boundary (a migrated conversation, a BB handoff) as a new session", () => {
    expect(segmentDivider(seg("a", 1), seg("b", 2))).toEqual({ kind: "continued", label: "Claude Code · new session", reason: null, at: 2 });
    expect(segmentDivider(seg("a", 1), seg("b", 2, { providerId: "codex" })).label).toBe("Claude Code → Codex · new session");
    // A link between other threads does not label this boundary.
    expect(segmentDivider(seg("a", 1), seg("b", 2), [link("a", "c")]).kind).toBe("continued");
  });

  it("list every earlier segment above a thread with the divider after each, and none above the oldest", () => {
    const segments = [seg("a", 1), seg("b", 2, { providerId: "codex" }), seg("c", 3)];
    const links = [link("a", "b"), link("b", "c", { fromProviderId: "codex", providerId: "claude-code", reason: "usage-limit" })];
    expect(earlierSegments(segments, "c", links)).toEqual([
      { threadId: "a", title: "a", divider: { kind: "switch", label: "Claude Code → Codex · handoff", reason: "manual", at: 500 } },
      { threadId: "b", title: "b", divider: { kind: "switch", label: "Codex → Claude Code · usage limit", reason: "usage-limit", at: 500 } },
    ]);
    expect(earlierSegments(segments, "b", links).map((entry) => entry.threadId)).toEqual(["a"]);
    expect(earlierSegments(segments, "a", links)).toEqual([]);
    expect(earlierSegments(segments, "missing", links)).toEqual([]);
  });

  it("folds a native handoff of a segment, but never of a side or unknown thread", () => {
    const own = new Map(["first", "owned", "handoff", "side", "side-handoff", "unknown-handoff"].map((id) => [id, "bot"]));
    const of = (id: string) => own.get(id);
    const since = 100;
    const threads = [
      seg("first", 110), seg("owned", 115), seg("side", 116),
      seg("handoff", 120, { titleFallback: "Continue from @thread:first\n\nkeep going" }),
      seg("side-handoff", 121, { titleFallback: "Continue from @thread:side" }),
      seg("unknown-handoff", 122, { titleFallback: "Continue from @thread:missing" }),
    ];
    expect(conversationSegments(threads, of, "bot", { since }).map((thread) => thread.id)).toEqual(["first", "handoff"]);
  });

  it("folds a native handoff whose segment source is archived out of a live-only list", () => {
    const own = new Map(["first", "handoff"].map((id) => [id, "bot"]));
    const of = (id: string) => own.get(id);
    const live = [seg("old", 90), seg("handoff", 120, { titleFallback: "Continue from @thread:first" })];
    expect(conversationSegments(live, of, "bot", { since: 100 }).map((thread) => thread.id)).toEqual(["old"]);
    expect(conversationSegments(live, of, "bot", { since: 100, archivedSegmentIds: ["first"] }).map((thread) => thread.id)).toEqual(["old", "handoff"]);
  });


  it("folds only the first native handoff out of an already continued source", () => {
    const own = new Map(["first", "handoff-1", "handoff-2"].map((id) => [id, "bot"]));
    const threads = [
      seg("first", 110),
      seg("handoff-1", 120, { titleFallback: "Continue from @thread:first" }),
      seg("handoff-2", 130, { titleFallback: "Continue from @thread:first" }),
    ];
    expect(conversationSegments(threads, (id) => own.get(id), "bot", { since: 100 }).map((thread) => thread.id)).toEqual(["first", "handoff-1"]);
    expect(conversationSegments(threads, (id) => own.get(id), "bot", { since: 100, links: [link("first", "handoff-1")] }).map((thread) => thread.id)).toEqual(["first", "handoff-1"]);
  });

});
