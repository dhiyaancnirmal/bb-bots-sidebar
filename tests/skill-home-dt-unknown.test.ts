// Simulates NFS / FUSE / overlayfs filesystems where readdir(3) returns d_type == DT_UNKNOWN
// (every Dirent.is*() predicate returns false). Verifies skill-home-fs falls back to lstatSync
// without following symlinks across syncLinks, discoverSkills, and adoptProviderSessionsFs.
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrapDirent = (entry: import("node:fs").Dirent): import("node:fs").Dirent => ({
    name: entry.name,
    parentPath: entry.parentPath,
    path: entry.path,
    isFile: () => false,
    isDirectory: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  });
  return {
    ...actual,
    readdirSync(target: Parameters<typeof actual.readdirSync>[0], options?: Parameters<typeof actual.readdirSync>[1]) {
      const result = actual.readdirSync(target, options as never);
      if (options && typeof options === "object" && "withFileTypes" in options && options.withFileTypes && Array.isArray(result)) {
        return result.map((entry) => wrapDirent(entry as unknown as import("node:fs").Dirent));
      }
      return result;
    },
  };
});

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { adoptProviderSessionsFs, prepareSkillHomeFs } from "../lib/skill-home-fs";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("prunes stale symlinks, retargets moved links, discovers user-only skills, and preserves shadowing under DT_UNKNOWN", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "bots-dt-unknown-"));
  cleanups.push(temp);
  const realHome = path.join(temp, "real-home");
  const baseDir = path.join(temp, "skill-homes");
  const writeSkill = (root: string, name: string, body: string) => {
    const dir = path.join(realHome, root, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), body);
    return dir;
  };
  const alpha = writeSkill(".agents", "alpha", "# alpha\n");
  const beta = writeSkill(".agents", "beta", "# beta\n");
  const slash = writeSkill(".agents", "ambition", "---\nname: ambition\ndisable-model-invocation: true\n---\n");
  // Shadowing: model-invocable .agents/skills/dup must hide user-only .codex/skills/dup even with DT_UNKNOWN.
  writeSkill(".agents", "dup", "# model-invocable\n");
  writeSkill(".codex", "dup", "---\nname: dup\ndisable-model-invocation: true\n---\n");

  const first = await prepareSkillHomeFs({ baseDir, realHome, botId: "bot_nfs", skillNames: ["alpha"], platform: "linux" });
  expect([...first.linkedSkills].sort()).toEqual(["alpha", "ambition"]);
  expect(readlinkSync(path.join(first.home, ".agents", "skills", "alpha"))).toBe(alpha);
  expect(readlinkSync(path.join(first.home, ".agents", "skills", "ambition"))).toBe(slash);
  expect(existsSync(path.join(first.home, ".agents", "skills", "dup"))).toBe(false);

  // Plant a real user file (must stay), a legacy .agent-reach symlink (must be pruned), and a stale skill link target (must be retargeted).
  const userFile = path.join(first.home, "keep.txt");
  writeFileSync(userFile, "keep");
  const legacyReach = path.join(first.home, ".agent-reach");
  symlinkSync(path.join(temp, "host-reach"), legacyReach);
  const betaLink = path.join(first.home, ".agents", "skills", "beta");
  symlinkSync(path.join(temp, "stale-beta"), betaLink);

  const second = await prepareSkillHomeFs({ baseDir, realHome, botId: "bot_nfs", skillNames: ["beta"], platform: "linux" });
  expect([...second.linkedSkills].sort()).toEqual(["ambition", "beta"]);
  expect(lstatSync(path.join(second.home, ".agents", "skills", "alpha"), { throwIfNoEntry: false })).toBeUndefined();
  expect(readlinkSync(betaLink)).toBe(beta);
  expect(lstatSync(legacyReach, { throwIfNoEntry: false })).toBeUndefined();
  expect(readFileSync(userFile, "utf8")).toBe("keep");
});

it("copies plain session files and skips symlinks in adoptProviderSessionsFs under DT_UNKNOWN", () => {
  const temp = mkdtempSync(path.join(tmpdir(), "bots-dt-unknown-adopt-"));
  cleanups.push(temp);
  const realHome = path.join(temp, "real-home");
  const baseDir = path.join(temp, "skill-homes");
  const claude = path.join(baseDir, "bot_nfs", "claude");
  const outside = path.join(temp, "outside.jsonl");
  writeFileSync(outside, "secret");
  mkdirSync(path.join(claude, "projects", "-work"), { recursive: true });
  writeFileSync(path.join(claude, "projects", "-work", "s1.jsonl"), "transcript");
  symlinkSync(outside, path.join(claude, "projects", "-work", "link.jsonl"));

  const result = adoptProviderSessionsFs({ baseDir, realHome, providerId: "claude-code", homePath: claude });
  expect(result).toEqual({ copied: 1, skipped: 0 });
  expect(readFileSync(path.join(realHome, ".claude", "projects", "-work", "s1.jsonl"), "utf8")).toBe("transcript");
  expect(lstatSync(path.join(realHome, ".claude", "projects", "-work", "link.jsonl"), { throwIfNoEntry: false })).toBeUndefined();
});
