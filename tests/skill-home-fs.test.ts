import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { adoptProviderSessionsFs, extractSkillFrontmatter, isUserOnlySkillText, prepareSkillHomeFs } from "../lib/skill-home-fs";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const temp = mkdtempSync(path.join(tmpdir(), "bots-skill-homes-"));
  cleanups.push(temp);
  const realHome = path.join(temp, "real-home");
  const baseDir = path.join(temp, "skill-homes");
  mkdirSync(realHome, { recursive: true });
  const skill = (root: string, name: string) => {
    const dir = path.join(realHome, root, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), `# ${name}\n`);
    return dir;
  };
  const write = (file: string, content = "x") => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  return { temp, realHome, baseDir, skill, write };
}

const prepare = (baseDir: string, realHome: string, skillNames: string[], botId = "bot_test", env: Record<string, string | undefined> = {}, platform = "linux") =>
  prepareSkillHomeFs({ baseDir, realHome, botId, skillNames, env, platform });

it("builds a shadow HOME that isolates skill roots without linking credential files", async () => {
  const w = world();
  const alpha = w.skill(".agents", "alpha");
  w.skill(".agents", "gamma");
  w.skill(".claude", "claude-only");
  w.skill(".codex", "codex-only");
  w.write(path.join(w.realHome, ".agents", "bin", "tool"), "tool");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
  w.write(path.join(w.realHome, ".claude", "auth.json"), "secret");
  w.write(path.join(w.realHome, ".codex", "AGENTS.md"), "agents");
  w.write(path.join(w.realHome, ".codex", ".credentials.json"), "secret");
  w.write(path.join(w.realHome, ".cursor", "settings.json"), "{}");
  w.write(path.join(w.realHome, ".cursor", "skills", "cursor-only", "SKILL.md"), "# cursor");
  w.write(path.join(w.realHome, "Documents", "note.txt"), "note");
  w.write(path.join(w.realHome, ".env"), "secret");
  w.write(path.join(w.realHome, "credentials.json"), "secret");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);

  expect(readlinkSync(path.join(result.home, ".agents", "skills", "alpha"))).toBe(alpha);
  expect(existsSync(path.join(result.home, ".agents", "skills", "gamma"))).toBe(false);
  expect(lstatSync(path.join(result.home, ".agents", "bin")).isSymbolicLink()).toBe(true);
  expect(lstatSync(path.join(result.home, ".claude")).isDirectory()).toBe(true);
  expect(lstatSync(path.join(result.home, ".claude", "settings.json")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(result.home, ".claude", "skills"))).toBe(false);
  expect(existsSync(path.join(result.home, ".claude", "auth.json"))).toBe(false);
  expect(lstatSync(path.join(result.home, ".codex", "AGENTS.md")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(result.home, ".codex", "skills"))).toBe(false);
  expect(existsSync(path.join(result.home, ".codex", ".credentials.json"))).toBe(false);
  expect(lstatSync(path.join(result.home, ".cursor", "settings.json")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(result.home, ".cursor", "skills"))).toBe(false);
  expect(lstatSync(path.join(result.home, "Documents")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(result.home, ".env"))).toBe(false);
  expect(existsSync(path.join(result.home, "credentials.json"))).toBe(false);
});

it("removes a legacy Agent Reach link and preserves bot-local state on refresh", async () => {
  const w = world();
  const hostConfig = path.join(w.realHome, ".agent-reach", "config.yaml");
  w.write(hostConfig, "host config");
  const botConfigDir = path.join(w.baseDir, "bot_test", "home", ".agent-reach");
  mkdirSync(path.dirname(botConfigDir), { recursive: true });
  symlinkSync(path.dirname(hostConfig), botConfigDir);

  await prepare(w.baseDir, w.realHome, []);
  expect(lstatSync(botConfigDir, { throwIfNoEntry: false })).toBeUndefined();
  expect(readFileSync(hostConfig, "utf8")).toBe("host config");

  const botConfig = path.join(botConfigDir, "config.yaml");
  w.write(botConfig, "bot config");
  await prepare(w.baseDir, w.realHome, []);
  expect(lstatSync(botConfigDir).isDirectory()).toBe(true);
  expect(readFileSync(botConfig, "utf8")).toBe("bot config");
});

it("hides Antigravity's global skills and links its real store, creating it first on a fresh host", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, ".gemini", "config", "mcp_config.json"), "{}");
  w.write(path.join(w.realHome, ".gemini", "config", "skills", "gemini-only", "SKILL.md"), "# gemini");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);

  expect(lstatSync(path.join(result.home, ".gemini", "config", "mcp_config.json")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(result.home, ".gemini", "config", "skills"))).toBe(false);
  expect(readlinkSync(path.join(result.home, ".gemini", "antigravity-cli"))).toBe(path.join(w.realHome, ".gemini", "antigravity-cli"));
  expect(lstatSync(path.join(w.realHome, ".gemini", "antigravity-cli")).isDirectory()).toBe(true);
});

it("links a selected skill that lives only in Antigravity's global folders", async () => {
  const w = world();
  const configOnly = w.skill(path.join(".gemini", "config"), "config-only");
  const geminiOnly = w.skill(".gemini", "gemini-only");
  const result = await prepare(w.baseDir, w.realHome, ["config-only", "gemini-only"]);
  expect(readlinkSync(path.join(result.home, ".agents", "skills", "config-only"))).toBe(configOnly);
  expect(readlinkSync(path.join(result.home, ".agents", "skills", "gemini-only"))).toBe(geminiOnly);
});

it("builds a Claude Code config view with only the bot's skills that shares every store and links no credential", async () => {
  const w = world();
  const alpha = w.skill(".agents", "alpha");
  w.skill(".claude", "beta");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
  w.write(path.join(w.realHome, ".claude", ".credentials.json"), "secret");
  w.write(path.join(w.realHome, ".claude", "file-history", "s", "a"), "x");
  w.write(path.join(w.realHome, ".claude.json"), "{}");
  w.write(path.join(w.realHome, ".codex", "auth.json"), "secret");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const view = path.join(result.root, "claude-config");

  expect(result.claude).toEqual({ configDir: view, secureStorageDir: "" });
  expect(readdirSync(path.join(view, "skills"))).toEqual(["alpha"]);
  expect(readlinkSync(path.join(view, "skills", "alpha"))).toBe(alpha);
  for (const name of ["projects", "settings.json", "file-history"]) expect(readlinkSync(path.join(view, name)), name).toBe(path.join(w.realHome, ".claude", name));
  expect(readlinkSync(path.join(view, ".claude.json"))).toBe(path.join(w.realHome, ".claude.json"));
  expect(lstatSync(path.join(w.realHome, ".claude", "projects")).isDirectory()).toBe(true);
  expect(existsSync(path.join(view, ".credentials.json"))).toBe(false);
  expect(result.codexHome).toBe(path.join(w.realHome, ".codex"));
  expect(existsSync(path.join(result.root, "claude"))).toBe(false);
  expect(existsSync(path.join(result.root, "codex"))).toBe(false);
});

it("keeps user-only slash skills in every bot view, and only those beyond the selection", async () => {
  const w = world();
  const frontmatter = (body: string) => `---\nname: x\n${body}\n---\n\n# x\n`;
  const userOnly = (root: string, name: string, body: string) => {
    const dir = w.skill(root, name);
    writeFileSync(path.join(dir, "SKILL.md"), frontmatter(body));
    return dir;
  };
  const alpha = w.skill(".agents", "alpha");
  w.skill(".agents", "unselected");
  const ambition = userOnly(".agents", "ambition", "description: d\ndisable-model-invocation: true");
  const commented = userOnly(".claude", "commented", "disable-model-invocation: true # human only");
  userOnly(".agents", "explicit-false", "disable-model-invocation: false");
  userOnly(".agents", "quoted", "disable-model-invocation: \"true\"");
  userOnly(".agents", "nested", "metadata:\n  disable-model-invocation: true");
  userOnly(".agents", "misspelled", "disable-model-invocations: true");
  w.write(path.join(w.realHome, ".agents", "skills", "in-body", "SKILL.md"), "# in-body\n\ndisable-model-invocation: true\n");
  w.write(path.join(w.realHome, ".agents", "skills", "unclosed", "SKILL.md"), "---\ndisable-model-invocation: true\n");
  // The first root that has a name wins: a model-invocable .agents skill hides a user-only namesake.
  w.skill(".agents", "shadowed");
  userOnly(".codex", "shadowed", "disable-model-invocation: true");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);

  const expected = ["alpha", "ambition", "commented"];
  for (const dir of [path.join(result.home, ".agents", "skills"), path.join(result.root, "claude-config", "skills")]) {
    expect(readdirSync(dir).sort(), dir).toEqual(expected);
    expect(readlinkSync(path.join(dir, "alpha"))).toBe(alpha);
    expect(readlinkSync(path.join(dir, "ambition"))).toBe(ambition);
    expect(readlinkSync(path.join(dir, "commented"))).toBe(commented);
  }
  expect([...result.linkedSkills].sort()).toEqual(expected);
});

it("builds no Claude Code view where it could not keep the sign-in or the sessions", async () => {
  const none = world();
  none.skill(".agents", "alpha");
  expect((await prepare(none.baseDir, none.realHome, ["alpha"])).claude).toBeNull();

  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
  // The host names its own config folder: its Keychain entry is keyed by that name.
  expect((await prepare(w.baseDir, w.realHome, ["alpha"], "bot_a", { CLAUDE_CONFIG_DIR: path.join(w.temp, "elsewhere") })).claude).toBeNull();
  expect((await prepare(w.baseDir, w.realHome, ["alpha"], "bot_b", { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" })).claude).toBeNull();
  // A view whose projects/ became a real folder would split the thread's transcripts.
  w.write(path.join(w.baseDir, "bot_c", "claude-config", "projects", "-work", "s.jsonl"), "{}");
  expect((await prepare(w.baseDir, w.realHome, ["alpha"], "bot_c")).claude).toBeNull();
});

it("uses the host's own CODEX_HOME", async () => {
  const w = world();
  expect((await prepare(w.baseDir, w.realHome, [], "bot_test", { CODEX_HOME: "~/codex-elsewhere" })).codexHome).toBe(path.join(w.realHome, "codex-elsewhere"));
});

it("refreshes without ever removing a link it keeps, so a running harness never loses a store", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
  w.write(path.join(w.realHome, ".gemini", "antigravity-cli", "conversations", "c.db"), "x");
  const first = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const kept = [
    path.join(first.root, "claude-config", "projects"),
    path.join(first.home, ".gemini", "antigravity-cli"),
    path.join(first.home, ".agents", "skills", "alpha"),
  ];
  const before = kept.map((file) => lstatSync(file).ino);

  await prepare(w.baseDir, w.realHome, ["alpha"]);

  expect(kept.map((file) => lstatSync(file).ino)).toEqual(before);
  expect(readdirSync(path.join(first.home, ".gemini"))).toEqual(["antigravity-cli"]);
});

it("retargets a moved link in place and drops links whose source is gone", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, ".claude", "rules", "r.md"), "x");
  const first = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const view = path.join(first.root, "claude-config");
  rmSync(path.join(w.realHome, ".claude", "rules"), { recursive: true });
  symlinkSync(path.join(w.temp, "stale"), path.join(view, "settings.json"));
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");

  await prepare(w.baseDir, w.realHome, ["alpha"]);

  expect(existsSync(path.join(view, "rules"))).toBe(false);
  expect(readlinkSync(path.join(view, "settings.json"))).toBe(path.join(w.realHome, ".claude", "settings.json"));
  expect(readdirSync(view).filter((name) => name.includes("bots-swap"))).toEqual([]);
});

it("updates skills in place while preserving user files", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.skill(".agents", "beta");
  const first = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const preserved = [path.join(first.home, "custom.txt"), path.join(first.home, ".claude", "user-created.json")];
  for (const file of preserved) w.write(file, "keep");

  const second = await prepare(w.baseDir, w.realHome, ["beta"]);

  expect(existsSync(path.join(second.home, ".agents", "skills", "alpha"))).toBe(false);
  expect(lstatSync(path.join(second.home, ".agents", "skills", "beta")).isSymbolicLink()).toBe(true);
  for (const file of preserved) expect(readFileSync(file, "utf8"), file).toBe("keep");
});

it("copies a retired per-bot Claude home's transcripts into the real store without overwriting or touching credentials", () => {
  const w = world();
  const claude = path.join(w.baseDir, "bot_test", "claude");
  w.write(path.join(claude, "projects", "-work", "s1.jsonl"), "from-bot-home");
  w.write(path.join(claude, "projects", "-work", "s1", "subagents", "a.jsonl"), "sub");
  w.write(path.join(claude, "projects", "-work", "s2.jsonl"), "new");
  w.write(path.join(claude, "projects", "-work", ".credentials.json"), "secret");
  w.write(path.join(claude, ".credentials.json"), "secret");
  w.write(path.join(claude, "settings.json"), "{}");
  w.write(path.join(w.realHome, ".claude", "projects", "-work", "s1.jsonl"), "real-wins-longer-than-the-copy");

  const result = adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: claude });

  expect(result).toEqual({ copied: 2, skipped: 1 });
  expect(readFileSync(path.join(w.realHome, ".claude", "projects", "-work", "s1.jsonl"), "utf8")).toBe("real-wins-longer-than-the-copy");
  expect(readFileSync(path.join(w.realHome, ".claude", "projects", "-work", "s2.jsonl"), "utf8")).toBe("new");
  expect(readFileSync(path.join(w.realHome, ".claude", "projects", "-work", "s1", "subagents", "a.jsonl"), "utf8")).toBe("sub");
  expect(existsSync(path.join(w.realHome, ".claude", ".credentials.json"))).toBe(false);
  expect(existsSync(path.join(w.realHome, ".claude", "projects", "-work", ".credentials.json"))).toBe(false);
  expect(existsSync(path.join(w.realHome, ".claude", "settings.json"))).toBe(false);
  expect(adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: claude })).toEqual({ copied: 0, skipped: 3 });
});

it("refreshes a copy taken mid-turn once its source has grown, and never shortens a transcript", () => {
  const w = world();
  const claude = path.join(w.baseDir, "bot_test", "claude");
  const source = path.join(claude, "projects", "-work", "s.jsonl");
  const copy = path.join(w.realHome, ".claude", "projects", "-work", "s.jsonl");
  const input = { baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code" as const, homePath: claude };
  w.write(source, "line1\n");
  adoptProviderSessionsFs(input);
  w.write(source, "line1\nline2\n");
  expect(adoptProviderSessionsFs(input)).toEqual({ copied: 1, skipped: 0 });
  expect(readFileSync(copy, "utf8")).toBe("line1\nline2\n");
  w.write(source, "short\n");
  expect(adoptProviderSessionsFs(input)).toEqual({ copied: 0, skipped: 1 });
  expect(readFileSync(copy, "utf8")).toBe("line1\nline2\n");
});

it("copies Codex rollout files but not auth or config", () => {
  const w = world();
  const codex = path.join(w.baseDir, "bot_test", "codex");
  w.write(path.join(codex, "sessions", "2026", "12", "01", "rollout-1.jsonl"), "r");
  w.write(path.join(codex, "archived_sessions", "rollout-0.jsonl"), "a");
  w.write(path.join(codex, "auth.json"), "secret");
  w.write(path.join(codex, "config.toml"), "model='x'");

  expect(adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "codex", homePath: codex })).toEqual({ copied: 2, skipped: 0 });
  expect(existsSync(path.join(w.realHome, ".codex", "sessions", "2026", "12", "01", "rollout-1.jsonl"))).toBe(true);
  expect(existsSync(path.join(w.realHome, ".codex", "archived_sessions", "rollout-0.jsonl"))).toBe(true);
  expect(existsSync(path.join(w.realHome, ".codex", "auth.json"))).toBe(false);
  expect(existsSync(path.join(w.realHome, ".codex", "config.toml"))).toBe(false);
});

it("refuses to read sessions from outside the plugin's skill homes", () => {
  const w = world();
  w.write(path.join(w.temp, "elsewhere", "claude", "projects", "p", "s.jsonl"), "x");
  const input = { baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code" as const };
  expect(() => adoptProviderSessionsFs({ ...input, homePath: path.join(w.temp, "elsewhere", "claude") })).toThrow(/not a Bots Sidebar skill home/);
  expect(() => adoptProviderSessionsFs({ ...input, homePath: path.join(w.baseDir, "..", "real-home", ".claude") })).toThrow(/not a Bots Sidebar skill home/);
  expect(() => adoptProviderSessionsFs({ ...input, homePath: path.join(w.baseDir, "bot_test", "codex") })).toThrow(/not a Bots Sidebar skill home/);
});

it("serializes concurrent same-bot preparation without symlink races", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  await expect(Promise.all(Array.from({ length: 12 }, () => prepare(w.baseDir, w.realHome, ["alpha"])))).resolves.toHaveLength(12);
});

// macOS opens the login Keychain at $HOME/Library/Keychains, so a shadow HOME is only
// safe there while its Library is the real one.
it("on macOS, refuses a shadow HOME whose Library is not the real one", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, "Library", "Keychains", "login.keychain-db"), "");
  const result = await prepare(w.baseDir, w.realHome, ["alpha"], "bot_mac", {}, "darwin");
  expect(readlinkSync(path.join(result.home, "Library"))).toBe(path.join(w.realHome, "Library"));

  // A real folder in its place (left by an older version) is never replaced by a refresh.
  rmSync(path.join(result.home, "Library"));
  mkdirSync(path.join(result.home, "Library"));
  await expect(prepare(w.baseDir, w.realHome, ["alpha"], "bot_mac", {}, "darwin")).rejects.toThrow(/Library/);
  expect((await prepare(w.baseDir, w.realHome, ["alpha"], "bot_mac")).linkedSkills).toEqual(["alpha"]);
});

it("matches config/agents/bin/sync-skills YAML 1.2 Core Schema frontmatter parsing across accepted and adversarial cases", async () => {
  const largeDesc = "x".repeat(16_384); // > 8 KiB legacy readHead cap
  const deepNested = `${"[".repeat(135)}1${"]".repeat(135)}`;
  const aliasBomb = [
    "a: &a [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]",
    "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
    "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
    "d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
    "e: &e [*d, *d, *d, *d, *d, *d, *d, *d, *d, *d]",
    "f: &f [*e, *e, *e, *e, *e, *e, *e, *e, *e, *e]",
    "disable-model-invocation: true",
  ].join("\n");
  const accepted: Record<string, string> = {
    "plain-true": "---\nname: a\ndisable-model-invocation: true\n---\n# a\n",
    "comment-space": "---\nname: a\ndisable-model-invocation: true # slash\n---\n# a\n",
    "comment-tab": "---\nname: a\ndisable-model-invocation: true\t# slash\n---\n# a\n",
    "capital-true": "---\nname: a\ndisable-model-invocation: True\n---\n# a\n",
    "upper-true": "---\nname: a\ndisable-model-invocation: TRUE\n---\n# a\n",
    "tagged-bool-lower": "---\nname: a\ndisable-model-invocation: !!bool true\n---\n# a\n",
    "tagged-bool-cap": "---\nname: a\ndisable-model-invocation: !!bool True\n---\n# a\n",
    "tagged-bool-upper": "---\nname: a\ndisable-model-invocation: !!bool TRUE\n---\n# a\n",
    "verbatim-bool-tag": "---\nname: a\ndisable-model-invocation: !<tag:yaml.org,2002:bool> true\n---\n# a\n",
    "double-quoted-key": '---\nname: a\n"disable-model-invocation": true\n---\n# a\n',
    "single-quoted-key": "---\nname: a\n'disable-model-invocation': true\n---\n# a\n",
    "tagged-str-key": "---\nname: a\n!!str disable-model-invocation: true\n---\n# a\n",
    "explicit-complex-key": "---\n? disable-model-invocation\n: true\n---\n# a\n",
    "flow-map": "---\n{name: a, disable-model-invocation: true}\n---\n# a\n",
    "crlf": "---\r\nname: a\r\ndisable-model-invocation: true\r\n---\r\n# a\r\n",
    "eof-no-nl": "---\nname: a\ndisable-model-invocation: true\n---",
    "eof-cr": "---\nname: a\ndisable-model-invocation: true\n---\r",
    "over-8kib": `---\nname: a\ndescription: ${largeDesc}\ndisable-model-invocation: true\n---\n# a\n`,
    "indented-dashes-in-block": "---\nname: a\ndescription: |\n  ---\ndisable-model-invocation: true\n---\n# a\n",
    "dup-false-then-true": "---\ndisable-model-invocation: false\ndisable-model-invocation: true\n---\n",
    "dup-quoted-then-plain-true": '---\n"disable-model-invocation": "true"\ndisable-model-invocation: true\n---\n',
    "explicit-doc-end": "---\ndisable-model-invocation: true\n...\n---\n",
    "explicit-doc-end-comment": "---\ndisable-model-invocation: true\n...\n# trailing\n---\n",
    "anchored-plain-true": "---\ndisable-model-invocation: &flag true\n---\n",
    "alias-bomb-no-expansion": `---\n${aliasBomb}\n---\n`,
    "yaml-1.1-directive": "---\n%YAML 1.1\n--- \ndisable-model-invocation: true\n---\n",
    "yaml-1.2-directive": "---\n%YAML 1.2\n--- \ndisable-model-invocation: true\n---\n",
    "yaml-1.2-directive-tab-close": "---\n%YAML 1.2\n---\t\ndisable-model-invocation: true\n---\n",
    "tag-directive-valid": "---\n%TAG !e! tag:example.com,2000:a/\n--- \ndisable-model-invocation: true\n---\n",
    "tag-directive-pct-valid": "---\n%TAG !e! tag:example.com,2000:caf%C3%A9%20%23/\n--- \ndisable-model-invocation: true\n---\n",
    "tag-directive-underscore-handle": "---\n%TAG !a_b! !local-\n--- \ndisable-model-invocation: true\n---\n",
    "tab-after-key-colon": "---\ndisable-model-invocation:\ttrue\n---\n",
    "tab-before-inline-comment": "---\ndisable-model-invocation: true\t# slash\n---\n",
    "dquote-inline-tab": '---\nname: "a\tb"\ndisable-model-invocation: true\n---\n',
    "dquote-escaped-backslash-surrogate": '---\nname: "\\\\uD800"\ndisable-model-invocation: true\n---\n',
    "dquote-valid-astral-U": '---\nname: "\\U0001F680"\ndisable-model-invocation: true\n---\n',
    "squote-literal-surrogate": "---\nname: '\\uD800'\ndisable-model-invocation: true\n---\n",
    "dquote-multiline-percent": '---\n{"name": "a\n%YAML 1.2", "disable-model-invocation": true}\n---\n',
    "flow-trailing-comment-percent": "---\n{disable-model-invocation: true} # %not-a-directive\n---\n",
    "block-literal-second-line-tab": "---\ndesc: |\n  hello\n  \tworld\ndisable-model-invocation: true\n---\n",
    "block-literal-dash-tab-body": "---\ndesc: |\n  -\ta\ndisable-model-invocation: true\n---\n",
    "block-literal-explicit-indent-tab": "---\ndesc: |2\n  \thello\ndisable-model-invocation: true\n---\n",
    "flow-map-tab-indent": "---\n{name: a,\n\tdisable-model-invocation: true}\n---\n",
    "emoji-surrogate-pair": "---\nname: hi \u{1f680}\ndisable-model-invocation: true\n---\n",
    "nel-line-break": "---\nname: a\u0085disable-model-invocation: true\n---\n",
    "ls-line-break": "---\nname: a\u2028disable-model-invocation: true\n---\n",
    "cr-only-line-break": "---\nname: a\rdisable-model-invocation: true\n---\n",
  };
  const rejected: Record<string, string> = {
    "true-hash-note": "---\nname: a\ndisable-model-invocation: true#note\n---\n# a\n",
    "cap-true-hash-note": "---\nname: a\ndisable-model-invocation: True#note\n---\n# a\n",
    "upper-true-hash-note": "---\nname: a\ndisable-model-invocation: TRUE#note\n---\n# a\n",
    "bad-close-oops": "---\nname: a\ndisable-model-invocation: true\n---oops\n# a\n",
    "bad-close-space": "---\nname: a\ndisable-model-invocation: true\n--- \n# a\n",
    "bad-open-oops": "---oops\nname: a\ndisable-model-invocation: true\n---\n# a\n",
    "bad-open-space": "--- \nname: a\ndisable-model-invocation: true\n---\n# a\n",
    "bad-open-four": "----\nname: a\ndisable-model-invocation: true\n---\n# a\n",
    "bom-before-open": "\ufeff---\nname: a\ndisable-model-invocation: true\n---\n# a\n",
    "four-dashes-close": "---\nname: a\ndisable-model-invocation: true\n----\n# a\n",
    "close-cr-junk": "---\nname: a\ndisable-model-invocation: true\n---\rfoo\n",
    "close-ls-junk": "---\nname: a\ndisable-model-invocation: true\n---\u2028foo\n",
    "bare-cr-before-close": "---\nname: a\ndisable-model-invocation: true\r---\n",
    "unclosed": "---\nname: a\ndisable-model-invocation: true\n",
    "empty-fm-body-hr": "---\n---\ndisable-model-invocation: true\n---\n",
    "whitespace-only-fm": "---\n   \n---\ndisable-model-invocation: true\n---\n",
    "double-quoted": '---\nname: a\ndisable-model-invocation: "true"\n---\n# a\n',
    "single-quoted": "---\nname: a\ndisable-model-invocation: 'true'\n---\n# a\n",
    "tagged-str": "---\nname: a\ndisable-model-invocation: !!str true\n---\n# a\n",
    "tagged-bool-quoted": '---\nname: a\ndisable-model-invocation: !!bool "true"\n---\n# a\n',
    "custom-tag-value": "---\nname: a\ndisable-model-invocation: !custom true\n---\n# a\n",
    "custom-tag-key": "---\nname: a\n!custom disable-model-invocation: true\n---\n# a\n",
    "block-scalar-literal": "---\nname: a\ndisable-model-invocation: |\n  true\n---\n# a\n",
    "block-scalar-folded": "---\nname: a\ndisable-model-invocation: >\n  true\n---\n# a\n",
    "yaml11-yes": "---\nname: a\ndisable-model-invocation: yes\n---\n# a\n",
    "yaml11-Yes": "---\nname: a\ndisable-model-invocation: Yes\n---\n# a\n",
    "yaml11-on": "---\nname: a\ndisable-model-invocation: on\n---\n# a\n",
    "yaml11-ON": "---\nname: a\ndisable-model-invocation: ON\n---\n# a\n",
    "yaml11-y": "---\nname: a\ndisable-model-invocation: y\n---\n# a\n",
    "int-one": "---\nname: a\ndisable-model-invocation: 1\n---\n# a\n",
    "explicit-false": "---\nname: a\ndisable-model-invocation: false\n---\n# a\n",
    "nested": "---\nmetadata:\n  disable-model-invocation: true\n---\n# a\n",
    "multiline-quoted-desc": '---\nname: a\ndescription: "line1\ndisable-model-invocation: true\nline3"\n---\n# a\n',
    "body-only": "# a\n\ndisable-model-invocation: true\n",
    "after-fm": "---\nname: a\n---\ndisable-model-invocation: true\n",
    "misspelled": "---\ndisable-model-invocations: true\n---\n",
    "dup-true-then-false": "---\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\n",
    "dup-true-then-quoted": '---\ndisable-model-invocation: true\n"disable-model-invocation": "true"\n---\n',
    "alias-to-true": "---\na: &x true\ndisable-model-invocation: *x\n---\n",
    "merge-key": "---\nbase: &b\n  disable-model-invocation: true\n<<: *b\n---\n",
    "depth-over-128": `---\nnested: ${deepNested}\ndisable-model-invocation: true\n---\n`,
    "malformed-yaml": "---\nname: [unclosed\ndisable-model-invocation: true\n---\n",
    "tab-indent": "---\n\tdisable-model-invocation: true\n---\n",
    "multi-doc": "---\ndisable-model-invocation: true\n...\nother: 1\n---\n",
    "list-root": "---\n- disable-model-invocation: true\n---\n",
    "scalar-root": "---\ndisable-model-invocation\n---\n",
    "null-root": "---\nnull\n---\n",
    "non-printable-nul-comment": "---\ndisable-model-invocation: true # \u0000\n---\n",
    "non-printable-bel": "---\nname: a\u0007b\ndisable-model-invocation: true\n---\n",
    "non-printable-vt": "---\nname: a\u000bb\ndisable-model-invocation: true\n---\n",
    "non-printable-ff": "---\nname: a\u000cb\ndisable-model-invocation: true\n---\n",
    "non-printable-esc": "---\nname: a\u001bb\ndisable-model-invocation: true\n---\n",
    "non-printable-del": "---\nname: a\u007fb\ndisable-model-invocation: true\n---\n",
    "non-printable-c1-80": "---\nname: a\u0080b\ndisable-model-invocation: true\n---\n",
    "non-printable-c1-84": "---\nname: a\u0084b\ndisable-model-invocation: true\n---\n",
    "non-printable-c1-86": "---\nname: a\u0086b\ndisable-model-invocation: true\n---\n",
    "non-printable-c1-9f": "---\nname: a\u009fb\ndisable-model-invocation: true\n---\n",
    "non-printable-fffe": "---\nname: a\ufffeb\ndisable-model-invocation: true\n---\n",
    "non-printable-ffff": "---\nname: a\uffffb\ndisable-model-invocation: true\n---\n",
    "nel-mid-scalar": "---\nname: a\u0085b\ndisable-model-invocation: true\n---\n",
    "nel-mid-comment": "---\n# a\u0085b\ndisable-model-invocation: true\n---\n",
    "ls-mid-scalar": "---\nname: a\u2028b\ndisable-model-invocation: true\n---\n",
    "ps-mid-comment": "---\n# a\u2029b\ndisable-model-invocation: true\n---\n",
    "cr-only-mid-comment": "---\n# a\rb\ndisable-model-invocation: true\n---\n",
    "directive-yaml-1.0": "---\n%YAML 1.0\n--- \ndisable-model-invocation: true\n---\n",
    "directive-yaml-1.3": "---\n%YAML 1.3\n--- \ndisable-model-invocation: true\n---\n",
    "directive-yaml-2.0": "---\n%YAML 2.0\n--- \ndisable-model-invocation: true\n---\n",
    "directive-unknown": "---\n%FOO bar\n--- \ndisable-model-invocation: true\n---\n",
    "directive-dup-yaml-11-12": "---\n%YAML 1.1\n%YAML 1.2\n--- \ndisable-model-invocation: true\n---\n",
    "directive-dup-yaml-12-12": "---\n%YAML 1.2\n%YAML 1.2\n--- \ndisable-model-invocation: true\n---\n",
    "directive-dup-yaml-after-dots": "---\n...\n%YAML 1.1\n%YAML 1.2\n--- \ndisable-model-invocation: true\n---\n",
    "directive-dup-tag": "---\n%TAG !e! tag:example.com,2000:a/\n%TAG !e! tag:example.com,2000:b/\n--- \ndisable-model-invocation: true\n---\n",
    "tab-only-blank-line": "---\nname: a\n\t\ndisable-model-invocation: true\n---\n",
    "tab-only-first-line": "---\n\t\ndisable-model-invocation: true\n---\n",
    "tab-spaces-blank-line": "---\nname: a\n\t  \ndisable-model-invocation: true\n---\n",
    "tab-indented-comment": "---\n\t# comment\ndisable-model-invocation: true\n---\n",
    "tab-after-seq-dash": "---\nitems:\n  -\ta\ndisable-model-invocation: true\n---\n",
    "tab-after-seq-dash-space": "---\nitems:\n  - \ta\ndisable-model-invocation: true\n---\n",
    "tab-after-nested-seq-dash": "---\nitems:\n  - -\ta\ndisable-model-invocation: true\n---\n",
    "tab-after-qmark-indicator": "---\n?\tname\n: a\ndisable-model-invocation: true\n---\n",
    "tab-after-colon-indicator": "---\n? disable-model-invocation\n:\ttrue\n---\n",
    "space-tab-multiline-bool": "---\ndisable-model-invocation:\n  \ttrue\n---\n",
    "space-tab-multiline-str": "---\na:\n  \tb\ndisable-model-invocation: true\n---\n",
    "space-tab-nested-map": "---\na:\n  \tb: 1\ndisable-model-invocation: true\n---\n",
    "block-literal-auto-first-tab": "---\ndesc: |\n  \thello\ndisable-model-invocation: true\n---\n",
    "block-folded-auto-first-tab": "---\ndesc: >\n  \thello\ndisable-model-invocation: true\n---\n",
    "block-literal-auto-blank-tab": "---\ndesc: |\n  \t\n  hello\ndisable-model-invocation: true\n---\n",
    "block-literal-trailing-col0-tab": "---\ndesc: |\n  hello\n\t\ndisable-model-invocation: true\n---\n",
    "block-literal-explicit-col0-tab": "---\ndesc: |2\n\t\n  hello\ndisable-model-invocation: true\n---\n",
    "nested-space-tab-blank-line": "---\na:\n  b: 1\n  \t\ndisable-model-invocation: true\n---\n",
    "nested-space-tab-comment-line": "---\na:\n  b: 1\n \t# c\ndisable-model-invocation: true\n---\n",
    "dquote-surrogate-hi": '---\nname: "\\uD800"\ndisable-model-invocation: true\n---\n',
    "dquote-surrogate-lo": '---\nname: "\\udfff"\ndisable-model-invocation: true\n---\n',
    "dquote-surrogate-pair": '---\nname: "\\uD83D\\uDE80"\ndisable-model-invocation: true\n---\n',
    "dquote-surrogate-U": '---\nname: "\\U0000D800"\ndisable-model-invocation: true\n---\n',
    "dquote-triple-backslash-surrogate": '---\nname: "\\\\\\uD800"\ndisable-model-invocation: true\n---\n',
    "dquote-flow-surrogate": '---\n{name: "\\uD800", disable-model-invocation: true}\n---\n',
    "dquote-key-surrogate": '---\n"\\uD800": 1\ndisable-model-invocation: true\n---\n',
    "trailing-yaml-directive-after-dots": "---\ndisable-model-invocation: true\n...\n%YAML 1.2\n---\n",
    "trailing-tag-directive-after-dots": "---\ndisable-model-invocation: true\n...\n%TAG !e! tag:example.com,2000:a/\n---\n",
    "trailing-unknown-directive-after-dots": "---\ndisable-model-invocation: true\n...\n%FOO bar\n---\n",
    "tag-uri-unescaped-hash": "---\n%TAG !e! tag:example.com,2000:a#b\n--- \ndisable-model-invocation: true\n---\n",
    "tag-uri-bad-percent": "---\n%TAG !e! tag:example.com,2000:a%ZZb/\n--- \ndisable-model-invocation: true\n---\n",
    "tag-uri-short-percent": "---\n%TAG !e! tag:example.com,2000:a%2\n--- \ndisable-model-invocation: true\n---\n",
    "tag-uri-invalid-utf8-percent": "---\n%TAG !e! tag:example.com,2000:a%FF/\n--- \ndisable-model-invocation: true\n---\n",
    "tag-uri-angle-brackets": "---\n%TAG !e! tag:a<b>\n--- \ndisable-model-invocation: true\n---\n",
    "tag-handle-invalid-char": "---\n%TAG !a/b! tag:x\n--- \ndisable-model-invocation: true\n---\n",
  };
  // Inputs where TS fails closed even if CSafeLoader accepts (e.g. SafeLoader/YAML 1.2 rejects them).
  const failClosedRejected: Record<string, string> = {
    "directive-yaml-hash-nospace": "---\n%YAML 1.2#note\n--- \ndisable-model-invocation: true\n---\n",
    "plain-multiline-space-tab": "---\nname: a\n  \tb\ndisable-model-invocation: true\n---\n",
    "space-tab-blank-line": "---\nname: a\n  \t \ndisable-model-invocation: true\n---\n",
    "space-tab-comment-line": "---\nname: a\n  \t# comment\ndisable-model-invocation: true\n---\n",
  };

  for (const [name, md] of Object.entries(accepted)) {
    expect(isUserOnlySkillText(md), `expected accepted: ${name}`).toBe(true);
  }
  for (const [name, md] of Object.entries({ ...rejected, ...failClosedRejected })) {
    expect(isUserOnlySkillText(md), `expected rejected: ${name}`).toBe(false);
  }
  expect(isUserOnlySkillText("---\nname: a\ud800b\ndisable-model-invocation: true\n---\n"), "lone surrogate").toBe(false);
  expect(extractSkillFrontmatter("---\n---\nbody\n---\n")).toBe("");

  // Live differential oracle against config/agents/bin/sync-skills (both PyYAML and Ruby Psych when present).
  const syncSkillsPath = "/home/dhiyaan/Code/config/agents/bin/sync-skills";
  if (existsSync(syncSkillsPath)) {
    const corpus = { ...accepted, ...rejected };
    const allCases = { ...corpus, ...failClosedRejected };
    const py = `
import importlib.util, json, sys
from importlib.machinery import SourceFileLoader
spec = importlib.util.spec_from_loader("sync_skills_mod", SourceFileLoader("sync_skills_mod", sys.argv[1]))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
corpus = json.loads(sys.stdin.read())
out = {k: {"fm": mod.extract_frontmatter(v), "userOnly": mod.is_user_only_text(v)} for k, v in corpus.items()}
print(json.dumps(out))
`;
    const proc = spawnSync("python3", ["-c", py, syncSkillsPath], {
      input: JSON.stringify(allCases),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(proc.status, proc.stderr).toBe(0);
    const oracle = JSON.parse(proc.stdout) as Record<string, { fm: string | null; userOnly: boolean }>;
    for (const [name, md] of Object.entries(corpus)) {
      expect(extractSkillFrontmatter(md), `extract_frontmatter mismatch vs sync-skills for ${name}`).toBe(oracle[name]!.fm);
      expect(isUserOnlySkillText(md), `is_user_only_text mismatch vs sync-skills for ${name}`).toBe(oracle[name]!.userOnly);
    }
    for (const [name, md] of Object.entries(allCases)) {
      // Safety invariant: TS must never return true (auto-linking into every bot's shadow view) when sync-skills returns false.
      expect(isUserOnlySkillText(md) && !oracle[name]!.userOnly, `TS broader than sync-skills for ${name}`).toBe(false);
    }
  }

  // End-to-end check through prepareSkillHomeFs, including over-8KiB, over-2MiB, invalid UTF-8, dot-prefixed dirs, and symlinks.
  const w = world();
  const writeMd = (name: string, data: string | Buffer) => {
    const dir = path.join(w.realHome, ".agents", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), data);
    return dir;
  };
  writeMd("over-8kib", accepted["over-8kib"]!);
  writeMd("true-hash-note", rejected["true-hash-note"]!);
  writeMd("empty-fm-hr", rejected["empty-fm-body-hr"]!);
  writeMd("cap-true", accepted["capital-true"]!);
  writeMd("dup-false", rejected["dup-true-then-false"]!);
  writeMd("invalid-utf8", Buffer.concat([Buffer.from("---\ndisable-model-invocation: true\n---\n"), Buffer.from([0xff, 0xfe])]));
  writeMd("over-2mib", `---\ndescription: ${"z".repeat(2 * 1024 * 1024)}\ndisable-model-invocation: true\n---\n`);
  writeMd(".hidden-slash", accepted["plain-true"]!);
  // Directory named SKILL.md must never count as a skill.
  mkdirSync(path.join(w.realHome, ".agents", "skills", "dir-skill-md", "SKILL.md"), { recursive: true });
  // Internal SKILL.md symlink (stays inside skill dir) is allowed; escaping SKILL.md symlink is rejected.
  const internalDir = path.join(w.realHome, ".agents", "skills", "internal-link");
  w.write(path.join(internalDir, "docs", "real.md"), accepted["plain-true"]!);
  symlinkSync(path.join("docs", "real.md"), path.join(internalDir, "SKILL.md"));
  const outsideMd = path.join(w.temp, "outside-secret.md");
  w.write(outsideMd, accepted["plain-true"]!);
  const escapingDir = path.join(w.realHome, ".agents", "skills", "escaping-link");
  mkdirSync(escapingDir, { recursive: true });
  symlinkSync(outsideMd, path.join(escapingDir, "SKILL.md"));
  // Prefix-confusion attack: skill-dir sibling named "prefix-evil".
  const prefixSibling = path.join(w.realHome, ".agents", "skills", "prefix-evil");
  w.write(path.join(prefixSibling, "secret.md"), accepted["plain-true"]!);
  const prefixDir = path.join(w.realHome, ".agents", "skills", "prefix");
  mkdirSync(prefixDir, { recursive: true });
  symlinkSync(path.join(prefixSibling, "secret.md"), path.join(prefixDir, "SKILL.md"));
  // Named FIFO as SKILL.md must not hang or be discovered.
  const fifoDir = path.join(w.realHome, ".agents", "skills", "fifo-skill");
  mkdirSync(fifoDir, { recursive: true });
  const mkfifo = spawnSync("mkfifo", [path.join(fifoDir, "SKILL.md")]);

  const result = await prepare(w.baseDir, w.realHome, ["escaping-link", "dir-skill-md"]);
  expect(mkfifo.status).toBe(0);
  expect([...result.linkedSkills].sort()).toEqual(["cap-true", "internal-link", "over-8kib"]);
});

it("blocks credential symlink aliases, baseDir aliases, symlinked view roots, bad CODEX_HOME, and unsafe segments", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  const realCred = path.join(w.realHome, ".claude", ".credentials.json");
  w.write(realCred, "secret");
  symlinkSync(realCred, path.join(w.realHome, ".claude", "cred-alias.json"));
  symlinkSync("/nonexistent/auth.json", path.join(w.realHome, ".claude", "dangling-auth"));
  w.write(path.join(w.realHome, ".env"), "SECRET=1");
  symlinkSync(path.join(w.realHome, ".env"), path.join(w.realHome, "env-alias"));
  mkdirSync(w.baseDir, { recursive: true });
  symlinkSync(w.baseDir, path.join(w.realHome, "skill-homes-alias"));

  const res = await prepare(w.baseDir, w.realHome, ["alpha"], "bot_safe", { CODEX_HOME: "/tmp/bad\0codex" });
  expect(res.codexHome).toBe(path.join(w.realHome, ".codex"));
  expect(lstatSync(path.join(res.home, "env-alias"), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(path.join(res.home, "skill-homes-alias"), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(path.join(res.home, ".claude", "cred-alias.json"), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(path.join(res.home, ".claude", "dangling-auth"), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(path.join(res.root, "claude-config", "cred-alias.json"), { throwIfNoEntry: false })).toBeUndefined();

  // Pre-planted symlink at a managed view directory must throw without touching the victim directory.
  const victim = path.join(w.temp, "victim");
  mkdirSync(victim, { recursive: true });
  symlinkSync(path.join(w.temp, "keep-target"), path.join(victim, "keep-link"));
  mkdirSync(path.join(w.baseDir, "bot_sym"), { recursive: true });
  symlinkSync(victim, path.join(w.baseDir, "bot_sym", "home"));
  await expect(prepare(w.baseDir, w.realHome, ["alpha"], "bot_sym")).rejects.toThrow(/real directory/);
  expect(lstatSync(path.join(victim, "keep-link")).isSymbolicLink()).toBe(true);

  symlinkSync(victim, path.join(w.baseDir, "bot_root_sym"));
  await expect(prepare(w.baseDir, w.realHome, ["alpha"], "bot_root_sym")).rejects.toThrow(/real directory/);
  expect(lstatSync(path.join(victim, "keep-link")).isSymbolicLink()).toBe(true);

  for (const badBot of ["", "  ", "..", " .. ", "bot/x", "bot\nx", "bot\0x"]) {
    await expect(prepare(w.baseDir, w.realHome, [], badBot)).rejects.toThrow(/single path segment/);
  }
  for (const badSkill of ["", "..", " .. ", ".hidden", "a/b", "a\nb", "a\0b"]) {
    await expect(prepare(w.baseDir, w.realHome, [badSkill], "bot_safe")).rejects.toThrow();
  }
});

it("confines adoptProviderSessionsFs against symlinked bot/store roots, symlinked destinations, and hard links", () => {
  const w = world();
  const outside = path.join(w.temp, "outside");
  w.write(path.join(outside, "p", "stolen.jsonl"), "secret-outside");

  // Symlinked projects/ store root inside pinned home must never be copied.
  const symStore = path.join(w.baseDir, "bot_symstore", "claude");
  mkdirSync(symStore, { recursive: true });
  symlinkSync(outside, path.join(symStore, "projects"));
  expect(adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: symStore })).toEqual({ copied: 0, skipped: 0 });
  expect(existsSync(path.join(w.realHome, ".claude", "projects", "p", "stolen.jsonl"))).toBe(false);

  // Symlinked leaf and symlinked bot parent inside baseDir are rejected.
  const realBot = path.join(w.baseDir, "bot_real", "claude");
  w.write(path.join(realBot, "projects", "w", "s.jsonl"), "x".repeat(200));
  symlinkSync(path.join(w.baseDir, "bot_real"), path.join(w.baseDir, "bot_alias"));
  expect(() => adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: path.join(w.baseDir, "bot_alias", "claude") })).toThrow(/not a Bots Sidebar skill home/);
  mkdirSync(path.join(w.baseDir, "bot_leaf_alias"), { recursive: true });
  symlinkSync(realBot, path.join(w.baseDir, "bot_leaf_alias", "claude"));
  expect(() => adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: path.join(w.baseDir, "bot_leaf_alias", "claude") })).toThrow(/not a Bots Sidebar skill home/);
  expect(() => adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: `${realBot}\0` })).toThrow(/not a Bots Sidebar skill home/);

  // Symlinked destination file whose link path is shorter than source must never overwrite target.
  const victim = path.join(w.temp, "v.txt");
  w.write(victim, "intact");
  const destDir = path.join(w.realHome, ".claude", "projects", "w");
  mkdirSync(destDir, { recursive: true });
  symlinkSync(victim, path.join(destDir, "s.jsonl"));
  // Hard-linked destination file must never mutate its external peer.
  const peer = path.join(w.temp, "peer.jsonl");
  w.write(peer, "short");
  w.write(path.join(realBot, "projects", "w", "h.jsonl"), "much-longer-transcript-data");
  linkSync(peer, path.join(destDir, "h.jsonl"));
  // Symlinked file inside source is skipped.
  symlinkSync(victim, path.join(realBot, "projects", "w", "src-link.jsonl"));

  expect(adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "claude-code", homePath: realBot })).toEqual({ copied: 0, skipped: 2 });
  expect(readFileSync(victim, "utf8")).toBe("intact");
  expect(readFileSync(peer, "utf8")).toBe("short");
  expect(lstatSync(path.join(destDir, "src-link.jsonl"), { throwIfNoEntry: false })).toBeUndefined();

  // Symlinked real ~/.codex store is refused.
  const codexHome = path.join(w.baseDir, "bot_real", "codex");
  w.write(path.join(codexHome, "sessions", "r.jsonl"), "r");
  symlinkSync(outside, path.join(w.realHome, ".codex"));
  expect(() => adoptProviderSessionsFs({ baseDir: w.baseDir, realHome: w.realHome, providerId: "codex", homePath: codexHome })).toThrow(/symlink/);
});
