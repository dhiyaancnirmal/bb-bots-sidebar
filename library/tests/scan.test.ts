import { describe, expect, it } from "vitest";
import { encodePath, filesByThread, groupByParent, mapLimit, storageParent, threadDirectories } from "../lib/scan";

describe("reading a machine's thread storage with few listings", () => {
  it("finds the shared parent only when the root ends in the thread id", () => {
    expect(storageParent("/data/thread-storage/thr_a", "thr_a")).toBe("/data/thread-storage");
    expect(storageParent("/data/thread-storage/thr_a/", "thr_a")).toBe("/data/thread-storage");
    expect(storageParent("/thr_a", "thr_a")).toBe("/");
    expect(storageParent("/data/elsewhere", "thr_a")).toBeNull();
    // A different thread whose id merely ends the same way must not match.
    expect(storageParent("/data/thread-storage/xthr_a", "thr_a")).toBeNull();
  });

  it("groups roots per machine and parent, setting aside roots that do not follow the layout", () => {
    const { parents, loose } = groupByParent([
      { threadId: "a", hostId: "h1", root: "/s/a" },
      { threadId: "b", hostId: "h1", root: "/s/b" },
      { threadId: "c", hostId: "h2", root: "/s/c" },
      { threadId: "d", hostId: "h1", root: "/custom/place" },
    ]);
    expect(parents.map((group) => [group.hostId, group.parent, [...group.threadIds]])).toEqual([
      ["h1", "/s", ["a", "b"]],
      ["h2", "/s", ["c"]],
    ]);
    expect(loose.map((entry) => entry.threadId)).toEqual(["d"]);
  });

  it("splits a listing per thread and ignores other directories and bare folder entries", () => {
    const files = filesByThread(["a/x.md", "a/sub/y.png", "b/z.txt", "stranger/q", "a/", "loose-file"], new Set(["a", "b"]));
    expect([...files]).toEqual([["a", ["x.md", "sub/y.png"]], ["b", ["z.txt"]]]);
  });

  it("names the threads that own a directory in a directories-only listing", () => {
    expect(threadDirectories(["a", "a/sub", "stranger", "b/deep/er"], new Set(["a", "b", "c"])).sort()).toEqual(["a", "b"]);
  });

  it("encodes each path segment, so a file called '#1 100%.md' stays one segment", () => {
    expect(encodePath("notes/#1 100%.md")).toBe("notes/%231%20100%25.md");
  });

  it("runs at most the limit of tasks at once and still finishes every item", async () => {
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(item);
      running -= 1;
    });
    expect(peak).toBe(3);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
