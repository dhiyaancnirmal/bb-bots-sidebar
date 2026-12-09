// BOT-117 heal proof. Runs the plugin's real startup (server.ts) against a COPY of the live data.db and the
// live metadata of every bound thread, then reads each bot's conversation through `bb bots list` and
// `bb bots segments`, before and after a second start. Nothing live is written: the copy is copied again into
// a fresh fake-host storage root, and the fake SDK serves the thread rows read-only.
//
//   sqlite3 -readonly <live>/data.db ".backup <scratch>/data.db"
//   for t in $(sqlite3 <scratch>/data.db "select thread_id from bot_threads"); do bb thread show $t --json | jq -c .thread; done > <scratch>/threads.jsonl
//   BOT117_DB=<scratch>/data.db BOT117_THREADS=<scratch>/threads.jsonl BOT117_OUT=<scratch>/proof.json \
//     npx vitest run --config spikes/BOT-117/vitest.config.ts
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../../server";

type Row = ReturnType<typeof makeThreadResponse>;

it("heals every bot's conversation on start, and a second start changes nothing", async () => {
  const db = process.env.BOT117_DB, threadsFile = process.env.BOT117_THREADS, out = process.env.BOT117_OUT;
  if (!db || !threadsFile || !out) throw new Error("set BOT117_DB, BOT117_THREADS and BOT117_OUT");
  process.env.TMPDIR = mkdtempSync(join(tmpdir(), "bot117-proof-"));
  const threads = new Map<string, Row>(readFileSync(threadsFile, "utf8").trim().split("\n").map((line) => {
    const raw = JSON.parse(line) as Row;
    return [raw.id, makeThreadResponse(raw)];
  }));
  const sdk = {
    projects: { list: async () => [], get: async () => { throw new Error("no projects in the proof"); } },
    hosts: { list: async () => [] },
    plugins: { list: async () => ({ plugins: [] }), callRpc: async () => { throw new Error("no other plugins in the proof"); } },
    threads: {
      list: async ({ threadIds, archived = false, includeHidden = false, offset = 0, limit = 100 }: { threadIds?: string[]; archived?: boolean; includeHidden?: boolean; offset?: number; limit?: number }) => [...threads.values()]
        .filter((thread) => (!threadIds || threadIds.includes(thread.id)) && Boolean(thread.archivedAt) === archived && (includeHidden || thread.visibility !== "hidden"))
        .slice(offset, offset + limit),
      get: async ({ threadId }: { threadId: string }) => { const found = threads.get(threadId); if (!found) throw new Error("HTTP 404: Thread not found"); return found; },
      conversationOutline: async () => ({ items: [] }),
      defaultExecutionOptions: async () => ({}),
      experimental_headState: async () => ({ extensionStates: {} }),
      queuedMessages: { list: async () => [] },
      events: { list: async () => [] },
    },
  };
  let host = createFakePluginHost({ pluginId: "bots-sidebar", agentSkillIds: ["bots-sidebar"], sdk: sdk as never });
  const [root] = readdirSync(process.env.TMPDIR).filter((name) => name.startsWith("bb-fake-plugin-host-"));
  cpSync(db, join(process.env.TMPDIR, root!, "data.db"));
  const linkCount = () => (host.bb.storage.database().prepare("SELECT count(*) AS n FROM harness_switches").get() as { n: number }).n;

  async function read(label: string) {
    const run = host.harness.behavior.runCli.bind(host.harness.behavior);
    // Startup heals in the background; read once it has settled (two equal reads in a row).
    let previous = "", list: { bots: { id: string; name: string; mainThreadId: string | null; conversationArchived: boolean }[] } | null = null;
    let segments: { bots: { id: string; conversationThreadId: string | null; segments: { threadId: string; providerId: string | null; archived: boolean }[] }[] } | null = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const listed = await run(["list", "--json"]);
      const segmented = await run(["segments", "--json"]);
      if (listed.exitCode || segmented.exitCode) throw new Error(listed.stderr || segmented.stderr);
      const now = `${listed.stdout}${segmented.stdout}`;
      if (now === previous) { list = JSON.parse(listed.stdout!); segments = JSON.parse(segmented.stdout!); break; }
      previous = now;
    }
    if (!list || !segments) throw new Error("bots never settled");
    const bots = list.bots.map((bot) => {
      const chain = segments!.bots.find((entry) => entry.id === bot.id)!;
      const tail = chain.segments.at(-1);
      return { name: bot.name, list: bot.mainThreadId, listArchived: bot.conversationArchived, segments: chain.conversationThreadId, agree: bot.mainThreadId === chain.conversationThreadId, provider: tail?.providerId ?? null, segmentCount: chain.segments.length };
    });
    return { label, links: linkCount(), bots };
  }

  const before = { label: "live copy, before start", links: null as number | null };
  await plugin(host.bb);
  const first = await read("after first start");
  host = await host.harness.lifecycle.reload(plugin);
  const second = await read("after second start");
  writeFileSync(out, JSON.stringify({ before, first, second }, null, 2));
  expect(first.bots.every((bot) => bot.agree)).toBe(true);
  expect(second.bots).toEqual(first.bots);
  expect(second.links).toBe(first.links);
  await host.harness.lifecycle.dispose();
});
