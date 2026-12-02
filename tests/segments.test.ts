import { describe, expect, it } from "vitest";
import type { HarnessLink } from "../contract";
import { conversationSegments, earlierSegments, isSegment, segmentDivider } from "../lib/segments";

const seg = (id: string, createdAt: number, patch: { parentThreadId?: string | null; providerId?: string; title?: string } = {}) =>
  ({ id, createdAt, parentThreadId: null, providerId: "claude-code", title: id, ...patch });
const link = (sourceThreadId: string, threadId: string, patch: Partial<HarnessLink> = {}): HarnessLink =>
  ({ sourceThreadId, threadId, fromProviderId: "claude-code", providerId: "codex", fromModel: "a", model: "b", switchedAt: 500, reason: "manual", ...patch });

describe("conversation segments", () => {
  const owners = new Map([["a", "bot"], ["b", "bot"], ["c", "bot"], ["child", "bot"], ["sub", "other"]]);
  const ownerOf = (id: string) => owners.get(id);

  it("are the bot's threads not below another of its threads, oldest first, ties by id", () => {
    const threads = [seg("c", 30), seg("child", 40, { parentThreadId: "a" }), seg("a", 10), seg("b", 10), seg("orphan", 5, { parentThreadId: "gone" })];
    expect(conversationSegments(threads, ownerOf, "bot").map((t) => t.id)).toEqual(["orphan", "a", "b", "c"]);
    expect(isSegment(seg("x", 1, { parentThreadId: "sub" }), ownerOf, "bot")).toBe(true);
    expect(isSegment(seg("x", 1, { parentThreadId: "a" }), ownerOf, "bot")).toBe(false);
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
});
