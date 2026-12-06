import { describe, expect, it } from "vitest";
import { conversationOwners, subagentAnchors } from "../lib/conversations";
import { thread } from "./fixtures";

const rows = () => Array.from({ length: 10 }, (_, i) => thread(String(i), 100 - i));
const ids = (threads: ReturnType<typeof rows>) => threads.map((thread) => thread.id);

describe("explicit conversation ownership", () => {
  it("owns bound threads and forks of them; a parent never passes its bot to a child", () => {
    const owners = conversationOwners([
      thread("root", 1), thread("child", 2, { parentThreadId: "root", projectId: "other-project" }),
      thread("override", 3, { parentThreadId: "child" }), thread("grandchild", 4, { parentThreadId: "override" }),
      thread("fork", 5, { parentThreadId: "root", sourceThreadId: "root" }), thread("unassigned", 6),
    ], [{ threadId: "root", botId: "one" }, { threadId: "override", botId: "two" }]);
    expect([...owners]).toEqual([["root", "one"], ["override", "two"], ["fork", "one"]]);
  });
  it("continues a fork from a known source binding even when the source is not loaded", () => {
    expect(conversationOwners([thread("fork", 1, { sourceThreadId: "missing" })], [{ threadId: "missing", botId: "one" }]).get("fork")).toBe("one");
    expect(conversationOwners([thread("child", 1, { parentThreadId: "missing" })], [{ threadId: "missing", botId: "one" }]).get("child")).toBeUndefined();
  });
  it("anchors each subagent to its nearest bot conversation, stopping at No bot", () => {
    const threads = [
      thread("root", 1), thread("child", 2, { parentThreadId: "root" }), thread("grandchild", 3, { parentThreadId: "child" }),
      thread("detached", 4, { parentThreadId: "root" }), thread("below-detached", 5, { parentThreadId: "detached" }), thread("chat", 6),
    ];
    const detached = new Set(["detached"]);
    const owners = conversationOwners(threads, [{ threadId: "root", botId: "one" }], detached);
    expect([...subagentAnchors(threads, owners, detached)]).toEqual([
      ["child", { botId: "one", conversationId: "root" }], ["grandchild", { botId: "one", conversationId: "root" }],
    ]);
  });
  it("does not infer ownership from a project or loop on malformed parent cycles", () => {
    const owners = conversationOwners([
      thread("one", 1, { parentThreadId: "two" }), thread("two", 1, { parentThreadId: "one" }), thread("unassigned", 1),
    ], []);
    expect(owners.size).toBe(0);
  });
});

