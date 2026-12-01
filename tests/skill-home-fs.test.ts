import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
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
  const skill = (root: ".agents" | ".claude" | ".codex", name: string) => {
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

const prepare = (baseDir: string, realHome: string, skillNames: string[], botId = "bot_test") =>
  prepareSkillHomeFs({ baseDir, realHome, botId, skillNames });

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

it("builds only the Devin home: no Claude or Codex directories that could be mistaken for a login", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.write(path.join(w.realHome, ".claude", ".credentials.json"), "secret");
  w.write(path.join(w.realHome, ".codex", "auth.json"), "secret");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);

  expect(Object.keys(result).sort()).toEqual(["home", "linkedSkills", "root"]);
  expect(existsSync(path.join(result.root, "claude"))).toBe(false);
  expect(existsSync(path.join(result.root, "codex"))).toBe(false);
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
