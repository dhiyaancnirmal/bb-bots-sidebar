// Runs this branch's bot-store migrations over a COPY of a plugin database (BOT48_DB) and prints
// the schema and row counts before and after. Run: copy to tests/, BOT48_DB=/path/copy.db npx vitest run tests/zz-migration-proof.test.ts
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createBotStore } from "../lib/bot-store";

const source = process.env.BOT48_DB!;
const output = process.env.BOT48_OUT ?? "/dev/stdout";
const shape = (path: string) => {
  const db = new Database(path, { readonly: true });
  const tables = (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; sql: string }[]);
  const counts = Object.fromEntries(tables.filter((row) => row.type === "table").map((row) => [row.name, (db.prepare(`SELECT COUNT(*) AS n FROM "${row.name}"`).get() as { n: number }).n]));
  const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  db.close();
  return { tables, counts, integrity };
};

it("adds only bot_raises and its migration row", async () => {
  const host = createFakePluginHost({ pluginId: "bots-sidebar" });
  const target = host.bb.storage.database().name;
  host.bb.storage.database().close();
  copyFileSync(source, target);
  if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${target}-wal`);
  const before = shape(target);
  createBotStore(host.bb);
  host.bb.storage.database().close();
  const after = shape(target);
  const added = after.tables.filter((row) => !before.tables.some((old) => old.name === row.name));
  const changed = after.tables.filter((row) => before.tables.some((old) => old.name === row.name && old.sql !== row.sql));
  const countDiff = Object.fromEntries(Object.keys(after.counts).filter((name) => after.counts[name] !== before.counts[name]).map((name) => [name, [before.counts[name] ?? null, after.counts[name]]]));
  writeFileSync(output, JSON.stringify({ integrityBefore: before.integrity, integrityAfter: after.integrity, added: added.map((row) => row.sql), changed: changed.map((row) => row.name), countDiff, countsBefore: before.counts }, null, 2));
  expect(added.map((row) => row.name)).toEqual(["bot_raises"]);
  expect(changed).toEqual([]);
  expect(countDiff).toEqual({ _bb_migrations: [before.counts._bb_migrations, before.counts._bb_migrations! + 1], bot_raises: [null, 0] });
  await host.harness.lifecycle.dispose();
});
