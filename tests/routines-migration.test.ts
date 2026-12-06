// Migrations #31–34 (GrokBots v2 Wave 3) against the 30-migration schema that is on main after Wave 1,
// with synthetic rows. They only add tables, so rolling the code back to a 30-migration build is safe.
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createBotStore } from "../lib/bot-store";
import baseline from "./fixtures/baseline-30-migrations.json";
import shipped from "./fixtures/migrations.json";
import { avatar } from "./backend-fixture";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

const bot = {
  id: "bot_synthetic", name: "Synthetic", role: "Test bot", avatar, hostId: "host-home", stateReady: true, legacyHomeProjectId: null,
  linkedProjectIds: ["project"], mainThreadId: "thread-main", hiddenUntilActivity: false, hiddenAt: null, sectionId: "section-1", order: 0,
  soul: "You are Synthetic.", agents: "", memory: "", settings: {}, stateHashes: { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null },
  updatedAt: 1_700_000_000_000, legacyProjectId: null, favoriteModels: [{ providerId: "codex", model: "gpt-6.2-sol" }],
};
const NEW_SCHEMA = ["bot_check_backs", "bot_check_backs_by_bot", "bot_check_backs_by_thread", "bot_routine_runs", "bot_routine_runs_by_automation", "bot_routine_runs_by_thread", "bot_routines", "bot_routines_by_bot", "pause_holds"];

function seeded() {
  const host = createFakePluginHost({ pluginId: "bots-sidebar" });
  disposers.push(() => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, baseline);
  db.prepare("INSERT INTO bots(id,data) VALUES (?,?)").run(bot.id, JSON.stringify(bot));
  db.prepare("INSERT INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run("thread-main", bot.id);
  db.prepare("INSERT INTO switch_history(id,thread_id,bot_id,at,from_harness,from_model,to_harness,to_model,reason) VALUES (?,?,?,?,?,?,?,?,?)").run("s1", "thread-main", bot.id, 1, "claude-code", "claude-opus-5-5", "codex", "gpt-6.2-sol", "manual");
  return { host, db };
}

it("the baseline is main's 30 statements, and #31–34 append after them", () => {
  expect(baseline).toHaveLength(30);
  expect(shipped).toHaveLength(37); // #35–37 are quiet Main's (tests/migration-upgrade.test.ts)
});

it("adds the four Wave 3 tables and their indexes, changes no existing row or statement, and runs twice safely", () => {
  const { host, db } = seeded();
  const schema = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_bb_%'").all() as { name: string; sql: string }[];
  const before = schema();
  const rows = () => ({ bots: db.prepare("SELECT * FROM bots").all(), threads: db.prepare("SELECT * FROM bot_threads").all(), switches: db.prepare("SELECT * FROM switch_history").all() });
  const rowsBefore = rows();
  const store = createBotStore(host.bb);
  createBotStore(host.bb);
  expect(db.prepare("SELECT COUNT(*) AS n FROM _bb_migrations").get()).toEqual({ n: 37 });
  const after = schema();
  for (const entry of before) expect(after).toContainEqual(entry);
  expect(after.filter((row) => !before.some((old) => old.name === row.name)).map((row) => row.name).filter((name) => !["bot_decisions", "bot_digest_items", "board_alert_acks"].includes(name)).sort()).toEqual(NEW_SCHEMA);
  expect(rows()).toEqual(rowsBefore);
  // Pause and routine state never lands in bots.data, so an older build reads the row unchanged.
  store.routines.holds.add("bot", bot.id);
  store.routines.routines.insert({ automationId: "auto_1", botId: bot.id, projectId: "personal", quietEnabled: true, pausedByHold: true });
  expect(db.prepare("SELECT data FROM bots WHERE id = ?").pluck().get(bot.id)).toBe(JSON.stringify(bot));
  expect(db.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");
});

it("after a code-only rollback, the old build's deleteBot still works: the new tables hold no foreign keys", () => {
  const { host, db } = seeded();
  const store = createBotStore(host.bb);
  store.routines.routines.insert({ automationId: "auto_1", botId: bot.id, projectId: "personal", quietEnabled: true, pausedByHold: false });
  store.routines.checkBacks.insert({ id: "cb_1", automationId: "auto_2", botId: bot.id, threadId: "thread-main", projectId: "project", dueAt: Date.now() + 60_000, note: "x", condition: null, createdAt: Date.now() });
  store.routines.holds.add("bot", bot.id);
  for (const table of ["bot_routines", "bot_routine_runs", "bot_check_backs", "pause_holds"]) expect(db.prepare(`PRAGMA foreign_key_list(${table})`).all(), table).toEqual([]);
  // What a 30-migration build does to delete a bot: it knows nothing of the new tables.
  db.pragma("foreign_keys = ON");
  expect(() => db.transaction(() => {
    db.prepare("DELETE FROM bot_threads WHERE bot_id = ?").run(bot.id);
    db.prepare("DELETE FROM bots WHERE id = ?").run(bot.id);
  })()).not.toThrow();
  // And the current build forgets everything Wave 3 kept for a deleted bot.
  const again = createBotStore(host.bb);
  again.routines.forgetBot(bot.id);
  for (const table of ["bot_routines", "bot_check_backs", "pause_holds"]) expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), table).toBe(0);
});
