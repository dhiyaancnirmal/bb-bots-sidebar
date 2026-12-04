// BOT-40 migration proof. Runs the plugin's real startup path for memory (createBotStore, then
// createPrivateBotState(...).prepare for every ready bot, which mirrors and then migrates) against a COPY
// of the live data.db and state/ folder, twice, and prints counts and hashes only: no bot names, ids
// or memory text.
//
//   sqlite3 -readonly <live>/data.db ".backup <scratch>/data.db"; cp -a <live>/state <scratch>/state
//   BOT40_DB=<scratch>/data.db BOT40_STATE=<scratch>/state BOT40_OUT=<scratch>/proof.json \
//     npx vitest run --config spikes/BOT-40/vitest.config.ts
//
// The copies are copied again into a fresh fake-host storage root, so not even the scratch copy is written.
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import { createBotStore } from "../../lib/bot-store";
import { botInstructions, DYNAMIC_MAX_CHARS } from "../../lib/bot-instructions";
import { memoryMarkerKey, type MemoryMarker } from "../../lib/memory/bot-memory";
import { createPrivateBotState } from "../../lib/private-state";

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Every file under state/, by relative path and content hash. */
function folderDigest(root: string): { files: number; sha256: string } {
  const entries: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else entries.push(`${relative(root, path)} ${info.isFile() ? sha(readFileSync(path)) : "non-file"} ${(info.mode & 0o777).toString(8)}`);
    }
  };
  if (existsSync(root)) walk(root);
  return { files: entries.length, sha256: sha(entries.join("\n")) };
}

it("moves every bot's row memory into MEMORY.md, and a second start changes nothing", async () => {
  const db = process.env.BOT40_DB, state = process.env.BOT40_STATE;
  if (!db || !state) throw new Error("set BOT40_DB and BOT40_STATE");
  process.env.TMPDIR = mkdtempSync(join(tmpdir(), "bot40-proof-"));
  const host = createFakePluginHost({ pluginId: "bots-sidebar" });
  const [root] = readdirSync(tmpdir()).filter((name) => name.startsWith("bb-fake-plugin-host-"));
  const storageRoot = join(tmpdir(), root!);
  cpSync(db, join(storageRoot, "data.db"));
  cpSync(state, join(storageRoot, "state"), { recursive: true });
  const stateRoot = join(storageRoot, "state");

  const store = createBotStore(host.bb);
  const raw = () => (host.bb.storage.database().prepare("SELECT id, data FROM bots ORDER BY id").all() as { id: string; data: string }[]);
  const rowsBefore = sha(JSON.stringify(raw()));
  const bots = store.list();
  const ready = bots.filter((bot) => bot.stateReady);
  const memoryFileBefore = ready.filter((bot) => existsSync(join(stateRoot, bot.id, "MEMORY.md"))).length;
  const matchingBefore = ready.filter((bot) => existsSync(join(stateRoot, bot.id, "MEMORY.md")) && readFileSync(join(stateRoot, bot.id, "MEMORY.md"), "utf8") === bot.memory).length;
  const markedBefore = bots.filter((bot) => store.state(memoryMarkerKey(bot.id)) !== null).length;

  async function start() {
    const fresh = createBotStore(host.bb);
    const privateState = createPrivateBotState(host.bb, fresh, () => {});
    const results = await Promise.allSettled(fresh.list().filter((bot) => bot.stateReady).map((bot) => privateState.prepare(bot.id)));
    const journalRows = fresh.list().reduce((sum, bot) => sum + fresh.memoryJournal.list(bot.id, 1000).length, 0);
    const migrationRows = fresh.list().reduce((sum, bot) => sum + fresh.memoryJournal.list(bot.id, 1000).filter((row) => row.via === "migration").length, 0);
    const markers = fresh.list().map((bot) => fresh.state<MemoryMarker>(memoryMarkerKey(bot.id)));
    const files = fresh.list().filter((bot) => existsSync(join(stateRoot, bot.id, "MEMORY.md")));
    const equalToRow = files.filter((bot) => readFileSync(join(stateRoot, bot.id, "MEMORY.md"), "utf8") === bot.memory).length;
    const redacted = markers.filter((marker) => marker && marker.rowSha256 !== marker.fileSha256).length;
    const promptLengths = fresh.list().filter((bot) => bot.stateReady).map((bot) => botInstructions(bot, undefined, privateState.memory.forPrompt(bot)).length);
    const loadsFromFile = fresh.list().filter((bot) => bot.stateReady && privateState.memory.migrated(bot.id)).length;
    return {
      prepared: results.filter((result) => result.status === "fulfilled").length,
      failed: results.filter((result) => result.status === "rejected").length,
      warnings: privateState.warnings().length,
      memoryFiles: files.length, equalToRow, redacted,
      markers: markers.filter(Boolean).length, markersSha256: sha(JSON.stringify(markers.map((marker) => marker && { rowSha256: marker.rowSha256, fileSha256: marker.fileSha256, migratedAt: marker.migratedAt }))),
      journalRows, migrationRows, loadsFromFile,
      maxPromptChars: Math.max(0, ...promptLengths), promptCap: DYNAMIC_MAX_CHARS,
      rowsSha256: sha(JSON.stringify(raw())), rowsUnchanged: sha(JSON.stringify(raw())) === rowsBefore,
      state: folderDigest(stateRoot),
    };
  }

  const first = await start();
  const second = await start();
  const proof = {
    before: { bots: bots.length, ready: ready.length, memoryFiles: memoryFileBefore, memoryFilesEqualToRow: matchingBefore, markers: markedBefore, rowsSha256: rowsBefore, state: folderDigest(state) },
    first, second,
    secondRunChangedNothing: first.state.sha256 === second.state.sha256 && first.markersSha256 === second.markersSha256 && first.journalRows === second.journalRows && second.rowsUnchanged,
  };
  console.log(JSON.stringify(proof, null, 2));
  if (process.env.BOT40_OUT) writeFileSync(process.env.BOT40_OUT, `${JSON.stringify(proof, null, 2)}\n`, { mode: 0o600 });
  await host.harness.lifecycle.dispose();

  expect(first.failed).toBe(0);
  expect(first.memoryFiles).toBe(ready.length);
  expect(first.markers).toBe(ready.length);
  expect(first.rowsUnchanged).toBe(true);
  expect(first.maxPromptChars).toBeLessThanOrEqual(DYNAMIC_MAX_CHARS);
  expect(proof.secondRunChangedNothing).toBe(true);
});
