// Migrations #28–30 (GrokBots v2 Wave 1) dry-run against the 27-migration baseline schema that
// is live on Doji today, filled with synthetic rows shaped like the live ones.
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createBotStore, SWITCH_HISTORY_MAX_PER_THREAD } from "../lib/bot-store";
import { metadataSchema } from "../contract";
import plugin from "../server";
import baseline from "./fixtures/baseline-27-migrations.json";
import { avatar } from "./backend-fixture";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

/** A bot row exactly as a pre-Wave-1 build stored it: no favoriteModels, no preferSwitchableProvider. */
const legacyBot = {
  id: "bot_synthetic", name: "Synthetic", role: "Test bot", avatar, hostId: "host-home", stateReady: true, legacyHomeProjectId: null,
  linkedProjectIds: ["project"], mainThreadId: "thread-main", hiddenUntilActivity: false, hiddenAt: null, sectionId: null, order: 0,
  soul: "You are Synthetic.", agents: "", memory: "", settings: {}, stateHashes: { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null },
  updatedAt: 1_700_000_000_000, legacyProjectId: null,
  launchPreset: { execution: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: null }, workspace: "checkout", initialPrompt: "" },
  fallback: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" },
};

function seededBaseline() {
  const host = createFakePluginHost({ pluginId: "bots-sidebar" });
  disposers.push(() => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, baseline);
  db.prepare("INSERT INTO bots(id,data) VALUES (?,?)").run(legacyBot.id, JSON.stringify(legacyBot));
  db.prepare("INSERT INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run("thread-main", legacyBot.id);
  db.prepare("INSERT INTO bot_threads(thread_id,bot_id) VALUES (?,?)").run("thread-next", legacyBot.id);
  db.prepare("INSERT INTO harness_switches(thread_id,source_thread_id,from_provider_id,provider_id,reason,from_model,model,switched_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("thread-next", "thread-main", "claude-code", "codex", "usage-limit", "claude-opus-5-5", "gpt-6.2-sol", 1_700_000_100_000);
  db.prepare("INSERT INTO memory_journal(id,bot_id,at,path,actor,via,thread_id,kind,before_hash,after_hash,before_text,after_text,diff,added,removed,can_revert,revert_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("j1", legacyBot.id, 1, "MEMORY.md", "bot", "tool", "thread-main", "write", null, "h", null, "fact", "+fact", 1, 0, 1, null);
  db.prepare("INSERT INTO bot_raises(id,bot_id,task_key,kind,thread_id,summary,raised_at) VALUES (?,?,?,?,?,?,?)").run("r1", legacyBot.id, "BOT-1", "done", "thread-main", "Shipped", 2);
  db.prepare("INSERT INTO bot_state(key,data) VALUES ('fixture','{\"keep\":true}')").run();
  return { host, db };
}

const WAVE3_SCHEMA = ["bot_routines", "bot_routines_by_bot", "bot_routine_runs", "bot_routine_runs_by_automation", "bot_routine_runs_by_thread", "bot_check_backs", "bot_check_backs_by_thread", "bot_check_backs_by_bot", "pause_holds"];
const QUIET_SCHEMA = ["bot_decisions", "bot_digest_items", "board_alert_acks"];
const TABLES = ["bots", "bot_threads", "harness_switches", "memory_journal", "bot_raises", "bot_state"] as const;
const snapshot = (db: ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]>) =>
  Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

describe("migrations #28–30 on the 27-migration baseline", () => {
  it("appends switch_history, its index and bot_switchable_prefs, keeps every existing row and statement, and runs twice safely", async () => {
    const { host, db } = seededBaseline();
    expect(baseline).toHaveLength(27);
    const schemaBefore = db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string }[];
    const rowsBefore = snapshot(db);

    const store = createBotStore(host.bb);
    createBotStore(host.bb);
    // The migrations alone change no existing row (the store only adds its own bot_state bookkeeping keys).
    const migrated = snapshot(db);
    for (const table of TABLES.filter((name) => name !== "bot_state")) expect(migrated[table]).toEqual(rowsBefore[table]);
    for (const row of rowsBefore.bot_state!) expect(migrated.bot_state).toContainEqual(row);
    await plugin(host.bb);

    // 30 through Wave 1, then Wave 3's #31–34 (tests/routines-migration.test.ts) and quiet Main's #35–37 (tests/migration-upgrade.test.ts).
    expect(db.prepare("SELECT COUNT(*) AS n FROM _bb_migrations").get()).toEqual({ n: 37 });
    const schemaAfter = db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string }[];
    for (const before of schemaBefore) expect(schemaAfter).toContainEqual(before);
    expect(schemaAfter.filter((row) => !schemaBefore.some((old) => old.name === row.name)).map((row) => row.name).filter((name) => !WAVE3_SCHEMA.includes(name) && !QUIET_SCHEMA.includes(name)).sort()).toEqual(["bot_switchable_prefs", "switch_history", "switch_history_by_thread"]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'switch_history_by_thread'").pluck().get()).toContain("ON switch_history(thread_id, at)");
    // Starting the plugin adds its bookkeeping keys and refreshes bot rows as it always has; everything else is untouched.
    const rowsAfter = snapshot(db);
    for (const table of TABLES.filter((name) => name !== "bots")) for (const row of rowsBefore[table]!) expect(rowsAfter[table]).toContainEqual(row);
    expect(db.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");

    // The stored row decodes with the new optional fields absent: the live bot never changes provider.
    const bot = store.require(legacyBot.id);
    expect(metadataSchema.parse(bot)).toEqual(bot);
    expect(bot).toMatchObject({ id: legacyBot.id, name: legacyBot.name, mainThreadId: "thread-main", launchPreset: legacyBot.launchPreset, fallback: legacyBot.fallback });
    expect(bot.favoriteModels).toBeUndefined();
    expect(bot.preferSwitchableProvider).toBeUndefined();
    expect(store.harnessLinks()).toEqual([expect.objectContaining({ threadId: "thread-next", sourceThreadId: "thread-main", reason: "usage-limit" })]);
  });

  it("records, de-duplicates by client request and bounds switch history per thread", () => {
    const { host } = seededBaseline();
    const store = createBotStore(host.bb);
    const entry = { threadId: "thread-main", botId: legacyBot.id, clientRequestId: "req-1", fromHarness: "claude", fromModel: "claude::opus", toHarness: "codex", toModel: "codex::gpt-6.2-sol", reason: "manual" as const, noteChars: 120 };
    expect(store.switchHistory.record({ ...entry, at: 10 })).toMatchObject({ id: expect.stringMatching(/^sw_/), toHarness: "codex" });
    expect(store.switchHistory.record({ ...entry, at: 11 })).toBeNull();
    expect(store.switchHistory.forThread("thread-main")).toHaveLength(1);
    for (let i = 0; i < SWITCH_HISTORY_MAX_PER_THREAD + 5; i++) store.switchHistory.record({ ...entry, clientRequestId: null, at: 100 + i });
    const kept = store.switchHistory.forThread("thread-main");
    expect(kept).toHaveLength(SWITCH_HISTORY_MAX_PER_THREAD);
    expect(kept[0]!.at).toBe(100 + SWITCH_HISTORY_MAX_PER_THREAD + 4);
    expect(store.switchHistory.last("thread-main")?.at).toBe(100 + SWITCH_HISTORY_MAX_PER_THREAD + 4);
    expect(store.switchHistory.forThread("thread-other")).toEqual([]);
  });

  it("keeps pins and Mode out of bots.data, so main's strict decoder still reads every edited bot after a code-only rollback", () => {
    const { host, db } = seededBaseline();
    const store = createBotStore(host.bb);
    store.mutate(legacyBot.id, (bot) => ({ ...bot, favoriteModels: ["bots-switchable|codex::gpt-6.2-sol"], preferSwitchableProvider: true }));
    // Main (56c79f5) decodes bots.data with this schema, minus the two Wave 1 fields, and skips a row that fails it.
    const mainSchema = metadataSchema.omit({ favoriteModels: true, preferSwitchableProvider: true }).strict();
    const raw = JSON.parse((db.prepare("SELECT data FROM bots WHERE id = ?").get(legacyBot.id) as { data: string }).data);
    expect(mainSchema.safeParse(raw).success).toBe(true);
    expect(raw).not.toHaveProperty("favoriteModels");
    expect(raw).not.toHaveProperty("preferSwitchableProvider");
    // This build reads them back from bot_switchable_prefs (#30), and clearing them removes the row.
    expect(store.require(legacyBot.id)).toMatchObject({ favoriteModels: ["bots-switchable|codex::gpt-6.2-sol"], preferSwitchableProvider: true });
    expect(store.list().find((bot) => bot.id === legacyBot.id)?.preferSwitchableProvider).toBe(true);
    store.mutate(legacyBot.id, ({ favoriteModels: _f, preferSwitchableProvider: _p, ...bot }) => bot);
    expect(db.prepare("SELECT COUNT(*) AS n FROM bot_switchable_prefs").get()).toEqual({ n: 0 });
    expect(store.require(legacyBot.id).favoriteModels).toBeUndefined();
  });

  it("accepts the new optional bot fields and refuses more than 12 pins", () => {
    expect(metadataSchema.parse({ ...legacyBot, favoriteModels: ["bots-switchable|codex::gpt-6.2-sol"], preferSwitchableProvider: true }).preferSwitchableProvider).toBe(true);
    expect(metadataSchema.safeParse({ ...legacyBot, favoriteModels: Array.from({ length: 13 }, (_, i) => `codex|model-${i}`) }).success).toBe(false);
    expect(metadataSchema.safeParse({ ...legacyBot, favoriteModels: ["codex|a", "codex|a"] }).success).toBe(false);
  });
});
