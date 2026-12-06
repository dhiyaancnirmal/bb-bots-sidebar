import { copyFileSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isPathSegment, type AdoptSessionsInput, type AdoptSessionsOutput, type PrepareSkillHomeOutput } from "../host-contract";
import { errorCode, keyedSerial } from "./kernel";

const NEVER_LINK = new Set([".credentials.json", "auth.json", ".env", "credentials.json"]);
const HARNESS_SKILL_DIRS = new Set([".claude", ".codex", ".cursor", ".windsurf", ".gemini", ".opencode"]);
const MANAGED_REAL_DIRS = new Set(["skills", ".agents", ...HARNESS_SKILL_DIRS]);

// Claude Code and Codex are deliberately not isolated here. Their sign-in lives
// in CLAUDE_CONFIG_DIR / CODEX_HOME (a credentials file, or the macOS Keychain
// keyed by config dir), and a per-bot directory cannot carry it without linking
// or copying credentials. Only Devin gets a shadow HOME. Older versions also
// built claude/ and codex/ homes; those stay on disk, and adoptProviderSessionsFs
// below copies their session transcripts back to the real stores.

type Dirs = { baseDir: string; realHome: string };

const missing = (error: unknown) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";

function assertSegment(value: string, label: string) {
  if (!isPathSegment(value)) throw new Error(`${label} must be a single path segment`);
}

function mkdir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function removeSymlink(file: string) {
  try {
    unlinkSync(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/** A directory's entries; none when it is missing or not a directory. */
function entries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

// Re-running updates in place: remove only symlinks inside the mirror layout and
// Codex's generated config.toml. Real files and directories — including provider
// session stores and anything a thread wrote into its shadow home — survive.
function clearManagedSymlinks(dir: string) {
  for (const entry of entries(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) removeSymlink(file);
    else if (entry.isDirectory() && MANAGED_REAL_DIRS.has(entry.name)) clearManagedSymlinks(file);
  }
}

function link(target: string, file: string) {
  if (NEVER_LINK.has(path.basename(target))) return false;
  try {
    mkdir(path.dirname(file));
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isSymbolicLink()) return false;
      removeSymlink(file);
    }
    symlinkSync(target, file);
    return true;
  } catch (error) {
    // The real home can change while it is mirrored. A missing source or a
    // competing creation simply leaves that entry out of this refresh.
    if (errorCode(error) === "ENOENT" || errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

function discoverSkills(realHome: string, skillNames: readonly string[]) {
  const roots = [path.join(realHome, ".agents", "skills"), path.join(realHome, ".claude", "skills"), path.join(realHome, ".codex", "skills")];
  const found = new Map<string, string>();
  for (const name of new Set(skillNames)) {
    assertSegment(name, "Skill name");
    const candidate = roots.map((root) => path.join(root, name)).find((dir) => existsSync(path.join(dir, "SKILL.md")));
    if (candidate !== undefined) found.set(name, candidate);
  }
  return found;
}

function prepareSkillHomeFsUnsafe(input: Dirs & { botId: string; skillNames: readonly string[] }): PrepareSkillHomeOutput {
  assertSegment(input.botId, "Bot ID");
  const baseDir = path.resolve(input.baseDir);
  const realHome = path.resolve(input.realHome);
  const root = path.join(baseDir, input.botId);
  const home = path.join(root, "home");
  mkdir(root);
  mkdir(home);
  clearManagedSymlinks(home);

  const selected = discoverSkills(realHome, input.skillNames);
  const linkedSkills: string[] = [];
  const homeSkills = path.join(home, ".agents", "skills");
  mkdir(homeSkills);
  for (const [name, target] of selected) {
    if (link(target, path.join(homeSkills, name))) linkedSkills.push(name);
  }

  // Devin: a shadow HOME. ~/.agents/skills holds only selected skills, while
  // other harness directories keep their non-skill children and the rest of the
  // top-level home remains shared by symlink.
  for (const { name } of entries(realHome)) {
    if (name === ".agents" || NEVER_LINK.has(name)) continue;
    const source = path.join(realHome, name);
    if (path.resolve(source) === baseDir) continue;
    try {
      if (HARNESS_SKILL_DIRS.has(name)) {
        const mirror = path.join(home, name);
        mkdir(mirror);
        for (const child of entries(source)) {
          if (child.name !== "skills") link(path.join(source, child.name), path.join(mirror, child.name));
        }
      } else {
        link(source, path.join(home, name));
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  const agentsHome = path.join(realHome, ".agents");
  for (const { name } of entries(agentsHome)) {
    if (name !== "skills") link(path.join(agentsHome, name), path.join(home, ".agents", name));
  }

  return { root, home, linkedSkills };
}

const serial = keyedSerial();

/** Prepare a bot home, serializing same-bot writes inside this host worker. */
export const prepareSkillHomeFs = (input: Dirs & { botId: string; skillNames: readonly string[] }) =>
  serial(input.botId, () => Promise.resolve().then(() => prepareSkillHomeFsUnsafe(input)));

function copyTreeNoOverwrite(source: string, destination: string, tally: AdoptSessionsOutput) {
  for (const entry of entries(source)) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    // Skip links and special files; a session store holds plain files and directories.
    if (entry.isDirectory()) {
      copyTreeNoOverwrite(from, to, tally);
    } else if (entry.isFile() && !NEVER_LINK.has(entry.name)) {
      mkdir(path.dirname(to));
      try {
        copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
        tally.copied += 1;
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          // A transcript only grows. A copy taken while a sibling thread was
          // mid-turn is shorter than its source, so refresh it; never replace a
          // file that is as long or longer.
          if (lstatSync(from).size > lstatSync(to).size) {
            copyFileSync(from, to);
            tally.copied += 1;
          } else tally.skipped += 1;
        } else if (errorCode(error) !== "ENOENT") throw error;
      }
    }
  }
}

function realpathOrResolve(file: string) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Copy session transcripts from a pinned per-bot Claude/Codex home into the
 * real stores, never overwriting and never touching credential files, so a
 * thread whose pin is now ignored can still resume its session. Claude keeps
 * transcripts in projects/, Codex in sessions/ and archived_sessions/. The pinned
 * path must sit inside the plugin's own skill-homes directory.
 */
export function adoptProviderSessionsFs(input: Dirs & AdoptSessionsInput): AdoptSessionsOutput {
  const claude = input.providerId === "claude-code";
  const baseDir = realpathOrResolve(input.baseDir);
  const homePath = realpathOrResolve(input.homePath);
  const relative = path.relative(baseDir, homePath);
  const segments = relative.split(path.sep);
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length !== 2 || segments[1] !== (claude ? "claude" : "codex")) {
    throw new Error("Pinned home is not a Bots Sidebar skill home");
  }
  const tally = { copied: 0, skipped: 0 };
  const real = path.join(path.resolve(input.realHome), claude ? ".claude" : ".codex");
  for (const store of claude ? ["projects"] : ["sessions", "archived_sessions"]) copyTreeNoOverwrite(path.join(homePath, store), path.join(real, store), tally);
  return tally;
}
