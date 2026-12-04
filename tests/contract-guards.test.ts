import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { backend } from "./backend-fixture";

// Checks that replace prose rules in AGENTS.md (BOT-41). Each failure message says what to do.

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const json = <T>(path: string) => JSON.parse(read(path)) as T;
function sources(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(root, path)).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });
async function setup() { const host = await backend(); instances.push(host); return host; }

it("keeps the plugin database migrations append-only", async () => {
  const host = await setup();
  const applied = (host.bb.storage.database().prepare("SELECT statement_hash AS hash FROM _bb_migrations ORDER BY id").all() as { hash: string }[]).map((row) => row.hash);
  const shipped = json<string[]>("tests/fixtures/migrations.json");
  const edited = shipped.findIndex((hash, index) => applied[index] !== hash);
  expect(edited, `Migration ${edited} in lib/bot-store.ts changed or moved. Shipped migrations are never edited, removed or reordered: append a new statement instead.`).toBe(-1);
  expect(applied.length, "A migration was appended. Add its hash to tests/fixtures/migrations.json, and say in the PR that the live data.db and state/ must be backed up before this deploys.").toBe(shipped.length);
});

it("keeps the retired Shared Founder Brain tables", async () => {
  const host = await setup();
  const tables = (host.bb.storage.database().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
  expect(tables, "Older databases hold rows in these tables: never drop them.").toEqual(expect.arrayContaining(["brain_rules", "brain_bot_config", "brain_cursors"]));
});

it("never removes or renames a public name other plugins, agents or clients use", async () => {
  const host = await setup();
  const registrations = host.harness.inspection.registrations;
  const appSource = ["app.tsx", ...sources("components"), ...sources("hooks"), ...sources("lib")].map(read).join("\n");
  const current = {
    rpc: registrations.rpcMethods,
    agentTools: registrations.agentTools.map((tool) => tool.name),
    schedules: registrations.schedules.map((schedule) => schedule.name),
    cliCommands: registrations.cli?.commands.map((command) => command.name) ?? [],
    settings: Object.keys(registrations.settingsDescriptors),
    mentionProviders: registrations.mentionProviders.map((provider) => provider.id),
    clientKeys: [...new Set(appSource.match(/["'`]bots:[\w:.-]+/g)?.map((key) => key.slice(1)) ?? [])],
  };
  const stable = json<Record<keyof typeof current, string[]>>("tests/fixtures/public-names.json");
  for (const [kind, names] of Object.entries(stable) as [keyof typeof current, string[]][]) {
    expect(names.filter((name) => !current[kind].includes(name)), `${kind}: these names are stable (tests/fixtures/public-names.json). Keep them, or retire one only on Dhiyaan's say-so.`).toEqual([]);
  }
});

it("scopes every portaled overlay so the plugin's CSS reaches it", () => {
  const unscoped = ["app.tsx", ...sources("components"), ...sources("hooks")]
    .filter((path) => /\.Portal\b|createPortal\(/.test(read(path)) && !read(path).includes("usePortalScopeProps("))
    .map((path) => relative(root, join(root, path)));
  expect(unscoped, "Spread usePortalScopeProps() (lib/portal-scope.ts) on the portaled content, or use the shared components in components/ui.").toEqual([]);
});

it("keeps the Bloub MIT attribution for the avatars", () => {
  const notice = read("THIRD_PARTY_NOTICES.md");
  expect(notice).toMatch(/## bloub[\s\S]*MIT License[\s\S]*Jérémy Perret/);
  expect(json<{ dependencies: Record<string, string> }>("package.json").dependencies).toHaveProperty("@norbert_bodziony/bloub");
});

it("keeps the OpenMausBot notice and the copyright header on every file ported from it", () => {
  const notice = read("THIRD_PARTY_NOTICES.md");
  const section = notice.split("## OpenMausBot")[1] ?? "";
  expect(section, "THIRD_PARTY_NOTICES.md must keep its OpenMausBot section with the NOTICE and the Apache License.").toMatch(/Copyright 2026 Milind Soni and OpenMausBot contributors[\s\S]*Apache License/);
  const ported = section.split("\n").filter((line) => line.startsWith("| `")).flatMap((line) => [...line.split("|")[1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!));
  expect(ported.length).toBeGreaterThan(0);
  const missing = ported.filter((path) => !/OpenMausBot.*Copyright 2026 Milind Soni and OpenMausBot contributors.*Apache License, Version 2\.0/.test(read(path).slice(0, 800).replace(/\s*\/\/\s*/g, " ").replace(/\s+/g, " ")));
  expect(missing, "Each file in the OpenMausBot table of THIRD_PARTY_NOTICES.md keeps its header: source file, commit, copyright and license.").toEqual([]);
});
