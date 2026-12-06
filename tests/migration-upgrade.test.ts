import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createBotStore } from "../lib/bot-store";
import plugin from "../server";
import mainMigrations from "./fixtures/main-migrations.json";

// The migration list as it stands on main (2cd0fe3, after BOT-40 and BOT-52), statement by statement.
// New migrations go after it, never at a used index: the SDK refuses a recorded index whose statement
// changed, and the plugin fails to start (BOT-54).
describe("upgrading a database written by main", () => {
  it("adds bot_raises, worker_reopened, switch_history, bot_switchable_prefs the Wave 3 tables and the quiet-Main tables at the next free indexes, starts the plugin, and is safe to run twice", async () => {
    const host = createFakePluginHost({ pluginId: "bots-sidebar" });
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, mainMigrations);
    db.prepare("INSERT INTO bot_state (key, data) VALUES ('fixture', '{\"keep\":true}')").run();
    const shape = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { name: string; sql: string }[];
    const before = shape();
    const migrations = () => (db.prepare("SELECT COUNT(*) AS n FROM _bb_migrations").get() as { n: number }).n;
    expect(migrations()).toBe(mainMigrations.length);
    createBotStore(host.bb);
    createBotStore(host.bb);
    await plugin(host.bb);
    const after = shape();
    expect(after.filter((row) => !before.some((old) => old.name === row.name)).map((row) => row.name).sort()).toEqual(["board_alert_acks", "bot_check_backs", "bot_check_backs_by_bot", "bot_check_backs_by_thread", "bot_decisions", "bot_digest_items", "bot_raises", "bot_routine_runs", "bot_routine_runs_by_automation", "bot_routine_runs_by_thread", "bot_routines", "bot_routines_by_bot", "bot_switchable_prefs", "pause_holds", "switch_history", "switch_history_by_thread", "worker_reopened"]);
    expect(after.filter((row) => before.some((old) => old.name === row.name && old.sql !== row.sql))).toEqual([]);
    expect(migrations()).toBe(mainMigrations.length + 12);
    expect(db.prepare("SELECT data FROM bot_state WHERE key = 'fixture'").get()).toEqual({ data: "{\"keep\":true}" });
    expect(db.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");
    await host.harness.lifecycle.dispose();
  });
});
