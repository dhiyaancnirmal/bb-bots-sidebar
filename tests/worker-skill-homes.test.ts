import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import type { BotMetadata } from "../contract";
import {
  computeSkillSetHash,
  extractSkillFrontmatter,
  isUserOnlySkillText,
  prepareSkillHomeFs,
  prepareWorkerSkillHomeFs,
  pruneWorkerSkillHomesFs,
  resolveWorkerPresetSkillsFs,
} from "../lib/skill-home-fs";
import { extractPromptPreset, extractPromptSkills, parsePromptSkills, SKILL_LINE_AWK } from "../lib/skills-guard-script";
import { SPAWN_GUARD_ENV_NAMES } from "../lib/spawn-guard";
import { avatar, backend, project, request } from "./backend-fixture";

const cleanups: string[] = [];
const hosts: Awaited<ReturnType<typeof backend>>[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createWorld() {
  const temp = mkdtempSync(path.join(tmpdir(), "bots-worker-skill-homes-"));
  cleanups.push(temp);
  const realHome = path.join(temp, "real-home");
  const baseDir = path.join(temp, "skill-homes");
  mkdirSync(realHome, { recursive: true });
  const write = (file: string, content = "x") => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const writeSkill = (root: string, name: string, options: { description?: string; userOnly?: boolean } = {}) => {
    const dir = path.join(realHome, root, "skills", name);
    const description = options.description ?? `Skill ${name} description for prompt sizing.`;
    const extra = options.userOnly ? "disable-model-invocation: true\n" : "";
    write(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${extra}---\n\n# ${name}\n`);
    return dir;
  };
  return { temp, realHome, baseDir, write, writeSkill };
}

function measureAutoVisibleTokens(skillsDir: string): { autoCount: number; userOnlyCount: number; chars: number; bytes: number; tokens: number } {
  let autoCount = 0;
  let userOnlyCount = 0;
  let chars = 0;
  let bytes = 0;
  for (const name of readdirSync(skillsDir)) {
    if (name.startsWith(".")) continue;
    const text = readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
    if (isUserOnlySkillText(text)) {
      userOnlyCount += 1;
      continue;
    }
    autoCount += 1;
    const fm = extractSkillFrontmatter(text) ?? "";
    const parsedName = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^"|"$/g, "") ?? name;
    const parsedDesc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^"|"$/g, "") ?? "";
    chars += parsedName.length + parsedDesc.length;
    bytes += Buffer.byteLength(parsedName, "utf8") + Buffer.byteLength(parsedDesc, "utf8");
  }
  return { autoCount, userOnlyCount, chars, bytes, tokens: Math.ceil(chars / 4) };
}

function runAwkOracle(prompt: string): { hasSkillsDeclaration: boolean; skills: string[] } {
  const proc = spawnSync("awk", [SKILL_LINE_AWK], {
    input: `${prompt}\n`,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 10_000,
  });
  expect(proc.status, proc.stderr).toBe(0);
  const lines = proc.stdout.split("\n").filter((line) => line.length > 0);
  return {
    hasSkillsDeclaration: lines.includes("@"),
    skills: lines.filter((line) => line !== "@"),
  };
}

describe("CommonMark Skills: parser parity with SKILL_LINE_AWK", () => {
  const corpus: ReadonlyArray<[string, string]> = [
    ["plain prompt with no skills", "Fix the login redirect bug and add a regression test."],
    ["inline comma list with parens and lowercase and", "Goal: ship it.\nSkills: worker, ui-smells (on the diff) and tasks"],
    ["uppercase AND stays inside first token boundary", "Skills: alpha AND beta, gamma"],
    ["tab-separated and + separators", "\tSkills:\talpha\tand\tbeta; gamma/delta+epsilon"],
    ["bold markup, bullet, backticks, qualified skill", "- **Skills:** `Worker`; `bb-global-skills:tasks`"],
    ["required skills inline", "* **Required skills**: `worker`, `test-audit.`"],
    ["empty Skills line with whitespace only", "Skills:    \nDo the work."],
    ["Skills line with only parenthetical note", "Skills: (none needed)"],
    ["Skills section with bullet items and trailing heading", "## Goal\nx\n## Required skills\n- worker\n- ui-smells (rendered)\n## Checks\n- fake-skill"],
    ["Skills section followed by blank line and prose + list (GRAIL-30)", "## Skills\nworker, ui-smells (web). Opus high.\n\nLoad each skill first.\n- tasks\n## Acceptance\n- other"],
    ["Skills section with blank line before first item", "## Skills\n\n1. worker\n2) test-audit\n"],
    ["consecutive Skills headings fall through", "## Skills\n## Required skills:\n- worker\n"],
    ["4-space indented heading is code, not a section", "    ## Skills\n    - fake\n"],
    ["backtick and tilde fences skipped", "Skills: worker\n```\nSkills: fake-a\n```\n~~~\nSkills: fake-b\n~~~"],
    ["mismatched tilde inside backtick fence does not close fence", "Goal: x\n```markdown\n~~~\nSkills: spoofed\n```\n"],
    ["4-backtick outer fence ignores 3-backtick inner close", "````md\n```\nSkills: spoofed\n````\nSkills: real-one"],
    ["inline triple-backtick code does not open a fence", "```inline```\nSkills: real-one"],
    ["tilde with info containing tilde still opens fence", "~~~info~~~\nSkills: spoofed\n~~~\nSkills: real-two"],
    ["CRLF line endings", "## Skills\r\n- worker\r\n- test-audit\r\n\r\nDo it.\r\n"],
    ["duplicates preserve first-seen order", "Skills: Beta, alpha, BETA, gamma\nSkills: alpha, delta"],
    ["non-ASCII text before skills line keeps offsets exact", "İstanbul note\nSkills: worker, test-audit\n"],
    ["only fenced Skills line produces no declaration", "Repro:\n```txt\nSkills: worker\n```\n"],
    ["trailing dots and colons trimmed", "Skills: worker., test-audit:, foo.bar.."],
  ];

  it.each(corpus)("matches awk oracle for %s", (_label, prompt) => {
    const actual = parsePromptSkills(prompt);
    const expected = runAwkOracle(prompt);
    expect(actual).toEqual(expected);
    expect(extractPromptSkills(prompt)).toEqual(expected.skills);
  });

  it("extracts explicit unfenced Preset: headers and ignores fenced or prose lines", () => {
    expect(extractPromptPreset("Preset: code\nDo work")).toBe("code");
    expect(extractPromptPreset("- **Worker preset:** `UI-Web`  \nBody")).toBe("ui-web");
    expect(extractPromptPreset("```md\nPreset: fake\n```\nPreset: perf")).toBe("perf");
    expect(extractPromptPreset("Preset: `mismatched\nDo work")).toBeNull();
    expect(extractPromptPreset("Preset: dark mode please\nDo work")).toBeNull();
    expect(extractPromptPreset("```\nPreset: code\n```")).toBeNull();
  });
});

describe("prepareWorkerSkillHomeFs", () => {
  it("isolates to named skills + user-only / skills, leaves auth/sessions untouched, and cuts auto-visible tokens >= 85%", async () => {
    const w = createWorld();
    const longDesc = "Detailed guidance for executing specialized domain workflows across repositories and verifying real outputs safely. ".repeat(3).trim();
    for (let i = 1; i <= 60; i += 1) {
      w.writeSkill(".agents", `auto-${String(i).padStart(2, "0")}`, { description: `${longDesc} (#${i})` });
    }
    const mixedDir = w.writeSkill(".agents", "MyMixed", { description: "Mixed case auto skill." });
    const claudeOnlyDir = w.writeSkill(".claude", "claude-only", { description: "Claude-root auto skill." });
    for (let i = 1; i <= 8; i += 1) {
      w.writeSkill(".agents", `slash-${i}`, { description: `User-only slash skill ${i}.`, userOnly: true });
    }
    // Auth, session stores, and symlink aliases across providers.
    const realCred = path.join(w.realHome, ".claude", ".credentials.json");
    w.write(realCred, "secret-claude");
    symlinkSync(realCred, path.join(w.realHome, ".claude", "cred-alias.json"));
    w.write(path.join(w.realHome, ".claude", "settings.json"), '{"theme":"dark"}');
    w.write(path.join(w.realHome, ".claude", "projects", "-repo", "sess.jsonl"), '{"ok":true}\n');
    w.write(path.join(w.realHome, ".claude.json"), "{}");
    w.write(path.join(w.realHome, ".codex", "auth.json"), "secret-codex");
    w.write(path.join(w.realHome, ".codex", ".credentials.json"), "secret-codex-2");
    w.write(path.join(w.realHome, ".codex", "config.toml"), 'model = "gpt-6.2-sol"\n');
    w.write(path.join(w.realHome, ".codex", "sessions", "rollout.jsonl"), "{}\n");
    w.write(path.join(w.realHome, ".env"), "SECRET=1");
    symlinkSync(path.join(w.realHome, ".env"), path.join(w.realHome, "env-alias"));
    w.write(path.join(w.realHome, "credentials.json"), "secret-root");
    w.write(path.join(w.realHome, ".agent-reach", "config.yaml"), "host-state");
    w.write(path.join(w.realHome, ".gemini", "config", "mcp_config.json"), "{}");
    w.writeSkill(path.join(".gemini", "config"), "gemini-unselected", { description: "Must be hidden." });
    w.write(path.join(w.realHome, "Library", "Keychains", "login.keychain-db"), "kc");
    w.write(path.join(w.realHome, ".agents", "bin", "task-skills"), "#!/bin/sh\n");

    const beforeAgents = measureAutoVisibleTokens(path.join(w.realHome, ".agents", "skills"));
    expect(beforeAgents.autoCount).toBe(61);
    expect(beforeAgents.userOnlyCount).toBe(8);

    const requested = ["auto-01", "auto-02", "auto-03", "mymixed", "claude-only"];
    const result = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: requested,
      platform: "darwin",
    });
    expect(result).not.toBeNull();
    expect(result!.cacheHit).toBe(false);
    expect(result!.contentHash).toMatch(/^[0-9a-f]{32}$/);
    expect(result!.root).toBe(path.join(w.baseDir, "workers", `w_${result!.contentHash}`));
    expect(result!.matchedRequested).toEqual(["MyMixed", "auto-01", "auto-02", "auto-03", "claude-only"]);
    expect(result!.userOnlySkills).toEqual(Array.from({ length: 8 }, (_, i) => `slash-${i + 1}`));

    const expectedEntries = [...result!.matchedRequested, ...result!.userOnlySkills].sort();
    for (const dir of [path.join(result!.home, ".agents", "skills"), path.join(result!.claude!.configDir, "skills")]) {
      expect(readdirSync(dir).sort()).toEqual(expectedEntries);
      expect(readlinkSync(path.join(dir, "MyMixed"))).toBe(mixedDir);
      expect(readlinkSync(path.join(dir, "claude-only"))).toBe(claudeOnlyDir);
    }

    // Auth & session invariants across all 4 providers.
    expect(result!.codexHome).toBe(path.join(w.realHome, ".codex"));
    expect(result!.claude).toEqual({ configDir: path.join(result!.root, "claude-config"), secureStorageDir: "" });
    expect(readlinkSync(path.join(result!.claude!.configDir, "projects"))).toBe(path.join(w.realHome, ".claude", "projects"));
    expect(readlinkSync(path.join(result!.claude!.configDir, ".claude.json"))).toBe(path.join(w.realHome, ".claude.json"));
    expect(readlinkSync(path.join(result!.home, "Library"))).toBe(path.join(w.realHome, "Library"));
    expect(readlinkSync(path.join(result!.home, ".gemini", "antigravity-cli"))).toBe(path.join(w.realHome, ".gemini", "antigravity-cli"));
    expect(readlinkSync(path.join(result!.home, ".agents", "bin"))).toBe(path.join(w.realHome, ".agents", "bin"));
    for (const forbidden of [
      path.join(result!.home, ".env"),
      path.join(result!.home, "env-alias"),
      path.join(result!.home, "credentials.json"),
      path.join(result!.home, ".agent-reach"),
      path.join(result!.home, ".claude", ".credentials.json"),
      path.join(result!.home, ".claude", "cred-alias.json"),
      path.join(result!.home, ".claude", "skills"),
      path.join(result!.home, ".codex", "auth.json"),
      path.join(result!.home, ".codex", ".credentials.json"),
      path.join(result!.home, ".codex", "skills"),
      path.join(result!.home, ".gemini", "config", "skills"),
      path.join(result!.claude!.configDir, ".credentials.json"),
      path.join(result!.claude!.configDir, "cred-alias.json"),
    ]) {
      expect(lstatSync(forbidden, { throwIfNoEntry: false }), forbidden).toBeUndefined();
    }

    // Verify >= 85% reduction in auto-visible prompt tokens.
    const after = measureAutoVisibleTokens(path.join(result!.home, ".agents", "skills"));
    expect(after.autoCount).toBe(5);
    expect(after.userOnlyCount).toBe(8);
    const reductionPct = (1 - after.tokens / beforeAgents.tokens) * 100;
    expect(reductionPct).toBeGreaterThanOrEqual(85);
  });

  it("reuses content-hashed cache for reordered/duplicate lists and invalidates when user-only flags or roots change", async () => {
    const w = createWorld();
    const alpha = w.writeSkill(".agents", "alpha");
    w.writeSkill(".agents", "beta");
    const toggleDir = w.writeSkill(".agents", "toggle", { userOnly: false });
    const movableClaude = w.writeSkill(".claude", "movable");

    const first = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["beta", "alpha", "movable"],
    });
    expect(first!.cacheHit).toBe(false);
    const alphaLinkIno = lstatSync(path.join(first!.home, ".agents", "skills", "alpha")).ino;

    const second = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["ALPHA", "movable", "beta", "alpha"],
    });
    expect(second!.cacheHit).toBe(true);
    expect(second!.contentHash).toBe(first!.contentHash);
    expect(second!.root).toBe(first!.root);
    expect(lstatSync(path.join(second!.home, ".agents", "skills", "alpha")).ino).toBe(alphaLinkIno);
    expect(readlinkSync(path.join(second!.home, ".agents", "skills", "movable"))).toBe(movableClaude);
    expect(readlinkSync(path.join(second!.home, ".agents", "skills", "alpha"))).toBe(alpha);

    // Flipping an unselected skill to user-only invalidates the content hash without mutating the old view.
    writeFileSync(path.join(toggleDir, "SKILL.md"), "---\nname: toggle\ndisable-model-invocation: true\n---\n# toggle\n");
    const third = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["alpha", "beta", "movable"],
    });
    expect(third!.cacheHit).toBe(false);
    expect(third!.contentHash).not.toBe(first!.contentHash);
    expect(third!.userOnlySkills).toEqual(["toggle"]);
    expect(existsSync(path.join(first!.home, ".agents", "skills", "toggle"))).toBe(false);
    expect(existsSync(path.join(third!.home, ".agents", "skills", "toggle"))).toBe(true);

    // Moving a requested skill into a higher-precedence root changes the target and hash.
    const movableAgents = w.writeSkill(".agents", "movable");
    const fourth = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["alpha", "beta", "movable"],
    });
    expect(fourth!.contentHash).not.toBe(third!.contentHash);
    expect(readlinkSync(path.join(fourth!.home, ".agents", "skills", "movable"))).toBe(movableAgents);

    // `requireMatch: true` with unknown names creates zero cache entries.
    const beforeDirs = readdirSync(path.join(w.baseDir, "workers")).sort();
    const unmatched = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["nonexistent-one", "nonexistent-two"],
      requireMatch: true,
    });
    expect(unmatched).toBeNull();
    expect(readdirSync(path.join(w.baseDir, "workers")).sort()).toEqual(beforeDirs);
  });

  it("resolves version-1 worker-presets.json inheritance and fails closed on unsafe/invalid files", async () => {
    const w = createWorld();
    w.writeSkill(".agents", "worker");
    w.writeSkill(".agents", "test-audit");
    w.writeSkill(".agents", "extra");
    const presetsFile = path.join(w.realHome, ".agents", "worker-presets.json");
    w.write(presetsFile, JSON.stringify({
      version: 1,
      presets: {
        base: { kind: "role", skills: ["worker", "test-audit"] },
        child: { kind: "variety", extends: "base", skills: ["test-audit", "extra"] },
        cycleA: { kind: "variety", extends: "cycleB", skills: ["worker"] },
        cycleB: { kind: "variety", extends: "cycleA", skills: ["worker"] },
        badSkill: { kind: "role", skills: ["../escape"] },
      },
    }));

    expect(resolveWorkerPresetSkillsFs(w.realHome, "child")).toEqual(["worker", "test-audit", "extra"]);
    expect(resolveWorkerPresetSkillsFs(w.realHome, "unknown")).toBeNull();
    expect(resolveWorkerPresetSkillsFs(w.realHome, "constructor")).toBeNull();
    expect(resolveWorkerPresetSkillsFs(w.realHome, "__proto__")).toBeNull();
    expect(resolveWorkerPresetSkillsFs(w.realHome, "cycleA")).toBeNull();
    expect(resolveWorkerPresetSkillsFs(w.realHome, "badSkill")).toBeNull();

    const prepared = await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: [],
      presetName: "child",
    });
    expect(prepared!.matchedRequested).toEqual(["extra", "test-audit", "worker"]);
    expect(await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: [],
      presetName: "missing",
    })).toBeNull();

    // Escaping symlink for worker-presets.json must be rejected.
    const outside = path.join(w.temp, "outside-presets.json");
    w.write(outside, JSON.stringify({ version: 1, presets: { base: { kind: "role", skills: ["worker"] } } }));
    rmSync(presetsFile);
    symlinkSync(outside, presetsFile);
    expect(resolveWorkerPresetSkillsFs(w.realHome, "base")).toBeNull();

    // FIFO must never block.
    rmSync(presetsFile);
    expect(spawnSync("mkfifo", [presetsFile]).status).toBe(0);
    expect(resolveWorkerPresetSkillsFs(w.realHome, "base")).toBeNull();
  });

  it("handles concurrent spawns atomically, recovers missing .ready markers, and enforces symlink-jail hardening", async () => {
    const w = createWorld();
    const alpha = w.writeSkill(".agents", "alpha");
    w.writeSkill(".agents", "beta");
    w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");

    // 12 concurrent calls sharing identical and distinct skill sets converge with no orphaned .tmp-* dirs.
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["alpha"] })),
      ...Array.from({ length: 4 }, () => prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["alpha", "beta"] })),
    ]);
    const alphaResults = results.slice(0, 8);
    const abResults = results.slice(8);
    expect(new Set(alphaResults.map((r) => r!.contentHash)).size).toBe(1);
    expect(alphaResults.filter((r) => !r!.cacheHit)).toHaveLength(1);
    expect(alphaResults.filter((r) => r!.cacheHit)).toHaveLength(7);
    expect(new Set(abResults.map((r) => r!.contentHash)).size).toBe(1);
    expect(alphaResults[0]!.contentHash).not.toBe(abResults[0]!.contentHash);
    expect(readdirSync(path.join(w.baseDir, "workers")).filter((name) => name.startsWith(".tmp-"))).toEqual([]);

    // Removing .ready reports cacheHit: false once and restores .ready.
    const readyPath = path.join(alphaResults[0]!.root, ".ready");
    rmSync(readyPath);
    const recovered = await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["alpha"] });
    expect(recovered!.cacheHit).toBe(false);
    expect(existsSync(readyPath)).toBe(true);
    const hitAgain = await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["alpha"] });
    expect(hitAgain!.cacheHit).toBe(true);

    // Symlink alias to baseDir/workers inside realHome must never be linked into shadow HOME.
    symlinkSync(path.join(w.baseDir, "workers"), path.join(w.realHome, "workers-alias"));
    const withAlias = await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["alpha"] });
    expect(lstatSync(path.join(withAlias!.home, "workers-alias"), { throwIfNoEntry: false })).toBeUndefined();

    // Escaping SKILL.md symlink is ignored.
    const outsideMd = path.join(w.temp, "outside.md");
    w.write(outsideMd, "---\ndisable-model-invocation: true\n---\n# secret\n");
    const escapingDir = path.join(w.realHome, ".agents", "skills", "escaping");
    mkdirSync(escapingDir, { recursive: true });
    symlinkSync(outsideMd, path.join(escapingDir, "SKILL.md"));
    expect(await prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["escaping"],
      requireMatch: true,
    })).toBeNull();

    // Pre-planted symlink at target w_<hash> throws without modifying victim.
    const victim = path.join(w.temp, "victim");
    mkdirSync(victim, { recursive: true });
    w.write(path.join(victim, "keep.txt"), "safe");
    const targetHash = computeSkillSetHash(new Map([["beta", path.join(w.realHome, ".agents", "skills", "beta")]]));
    symlinkSync(victim, path.join(w.baseDir, "workers", `w_${targetHash}`));
    await expect(prepareWorkerSkillHomeFs({
      baseDir: w.baseDir,
      realHome: w.realHome,
      skillNames: ["beta"],
    })).rejects.toThrow(/real directory/);
    expect(readFileSync(path.join(victim, "keep.txt"), "utf8")).toBe("safe");
    expect(readlinkSync(path.join(alphaResults[0]!.home, ".agents", "skills", "alpha"))).toBe(alpha);
  });

  it("prunes stale worker homes and orphaned .tmp dirs without touching bot homes, symlinks, or real skills", async () => {
    const w = createWorld();
    const s1 = w.writeSkill(".agents", "s1");
    w.writeSkill(".agents", "s2");
    w.writeSkill(".agents", "s3");
    w.writeSkill(".agents", "s4");

    // Sibling per-bot home must never be touched by worker pruning.
    const botHome = await prepareSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, botId: "bot_keep", skillNames: ["s1"] });

    const t0 = 1_700_000_000_000;
    const h1 = (await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["s1"], cache: { nowMs: t0 } }))!;
    const h2 = (await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["s2"], cache: { nowMs: t0 + 1_000 } }))!;
    const h3 = (await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["s3"], cache: { nowMs: t0 + 2_000 } }))!;
    const h4 = (await prepareWorkerSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, skillNames: ["s4"], cache: { nowMs: t0 + 3_000 } }))!;

    const workersDir = path.join(w.baseDir, "workers");
    const staleTmp = path.join(workersDir, ".tmp-stale");
    const freshTmp = path.join(workersDir, ".tmp-fresh");
    mkdirSync(staleTmp, { recursive: true });
    mkdirSync(freshTmp, { recursive: true });
    utimesSync(staleTmp, new Date(t0), new Date(t0));
    utimesSync(freshTmp, new Date(t0 + 7_200_000 - 60_000), new Date(t0 + 7_200_000 - 60_000));

    // Symlink placed inside workers/ must never be followed or removed.
    const externalDir = path.join(w.temp, "external");
    w.write(path.join(externalDir, "precious.txt"), "intact");
    symlinkSync(externalDir, path.join(workersDir, `w_${"f".repeat(32)}`));

    // Protect h1 via `keep` even though it is the oldest; maxEntries = 2 should keep h1 + h4 and evict h2 + h3.
    const pruned = pruneWorkerSkillHomesFs({
      baseDir: w.baseDir,
      keep: path.basename(h1.root),
      maxEntries: 2,
      minAgeMs: 60_000,
      maxAgeMs: 24 * 60 * 60 * 1000,
      tmpMaxAgeMs: 10 * 60 * 1000,
      nowMs: t0 + 7_200_000,
    });
    expect(pruned.kept).toBe(2);
    expect(pruned.removed.sort()).toEqual([".tmp-stale", path.basename(h2.root), path.basename(h3.root)].sort());
    expect(existsSync(h1.root)).toBe(true);
    expect(existsSync(h4.root)).toBe(true);
    expect(existsSync(h2.root)).toBe(false);
    expect(existsSync(h3.root)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(botHome.root)).toBe(true);
    expect(readFileSync(path.join(externalDir, "precious.txt"), "utf8")).toBe("intact");
    expect(readFileSync(path.join(s1, "SKILL.md"), "utf8")).toContain("# s1");
  });
});

describe("end-to-end provider env integration for worker shadow skill homes", () => {
  function catalogEntry(id: string, name: string, filePath: string, scope: "bb-user" | "provider-user" | "plugin" | "project" = "provider-user") {
    return {
      id,
      name,
      description: null,
      filePath,
      manageable: false,
      pluginId: scope === "plugin" ? "bb-core" : null,
      providers: [],
      registrySkillId: null,
      scope,
    };
  }

  async function setupIntegration({ failWorkerHost = false } = {}) {
    const w = createWorld();
    const skillNames = ["coord-only", "worker", "ui-smells", "animate", "test-audit", "better-interface", "unused-a", "unused-b"];
    for (const name of skillNames) w.writeSkill(".agents", name);
    w.writeSkill(".agents", "user-slash", { userOnly: true });
    w.write(path.join(w.realHome, ".claude", "settings.json"), "{}");
    w.write(path.join(w.realHome, ".claude", ".credentials.json"), "secret");
    w.write(path.join(w.realHome, ".codex", "auth.json"), "secret");
    w.write(path.join(w.realHome, ".agents", "worker-presets.json"), JSON.stringify({
      version: 1,
      presets: { code: { kind: "role", skills: ["worker", "test-audit"] } },
    }));

    const calls: ExperimentalFakeHostRpcCall[] = [];
    const host = await backend([project()], {
      experimental_callHostRpc(call) {
        if (call.method === "prepareSpawnGuard") return { wrapper: "/host-data/bot-bin/bb", realCli: "/opt/bb/bb" };
        calls.push(call);
        if (call.method === "prepareSkillHome") {
          const input = call.input as { botId: string; skillNames: string[] };
          return prepareSkillHomeFs({ baseDir: w.baseDir, realHome: w.realHome, botId: input.botId, skillNames: input.skillNames });
        }
        if (call.method === "prepareWorkerSkillHome") {
          if (failWorkerHost) throw new Error("host offline");
          const input = call.input as { skillNames: string[]; presetName?: string; requireMatch?: boolean };
          return prepareWorkerSkillHomeFs({
            baseDir: w.baseDir,
            realHome: w.realHome,
            skillNames: input.skillNames,
            ...(input.presetName !== undefined ? { presetName: input.presetName } : {}),
            ...(input.requireMatch !== undefined ? { requireMatch: input.requireMatch } : {}),
          });
        }
        throw new Error(`unexpected method ${call.method}`);
      },
    });
    hosts.push(host);
    host.harness.inspection.sdk.stub("skills.list", async () => ({
      skills: [
        ...skillNames.map((name) => catalogEntry(`skill-${name}`, name, path.join(w.realHome, ".agents", "skills", name, "SKILL.md"))),
        catalogEntry("skill-qualified", "user-ns:worker", path.join(w.realHome, ".agents", "skills", "worker", "SKILL.md")),
        catalogEntry("skill-plugin", "bb-plugin-authoring", "/runtime/global-skills/bb-plugin-authoring/SKILL.md", "plugin"),
        catalogEntry("skill-hidden", "sys-hidden", path.join(w.realHome, ".codex", "skills", ".system", "sys-hidden", "SKILL.md"), "bb-user"),
      ],
    }));

    const bot = await host.harness.behavior.callRpc("bot_create", {
      name: "Kyber",
      role: "Coordinator",
      hostId: "host-home",
      avatar,
      sectionId: null,
      linkedProjectIds: ["project"],
      soul: "You are Kyber.",
      skillIds: ["skill-coord-only"],
    }) as BotMetadata;
    const { threadId: botConvId } = await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string };

    const dispatchPending = async (
      threadId: string,
      prompt: string,
      options: { parentThreadId?: string | null; blocks?: readonly { type: "text"; text: string; visibility?: "agent-only" }[] } = {},
    ) => {
      const thread = makeThreadResponse({
        id: threadId,
        projectId: "project",
        parentThreadId: options.parentThreadId ?? null,
        status: "pending",
        createdAt: Date.now(),
      });
      host.threads.set(threadId, thread);
      const blocks = options.blocks ?? [{ type: "text", text: prompt }];
      host.turnEvents.set(threadId, [{ type: "client/turn/requested", seq: 1, data: { input: blocks } }]);
      await host.harness.inspection.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({ thread, project: { id: "project" }, input: { blocks: blocks as never, text: prompt } }),
      );
      host.threads.set(threadId, { ...thread, status: "idle" });
    };

    const resolveEnv = async (providerId: string, threadId: string) => (
      await host.harness.behavior.resolveProviderEnv(providerId, { threadId, projectId: "project", hostId: "host-home" })
    ).filter((entry) => !SPAWN_GUARD_ENV_NAMES.has(entry.name));

    return { w, host, calls, bot, botConvId, dispatchPending, resolveEnv };
  }

  it("mounts one cached shadow skill home across all 4 providers for cross-domain bot workers, persists across follow-ups and reload", async () => {
    const { w, host, calls, botConvId, dispatchPending, resolveEnv } = await setupIntegration();
    const brief = "Skills: worker, ui-smells, animate, test-audit, better-interface\nBuild the screen.";
    const providers = ["claude-code", "codex", "acp-antigravity", "acp-devin"] as const;
    const resolvedByProvider = new Map<string, Record<string, string>>();

    for (const providerId of providers) {
      const tid = `worker-${providerId}`;
      await dispatchPending(tid, brief, { parentThreadId: botConvId });
      const entries = await resolveEnv(providerId, tid);
      expect(entries.length, providerId).toBeGreaterThan(0);
      expect(entries.every((e) => e.reason.includes("worker_")), providerId).toBe(true);
      resolvedByProvider.set(providerId, Object.fromEntries(entries.map((e) => [e.name, String(e.value)])));
    }

    // All 4 workers share the exact same canonical Skills: set -> only 1 host RPC call!
    const workerCalls = calls.filter((c) => c.method === "prepareWorkerSkillHome");
    expect(workerCalls).toHaveLength(1);

    const claudeEnv = resolvedByProvider.get("claude-code")!;
    const codexEnv = resolvedByProvider.get("codex")!;
    const agyEnv = resolvedByProvider.get("acp-antigravity")!;
    const devinEnv = resolvedByProvider.get("acp-devin")!;

    expect(claudeEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
    expect(codexEnv.CODEX_HOME).toBe(path.join(w.realHome, ".codex"));
    expect(codexEnv.HOME).toBe(agyEnv.HOME);
    expect(agyEnv.HOME).toBe(devinEnv.HOME);
    expect(path.dirname(claudeEnv.CLAUDE_CONFIG_DIR!)).toBe(path.dirname(codexEnv.HOME!));

    const expectedSkills = ["animate", "better-interface", "test-audit", "ui-smells", "user-slash", "worker"];
    expect(readdirSync(path.join(codexEnv.HOME!, ".agents", "skills")).sort()).toEqual(expectedSkills);
    expect(readdirSync(path.join(claudeEnv.CLAUDE_CONFIG_DIR!, "skills")).sort()).toEqual(expectedSkills);
    // Bot's own skill `coord-only` and host unselected skills must NOT leak into the worker's view.
    expect(existsSync(path.join(codexEnv.HOME!, ".agents", "skills", "coord-only"))).toBe(false);
    expect(existsSync(path.join(codexEnv.HOME!, ".agents", "skills", "unused-a"))).toBe(false);

    // Follow-up turn without a Skills: line preserves the worker's pinned shadow skill home.
    await host.turn("worker-codex");
    const followUp = await resolveEnv("codex", "worker-codex");
    expect(Object.fromEntries(followUp.map((e) => [e.name, e.value]))).toEqual(codexEnv);
    expect(host.store.skillHomePin("worker-codex")?.botId).toMatch(/^worker_[0-9a-f]{32}$/);

    // Plugin reload recovers the worker's Skills: line from `client/turn/requested` seq 1.
    await host.reload();
    host.harness.inspection.sdk.stub("skills.list", async () => ({
      skills: ["worker", "ui-smells", "animate", "test-audit", "better-interface"].map((name) => (
        catalogEntry(`skill-${name}`, name, path.join(w.realHome, ".agents", "skills", name, "SKILL.md"))
      )),
    }));
    const afterReload = await resolveEnv("acp-antigravity", "worker-acp-antigravity");
    expect(Object.fromEntries(afterReload.map((e) => [e.name, e.value]))).toEqual(agyEnv);

    // bots-switchable continues to get no skill-home environment contribution.
    expect(await resolveEnv("bots-switchable", "worker-codex")).toEqual([]);
  });

  it("supports Preset: headers, plugin-only Skills: lines, qualified names without prefix spoofing, and safe fallbacks", async () => {
    const { host, calls, bot, dispatchPending, resolveEnv } = await setupIntegration();

    // Explicit Preset: header on an unparented worker resolves worker-presets.json.
    await dispatchPending("w-preset", "Preset: code\nImplement feature.");
    const presetEnv = await resolveEnv("acp-devin", "w-preset");
    expect(presetEnv).toHaveLength(1);
    expect(readdirSync(path.join(String(presetEnv[0]!.value), ".agents", "skills")).sort()).toEqual(["test-audit", "user-slash", "worker"]);

    // Plugin-only Skills: line isolates ~/.agents/skills to user-only / skills only.
    await dispatchPending("w-plugin-only", "Skills: bb-plugin-authoring\nBuild plugin.");
    const pluginEnv = await resolveEnv("acp-devin", "w-plugin-only");
    expect(pluginEnv).toHaveLength(1);
    expect(readdirSync(path.join(String(pluginEnv[0]!.value), ".agents", "skills")).sort()).toEqual(["user-slash"]);

    // Known qualified prefix resolves to the skill; spoofed prefix does NOT unlock `worker`.
    await dispatchPending("w-qual-ok", "Skills: user-ns:worker\nRun.");
    const qualOk = await resolveEnv("acp-devin", "w-qual-ok");
    expect(readdirSync(path.join(String(qualOk[0]!.value), ".agents", "skills")).sort()).toEqual(["user-slash", "worker"]);

    await dispatchPending("w-qual-spoof", "Skills: bogus:worker\nRun.");
    expect(await resolveEnv("acp-devin", "w-qual-spoof")).toEqual([]);
    expect(host.store.skillHomePin("w-qual-spoof")).toBeNull();

    // Safe fallbacks: no Skills line, only fenced Skills line, agent-only Skills block, resume prose, hidden .system skill, >50 skills.
    await dispatchPending("w-plain", "Just chat about dinner.");
    await dispatchPending("w-fenced", "Example:\n```\nSkills: worker\n```");
    await dispatchPending("w-agent-only", "", {
      blocks: [{ type: "text", text: "Skills: worker", visibility: "agent-only" }, { type: "text", text: "Plain note." }],
    });
    await dispatchPending("w-resume", "Skills: communication, leadership, excel\nPlease proofread.");
    await dispatchPending("w-hidden", "Skills: sys-hidden\nTry hidden.");
    await dispatchPending("w-too-many", `Skills: ${Array.from({ length: 51 }, (_, i) => `s${i}`).join(", ")}\nToo many.`);
    await dispatchPending("w-bad-preset", "Preset: nonexistent\nDo something.");

    for (const tid of ["w-plain", "w-fenced", "w-agent-only", "w-resume", "w-hidden", "w-too-many", "w-bad-preset"]) {
      expect(await resolveEnv("acp-devin", tid), tid).toEqual([]);
      expect(host.store.skillHomePin(tid), tid).toBeNull();
    }

    // Bot's own conversation keeps its bot skillIds even if its first prompt contains `Skills: worker`.
    const botReq = request();
    const { threadId: botThread } = await host.harness.behavior.callRpc("conversation_create", {
      botId: bot.id,
      request: { ...botReq, input: [{ type: "text", text: "Skills: worker, ui-smells\nPlan work.", mentions: [] }] },
    }) as { threadId: string };
    const botEnv = await resolveEnv("acp-devin", botThread);
    expect(String(botEnv[0]!.value)).toContain(path.join(bot.id, "home"));
    expect(readdirSync(path.join(String(botEnv[0]!.value), ".agents", "skills")).sort()).toEqual(["coord-only", "user-slash"]);
    expect(calls.some((c) => c.method === "prepareSkillHome")).toBe(true);
  });

  it("degrades safely to normal host skill home when prepareWorkerSkillHome fails", async () => {
    const { host, dispatchPending, resolveEnv } = await setupIntegration({ failWorkerHost: true });
    await dispatchPending("w-fail", "Skills: worker\nRun.");
    expect(await resolveEnv("claude-code", "w-fail")).toEqual([]);
    expect(host.store.skillHomePin("w-fail")).toBeNull();
    expect(host.harness.inspection.logEntries.some((e) => e.level === "warn" && e.message.includes("Skill-home environment"))).toBe(true);
  });
});
