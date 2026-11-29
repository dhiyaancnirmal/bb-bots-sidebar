import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { prepareSkillHomeFs } from "../lib/skill-home-fs";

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

it("builds a Claude config home with only selected skills and shared non-credential configuration", async () => {
  const w = world();
  const alpha = w.skill(".agents", "alpha");
  const beta = w.skill(".claude", "beta");
  w.skill(".agents", "gamma");
  w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
  w.write(path.join(w.realHome, ".claude", "CLAUDE.md"), "rules");
  w.write(path.join(w.realHome, ".claude", "rules", "host.md"), "host");
  w.write(path.join(w.realHome, ".claude", "plugins", "plugin.json"), "{}");
  w.write(path.join(w.realHome, ".claude", ".credentials.json"), "secret");
  w.write(path.join(w.realHome, ".claude.json"), "{}");

  const result = await prepare(w.baseDir, w.realHome, ["alpha", "beta", "missing"]);

  expect(result.linkedSkills).toEqual(["alpha", "beta"]);
  expect(readlinkSync(path.join(result.claude, "skills", "alpha"))).toBe(alpha);
  expect(readlinkSync(path.join(result.claude, "skills", "beta"))).toBe(beta);
  expect(existsSync(path.join(result.claude, "skills", "gamma"))).toBe(false);
  for (const name of ["settings.json", "CLAUDE.md", "rules", "plugins", ".claude.json"]) {
    expect(lstatSync(path.join(result.claude, name)).isSymbolicLink(), name).toBe(true);
  }
  expect(existsSync(path.join(result.claude, ".credentials.json"))).toBe(false);
});

it("writes a private Codex config that disables unselected skills and regenerates as skills appear", async () => {
  const w = world();
  const alpha = w.skill(".agents", "alpha");
  w.skill(".agents", "gamma");
  w.skill(".codex", "delta");
  w.write(path.join(w.realHome, ".codex", "config.toml"), 'model = "test"\n');
  w.write(path.join(w.realHome, ".codex", "auth.json"), "secret");

  const result = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const config = readFileSync(path.join(result.codex, "config.toml"), "utf8");

  expect(config.startsWith('model = "test"\n')).toBe(true);
  expect(config).toContain(`path = ${JSON.stringify(path.join(w.realHome, ".agents", "skills", "gamma", "SKILL.md"))}`);
  expect(config).toContain(`path = ${JSON.stringify(path.join(w.realHome, ".codex", "skills", "delta", "SKILL.md"))}`);
  expect(config).not.toContain(path.join(w.realHome, ".agents", "skills", "alpha", "SKILL.md"));
  expect(result.codexHiddenCount).toBe(2);
  expect(statSync(path.join(result.codex, "config.toml")).mode & 0o777).toBe(0o600);
  expect(readlinkSync(path.join(result.codex, "skills", "alpha"))).toBe(alpha);
  expect(existsSync(path.join(result.codex, "skills", "gamma"))).toBe(false);
  expect(existsSync(path.join(result.codex, "skills", "delta"))).toBe(false);
  expect(existsSync(path.join(result.codex, "auth.json"))).toBe(false);

  w.skill(".agents", "epsilon");
  const refreshed = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const regenerated = readFileSync(path.join(refreshed.codex, "config.toml"), "utf8");
  expect(regenerated).toContain(path.join(w.realHome, ".agents", "skills", "epsilon", "SKILL.md"));
  expect(refreshed.codexHiddenCount).toBe(3);
});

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

it("updates skills in place while preserving provider sessions and user files", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  w.skill(".agents", "beta");
  const first = await prepare(w.baseDir, w.realHome, ["alpha"]);
  const preserved = [
    path.join(first.claude, "projects", "project", "session.json"),
    path.join(first.claude, "sessions", "session.json"),
    path.join(first.codex, "sessions", "rollout.jsonl"),
    path.join(first.home, "custom.txt"),
    path.join(first.home, ".claude", "user-created.json"),
  ];
  for (const file of preserved) w.write(file, "keep");

  const second = await prepare(w.baseDir, w.realHome, ["beta"]);

  expect(existsSync(path.join(second.claude, "skills", "alpha"))).toBe(false);
  expect(lstatSync(path.join(second.claude, "skills", "beta")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(second.codex, "skills", "alpha"))).toBe(false);
  expect(lstatSync(path.join(second.codex, "skills", "beta")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(second.home, ".agents", "skills", "alpha"))).toBe(false);
  expect(lstatSync(path.join(second.home, ".agents", "skills", "beta")).isSymbolicLink()).toBe(true);
  for (const file of preserved) expect(readFileSync(file, "utf8"), file).toBe("keep");
});

it("serializes concurrent same-bot preparation without symlink races", async () => {
  const w = world();
  w.skill(".agents", "alpha");
  await expect(Promise.all(Array.from({ length: 12 }, () => prepare(w.baseDir, w.realHome, ["alpha"])))).resolves.toHaveLength(12);
});
