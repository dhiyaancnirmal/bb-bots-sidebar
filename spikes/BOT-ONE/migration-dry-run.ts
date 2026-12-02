/**
 * Offline migration dry run for one-conversation-per-bot. Reads a COPY of the plugin's
 * data.db and a read-only thread export, then prints what `bb bots segments` will show:
 * per bot, the conversation (newest root) and its earlier segments in time order.
 * It opens the database read-only and writes nothing anywhere.
 *
 *   sqlite3 copy-of-data.db: needs tables bots, bot_threads, harness_switches
 *   bb thread list --json --include-archived --include-hidden > threads.json   (on the live server, read-only)
 *   npx rolldown spikes/BOT-ONE/migration-dry-run.ts --platform node --format esm -o /dev/shm/$USER/dry-run.mjs
 *   node /dev/shm/$USER/dry-run.mjs <copy-of-data.db> <threads.json> [--json]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { HarnessLink } from "../../contract";
import { formatSegmentListing, segmentListing, type SegmentListingBot } from "../../lib/segments";

const [dbPath, threadsPath, flag] = process.argv.slice(2);
if (!dbPath || !threadsPath) { console.error("usage: dry-run.mjs <copy-of-data.db> <threads.json> [--json]"); process.exit(2); }

const query = <T>(sql: string): T[] => {
  const out = execFileSync("sqlite3", ["-readonly", "-json", dbPath, sql], { encoding: "utf8" }).trim();
  return out ? JSON.parse(out) as T[] : [];
};
const bots = query<{ id: string; data: string }>("SELECT id, data FROM bots ORDER BY rowid")
  .map((row) => ({ id: row.id, name: String((JSON.parse(row.data) as { name?: unknown }).name ?? row.id) }));
const bindings = query<{ threadId: string; botId: string }>("SELECT thread_id AS threadId, bot_id AS botId FROM bot_threads");
const links = query<HarnessLink>("SELECT thread_id AS threadId, source_thread_id AS sourceThreadId, from_provider_id AS fromProviderId, provider_id AS providerId, from_model AS fromModel, model, switched_at AS switchedAt, reason FROM harness_switches ORDER BY rowid");

type ExportedThread = { id: string; parentThreadId: string | null; createdAt: number; providerId: string | null; title: string | null; archivedAt: number | null };
const threads = new Map((JSON.parse(readFileSync(threadsPath, "utf8")) as ExportedThread[]).map((thread) => [thread.id, thread]));

const listing: SegmentListingBot[] = bots.map((bot) => {
  const own = bindings.filter((entry) => entry.botId === bot.id).flatMap((entry) => threads.get(entry.threadId) ?? []);
  // No segments_since: every bound thread is history, as on the first start after deploy.
  const segments = segmentListing(own, bot.id, { links });
  return { id: bot.id, name: bot.name, conversationThreadId: segments.at(-1)?.threadId ?? null, segments };
});
const missing = bindings.filter((entry) => !threads.has(entry.threadId)).length;

if (flag === "--json") console.log(JSON.stringify({ bots: listing, bindingsWithoutThread: missing, writes: 0 }));
else console.log(`${formatSegmentListing(listing)}\n${missing} bound thread(s) are not in the export (deleted, or the export was partial); they are left out.`);
