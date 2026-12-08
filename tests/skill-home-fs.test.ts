import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { adoptProviderSessionsFs, prepareSkillHomeFs } from "../lib/skill-home-fs";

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
