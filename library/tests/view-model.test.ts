import { describe, expect, it } from "vitest";
import type { LibraryBot, LibraryProject, LibraryThread } from "../contract";
import { fileTypeOf } from "../lib/classify";
import { buildTree, cardThreads, countFiles, scopeFiles } from "../lib/locations";
import { fileTypeCounts, groupFilesByDay, queryFiles, type ViewFile } from "../lib/query";

const NOW = new Date(2026, 10, 28, 15, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const thread = (id: string, over: Partial<LibraryThread> = {}): LibraryThread => ({
  id, title: `Thread ${id}`, projectId: "p1", botId: null, hostId: "h", archived: false, updatedAt: 0, fileCount: 0, ...over,
});
const file = (threadId: string, path: string, over: Partial<ViewFile> = {}): ViewFile => ({
  id: `${threadId}/${path}`, threadId, threadTitle: `Thread ${threadId}`, path, name: path.split("/").at(-1)!, size: 1, mimeType: null,
  createdAt: NOW.getTime() - HOUR, ...over,
});

const bots: LibraryBot[] = [{ id: "b1", name: "Atlas", role: "", color: "#168b75" }, { id: "b2", name: "Quiet", role: "", color: "#8b1675" }];
const projects: LibraryProject[] = [{ id: "p1", name: "Orion" }, { id: "p2", name: "Lyra" }, { id: "p3", name: "Empty" }];
const threads = [
  thread("t1", { botId: "b1" }),
  thread("t2", { botId: "b1", projectId: "p2" }),
  thread("t3", { projectId: "p2" }),
  thread("t4", { projectId: "p3" }), // no files at all
];
const files = [
  file("t1", "plan.md", { createdAt: NOW.getTime() - HOUR }),
  file("t1", "shots/home.png", { createdAt: NOW.getTime() - 2 * HOUR, size: 900 }),
  file("t2", "notes.txt", { createdAt: NOW.getTime() - 20 * DAY }),
  file("t3", "data.csv", { createdAt: NOW.getTime() - 2 * DAY, size: 50 }),
];

describe("what the folder tree shows", () => {
  it("lists only bots and projects that hold files, with threads and counts, newest activity first", () => {
    const tree = buildTree(threads, bots, projects, files);
    expect(tree.bots.map((entry) => [entry.item.id, entry.count, entry.threads.map((t) => t.thread.id)])).toEqual([["b1", 3, ["t1", "t2"]]]);
    expect(tree.projects.map((entry) => [entry.item.id, entry.count])).toEqual([["p1", 2], ["p2", 2]]);
  });

  it("scopes files to a bot, a project or one thread, and 'recent' to the last week", () => {
    const at = (location: Parameters<typeof scopeFiles>[0]) => scopeFiles(location, files, threads, NOW).map((entry) => entry.path).sort();
    expect(at({ kind: "bot", botId: "b1" })).toEqual(["notes.txt", "plan.md", "shots/home.png"]);
    expect(at({ kind: "project", projectId: "p2" })).toEqual(["data.csv", "notes.txt"]);
    expect(at({ kind: "thread", threadId: "t3", via: "project" })).toEqual(["data.csv"]);
    expect(at({ kind: "recent" })).toEqual(["data.csv", "plan.md", "shots/home.png"]);
    expect(countFiles(files, threads, NOW)).toMatchObject({ all: 4, recent: 3 });
  });

  it("shows a bot's or project's threads as cards, and the twelve most recently active at the top level", () => {
    const tree = buildTree(threads, bots, projects, files);
    expect(cardThreads({ kind: "bot", botId: "b1" }, tree, threads, files).map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(cardThreads({ kind: "all" }, tree, threads, files).map((t) => t.id)).toEqual(["t1", "t3", "t2"]);
    expect(cardThreads({ kind: "thread", threadId: "t1", via: "bot" }, tree, threads, files)).toEqual([]);
  });
});

describe("searching, sorting and grouping files", () => {
  it("matches the path or the thread title, case-insensitively, and filters by type", () => {
    expect(queryFiles(files, { search: "HOME", type: "all", sort: "name" }).map((f) => f.path)).toEqual(["shots/home.png"]);
    expect(queryFiles(files, { search: "thread t3", type: "all", sort: "name" }).map((f) => f.path)).toEqual(["data.csv"]);
    expect(queryFiles(files, { search: "", type: "images", sort: "name" }).map((f) => f.path)).toEqual(["shots/home.png"]);
  });

  it("sorts newest, largest (unread sizes last) and by name", () => {
    const withUnknown = [...files, file("t3", "later.bin", { size: null, createdAt: NOW.getTime() - 3 * DAY })];
    const order = (sort: "newest" | "largest" | "name") => queryFiles(withUnknown, { search: "", type: "all", sort }).map((f) => f.name);
    expect(order("newest")).toEqual(["plan.md", "home.png", "data.csv", "later.bin", "notes.txt"]);
    expect(order("largest")).toEqual(["home.png", "data.csv", "notes.txt", "plan.md", "later.bin"]);
    expect(order("name")).toEqual(["data.csv", "home.png", "later.bin", "notes.txt", "plan.md"]);
  });

  it("counts files per type and groups a newest-first list by day", () => {
    expect(fileTypeCounts(files)).toMatchObject({ all: 4, images: 1, documents: 2, spreadsheets: 1 });
    const groups = groupFilesByDay(queryFiles(files, { search: "", type: "all", sort: "newest" }), NOW);
    expect(groups.map((group) => [group.label, group.files.map((f) => f.name)])).toEqual([
      ["Today", ["plan.md", "home.png"]],
      ["Nov 26", ["data.csv"]],
      ["Nov 8", ["notes.txt"]],
    ]);
  });

  it("types a file by its extension, and by its mime type only when the extension says nothing", () => {
    // Servers answer TypeScript (.ts) with video/mp2t.
    expect(fileTypeOf({ name: "bump.ts", mimeType: "video/mp2t" })).toBe("code");
    expect(fileTypeOf({ name: "clip.mp4", mimeType: null })).toBe("media");
    expect(fileTypeOf({ name: "download", mimeType: "image/png" })).toBe("images");
    expect(fileTypeOf({ name: "Makefile", mimeType: null })).toBe("other");
  });
});
