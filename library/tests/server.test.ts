import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { LibraryIndex } from "../contract";

const instances: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => {
  await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose()));
  vi.unstubAllGlobals();
});

const HEAD_AT = Date.UTC(2026, 10, 27, 9, 30);

interface Setup {
  /** Paths as the machine lists them, relative to the storage parent, per host. */
  listings?: Record<string, { paths: string[]; truncated?: boolean }>;
  perThread?: Record<string, string[]>;
  offline?: string[];
  bots?: unknown | Error;
  roots?: Record<string, string | Error>;
}

async function setup({ listings = {}, perThread = {}, offline: initiallyOffline = [], bots, roots = {} }: Setup = {}) {
  const offline = [...initiallyOffline];
  const threads = [
    makeThreadResponse({ id: "t1", projectId: "p1", title: "Settings audit" }),
    makeThreadResponse({ id: "t2", projectId: "p2", title: "Release notes" }),
    makeThreadResponse({ id: "t3", projectId: "p1", title: "On the other machine" }),
  ];
  const locationOf = (threadId: string) => {
    const found = roots[threadId];
    if (found instanceof Error) throw found;
    if (found) return { hostId: "h1", storageRootPath: found };
    return { hostId: threadId === "t3" ? "h2" : "h1", storageRootPath: `/${threadId === "t3" ? "h2" : "h1"}/storage/${threadId}` };
  };
  const listCalls: { hostId: string; includeFiles: boolean }[] = [];
  const host = createFakePluginHost({
    pluginId: "library",
    sdk: {
      threads: {
        list: async ({ offset = 0 } = {}) => (offset === 0 ? threads : []),
        storageLocation: async ({ threadId }) => locationOf(threadId),
        storageFiles: async ({ threadId }) => ({ files: (perThread[threadId] ?? []).map((path) => ({ path })) }),
      },
      hosts: { list: async () => ["h1", "h2"].map((id) => ({ id, name: `Machine ${id}`, status: offline.includes(id) ? "disconnected" : "connected" })) },
      projects: { list: async () => [{ id: "p1", name: "Orion" }, { id: "p2", name: "Lyra" }] },
      files: {
        listPaths: async ({ hostId = "", includeFiles }) => {
          listCalls.push({ hostId, includeFiles: includeFiles !== false });
          const listing = listings[hostId] ?? { paths: [] };
          const paths = includeFiles === false ? listing.paths.filter((path) => !path.includes(".")) : listing.paths;
          return { paths: paths.map((path) => ({ path })), truncated: listing.truncated === true && includeFiles !== false };
        },
      },
      plugins: { callRpc: async () => { if (bots instanceof Error) throw bots; if (bots === undefined) throw new Error("no such plugin"); return bots; } },
    },
  } as Parameters<typeof createFakePluginHost>[0]);
  instances.push(host);
  vi.stubGlobal("fetch", async (url: string) => new Response(null, {
    status: 200,
    headers: { "content-length": url.endsWith(".png") ? "9000" : "120", "last-modified": new Date(HEAD_AT).toUTCString(), "content-type": url.endsWith(".png") ? "image/png" : "text/markdown" },
  }));
  await plugin(host.bb);
  const index = async (): Promise<LibraryIndex> => (await host.harness.behavior.callRpc("library_index", { refresh: true })) as LibraryIndex;
  const settled = async () => {
    await index();
    await vi.waitFor(async () => { const current = await host.harness.behavior.callRpc("library_index", {}) as LibraryIndex; expect(current.scanning).toBe(false); });
    return (await host.harness.behavior.callRpc("library_index", {})) as LibraryIndex;
  };
  return { host, settled, listCalls, offline };
}

const botAnswer = {
  bots: [{ id: "b1", name: "Atlas", role: "Research", avatar: { color: "#168b75" } }],
  threadBindings: [{ threadId: "t1", botId: "b1" }, { threadId: "t2", botId: "b1" }],
  detachedThreadIds: ["t2"],
};

describe("the library index", () => {
  it("lists what agents wrote across threads and machines, with sizes and dates from the machine", async () => {
    const { settled, listCalls } = await setup({
      listings: { h1: { paths: ["t1/audit.md", "t1/shots/home.png", "t1/.cache/tmp.bin", "t2/notes.md", "stranger/file.md"] }, h2: { paths: ["t3/far.md"] } },
      bots: botAnswer,
    });
    const index = await settled();
    expect(index.files.map((file) => file.id).sort()).toEqual(["t1/audit.md", "t1/shots/home.png", "t2/notes.md", "t3/far.md"]);
    expect(index.files.find((file) => file.id === "t1/shots/home.png")).toMatchObject({ name: "home.png", size: 9000, modifiedAt: HEAD_AT, mimeType: "image/png" });
    expect(index.threads.map((thread) => [thread.id, thread.fileCount, thread.botId])).toEqual(expect.arrayContaining([["t1", 2, "b1"], ["t2", 1, null], ["t3", 1, null]]));
    expect(index.projects.map((project) => project.id).sort()).toEqual(["p1", "p2"]);
    expect(index.bots).toEqual([{ id: "b1", name: "Atlas", role: "Research", color: "#168b75" }]);
    // One listing per machine, not one per thread.
    expect(listCalls).toEqual([{ hostId: "h1", includeFiles: true }, { hostId: "h2", includeFiles: true }]);
  });

  it("groups by project only when the bots plugin is missing, and still lists every file", async () => {
    const { settled } = await setup({ listings: { h1: { paths: ["t1/audit.md"] } }, bots: new Error("not installed") });
    const index = await settled();
    expect(index.files).toHaveLength(1);
    expect(index.bots).toEqual([]);
    expect(index.threads[0]?.botId).toBeNull();
  });

  it("keeps old files and says so when a machine is offline", async () => {
    const { settled, offline } = await setup({ listings: { h1: { paths: ["t1/audit.md"] }, h2: { paths: ["t3/far.md"] } } });
    expect((await settled()).files.map((file) => file.id).sort()).toEqual(["t1/audit.md", "t3/far.md"]);
    offline.push("h2");
    const index = await settled();
    expect(index.warnings).toEqual(["Machine h2 is offline, so its files may be out of date."]);
    expect(index.files.map((file) => file.id).sort()).toEqual(["t1/audit.md", "t3/far.md"]);
  });

  it("falls back to reading each thread when one listing cannot carry the whole machine", async () => {
    const { settled, listCalls } = await setup({
      listings: { h1: { paths: ["t1", "t2"], truncated: true } },
      perThread: { t1: ["audit.md", "deep/er/plan.md"], t2: [] },
    });
    const index = await settled();
    expect(index.files.map((file) => file.id).sort()).toEqual(["t1/audit.md", "t1/deep/er/plan.md"]);
    expect(listCalls.filter((call) => call.hostId === "h1").map((call) => call.includeFiles)).toEqual([true, false]);
  });

  it("skips a thread that never attached an environment instead of failing the scan", async () => {
    const { settled } = await setup({ listings: { h1: { paths: ["t1/audit.md"] } }, roots: { t2: new Error("thread has no environment") } });
    const index = await settled();
    expect(index.files.map((file) => file.id)).toEqual(["t1/audit.md"]);
    expect(index.warnings).toEqual([]);
  });
});

describe("the path of a file", () => {
  it("gives the absolute path on its machine, and refuses unknown threads and traversal", async () => {
    const { host, settled } = await setup({ listings: { h1: { paths: ["t1/audit.md"] } } });
    await settled();
    const call = (path: string, threadId = "t1") => host.harness.behavior.callRpc("library_path", { threadId, path });
    await expect(call("audit.md")).resolves.toEqual({ path: "/h1/storage/t1/audit.md", hostId: "h1" });
    await expect(call("../t2/notes.md")).rejects.toThrow(/no longer in the library/);
    await expect(call("audit.md", "unknown")).rejects.toThrow(/no longer in the library/);
  });
});
