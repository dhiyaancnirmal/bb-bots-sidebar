#!/usr/bin/env node
// BOT-4 spike: build the per-bot provider homes a contributeEnv resolver would point a thread at.
//
//   node make-homes.mjs <out-dir> <bot-id> <skill> [<skill> ...]
//
// Creates <out-dir>/<bot-id>/{claude,codex,home}:
//   claude/  CLAUDE_CONFIG_DIR. Own skills/, everything else symlinked to ~/.claude so the
//            settings, hooks, rules, CLAUDE.md and ~/.claude.json (MCP servers) carry over.
//   codex/   CODEX_HOME. Copy of config.toml plus [[skills.config]] disables for every skill in
//            ~/.agents/skills that the bot does not own; AGENTS.md symlinked.
//   home/    a shadow $HOME for harnesses that find skills under ~/.agents/skills (Devin).
//            Every top-level entry of the real home is symlinked except .agents, which gets
//            its own skills/ with only the bot's skills.
// Credential files are never linked or copied by name: .credentials.json, auth.json, .env.
// Caveat: the shadow home links WHOLE directories (.local, .config, .bb-machines, .gnupg, ...) and
// the claude dir links ~/.claude.json, and those directories hold stores. They are linked, not read.
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const [outDir, botId, ...skills] = process.argv.slice(2);
if (!outDir || !botId || skills.length === 0) {
  console.error("usage: make-homes.mjs <out-dir> <bot-id> <skill> [<skill> ...]");
  process.exit(2);
}
const HOME = homedir();
const AGENTS_SKILLS = path.join(HOME, ".agents", "skills");
const NEVER = new Set([".credentials.json", "auth.json", ".env", "credentials.json"]);
const root = path.join(path.resolve(outDir), botId);
// Re-running updates in place: remove only the symlinks and config.toml this script makes. Everything
// else in a home (projects/, sessions/, Codex state, files a thread wrote into the shadow home) is
// the thread's session store and must survive a rebuild.
const clear = (dir) => {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isSymbolicLink()) unlinkSync(f);
    else if (e.isDirectory() && ["skills", ".agents", ".claude", ".codex", ".cursor", ".windsurf", ".gemini", ".opencode"].includes(e.name)) clear(f);
  }
};
for (const d of ["claude", "codex", "home"]) clear(path.join(root, d));
if (existsSync(path.join(root, "codex", "config.toml"))) unlinkSync(path.join(root, "codex", "config.toml"));

for (const s of skills) {
  if (!existsSync(path.join(AGENTS_SKILLS, s, "SKILL.md"))) throw new Error(`no such skill: ${s}`);
}
const link = (target, file) => {
  if (NEVER.has(path.basename(target))) return;
  mkdirSync(path.dirname(file), { recursive: true });
  symlinkSync(target, file);
};

// --- Claude Code: CLAUDE_CONFIG_DIR ---
const claude = path.join(root, "claude");
mkdirSync(path.join(claude, "skills"), { recursive: true });
for (const s of skills) link(path.join(AGENTS_SKILLS, s), path.join(claude, "skills", s));
for (const name of ["settings.json", "CLAUDE.md", "rules", "plugins"]) {
  const src = path.join(HOME, ".claude", name);
  if (existsSync(src)) link(src, path.join(claude, name));
}
// With CLAUDE_CONFIG_DIR set Claude reads <dir>/.claude.json instead of ~/.claude.json (MCP servers, trust).
if (existsSync(path.join(HOME, ".claude.json"))) link(path.join(HOME, ".claude.json"), path.join(claude, ".claude.json"));

// --- Codex: CODEX_HOME ---
const codex = path.join(root, "codex");
mkdirSync(codex, { recursive: true });
let toml = existsSync(path.join(HOME, ".codex", "config.toml"))
  ? readFileSync(path.join(HOME, ".codex", "config.toml"), "utf8")
  : "";
const hidden = readdirSync(AGENTS_SKILLS, { withFileTypes: true })
  .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !skills.includes(e.name))
  .filter((e) => existsSync(path.join(AGENTS_SKILLS, e.name, "SKILL.md")))
  .map((e) => path.join(AGENTS_SKILLS, e.name, "SKILL.md"));
toml += "\n" + hidden.map((p) => `[[skills.config]]\npath = ${JSON.stringify(p)}\nenabled = false\n`).join("\n");
writeFileSync(path.join(codex, "config.toml"), toml, { mode: 0o600 });
if (existsSync(path.join(HOME, ".codex", "AGENTS.md"))) link(path.join(HOME, ".codex", "AGENTS.md"), path.join(codex, "AGENTS.md"));

// --- shadow HOME ---
const home = path.join(root, "home");
mkdirSync(path.join(home, ".agents", "skills"), { recursive: true });
// Devin also imports skills from other harnesses' dirs (.claude/skills, .codex/skills, ...).
// Those top-level dirs become real dirs whose children are symlinked, minus their skills/.
const SKILL_FOLDERS = new Set([".claude", ".codex", ".cursor", ".windsurf", ".gemini", ".opencode"]);
for (const e of readdirSync(HOME)) {
  if (e === ".agents" || NEVER.has(e)) continue;
  try {
    if (SKILL_FOLDERS.has(e)) {
      mkdirSync(path.join(home, e), { recursive: true });
      for (const c of readdirSync(path.join(HOME, e))) {
        if (c !== "skills") link(path.join(HOME, e, c), path.join(home, e, c));
      }
    } else link(path.join(HOME, e), path.join(home, e));
  } catch { /* ignore races */ }
}
for (const e of readdirSync(path.join(HOME, ".agents"))) {
  if (e === "skills") continue;
  link(path.join(HOME, ".agents", e), path.join(home, ".agents", e));
}
for (const s of skills) link(path.join(AGENTS_SKILLS, s), path.join(home, ".agents", "skills", s));

console.log(JSON.stringify({ root, claude, codex, home, skills, codexHidden: hidden.length }, null, 2));
void lstatSync;
