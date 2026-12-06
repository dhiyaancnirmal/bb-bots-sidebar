// Live check that bot conversations on Claude Code and Codex see only their bot's
// skills, keep their sign-in, and resume their sessions, natively and as
// bots-switchable children.
//   npm run smoke:harnesses
// Env: SMOKE_REQUIRE=claude-code,codex  turn a skipped leg into a failure
//      SMOKE_CLAUDE_MODEL (default claude-haiku-5-5)  SMOKE_CODEX_MODEL (optional)
//
// It computes the provider environment with the plugin's real resolver and real
// host filesystem code, asserts the contribution for each harness, then starts the
// real CLI with exactly that environment on top of the caller's own. The skill
// views are built from a scratch home holding two skills, "alpha" (selected) and
// "beta" (not); Claude Code's sign-in and Codex's CODEX_HOME are this host's real
// ones, as on a live host. It reads no credential file: a leg whose CLI is not
// signed in on this host is reported as skipped.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { avatar, backend, project, request } from "../tests/backend-fixture";
import type { BotMetadata } from "../contract";
import { adoptProviderSessionsFs, prepareSkillHomeFs } from "../lib/skill-home-fs";
import { childLaunch } from "../lib/switchable/env";
import { HARNESSES, HARNESS_SPECS } from "../lib/switchable/harnesses";

const required = new Set((process.env.SMOKE_REQUIRE ?? "").split(",").map((v) => v.trim()).filter(Boolean));
const claudeModel = process.env.SMOKE_CLAUDE_MODEL ?? "claude-haiku-5-5";
const codexModel = process.env.SMOKE_CODEX_MODEL;
const work = mkdtempSync(path.join(process.env.SMOKE_TMP ?? tmpdir(), "bots-smoke-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const fakeHome = path.join(work, "real-home");
const baseDir = path.join(work, "skill-homes");
const cwd = path.join(work, "cwd");
const realCodexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
let viewHome = fakeHome;
for (const name of ["alpha", "beta"]) {
  mkdirSync(path.join(fakeHome, ".agents", "skills", name), { recursive: true });
  writeFileSync(path.join(fakeHome, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Smoke skill ${name}.\n---\n# ${name}\n`);
}
mkdirSync(path.join(fakeHome, ".claude", "skills"), { recursive: true });
mkdirSync(cwd, { recursive: true });

async function scope() {
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      const input = call.input as Record<string, unknown>;
      if (call.method === "prepareSkillHome") {
        return prepareSkillHomeFs({ baseDir, realHome: viewHome, botId: String(input.botId), skillNames: input.skillNames as string[], env: { CODEX_HOME: realCodexHome } });
      }
      if (call.method === "adoptSessions") return adoptProviderSessionsFs({ baseDir, realHome: viewHome, providerId: input.providerId as "claude-code" | "codex", homePath: String(input.homePath) });
      throw new Error(`unexpected host call ${call.method}`);
    },
  });
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: ["alpha", "beta"].map((name) => ({ id: `skill-${name}`, name, description: null, filePath: path.join(fakeHome, ".agents", "skills", name, "SKILL.md"), manageable: false, pluginId: null, provider: null, registrySkillId: null, scope: "bb-user" as const })),
  }));
  const bot = await host.harness.behavior.callRpc("bot_create", {
    name: "Smoke", role: "Smoke test", hostId: "host-home", avatar, sectionId: null,
    linkedProjectIds: ["project"], soul: "You are Smoke.", skillIds: ["skill-alpha"],
  }) as BotMetadata;
  const thread = async () => (await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string }).threadId;
  const resolve = (providerId: string, threadId: string) => host.harness.behavior.resolveProviderEnv(providerId, { threadId, projectId: "project", hostId: "host-home" });
  return { host, bot, thread, resolve };
}

type Contribution = readonly { name: string; value: string | { serverPath: string } }[];

/** The caller's environment with the plugin's contribution applied, as BB's host does. */
function launchEnv(entries: Contribution, extra: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.CLAUDE_CONFIG_DIR;
  delete base.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  delete base.CODEX_HOME;
  for (const entry of entries) base[entry.name] = typeof entry.value === "string" ? entry.value : entry.value.serverPath;
  return { ...base, ...extra } as NodeJS.ProcessEnv;
}

function run(command: string, args: string[], vars: NodeJS.ProcessEnv, timeout = 240_000) {
  const result = spawnSync(command, args, { cwd, env: vars, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function report(leg: string, outcome: string) {
  process.stdout.write(`smoke ${leg}: ${outcome}\n`);
}

function skipOrFail(leg: string, reason: string) {
  if (required.has(leg)) throw new Error(`${leg} required but skipped: ${reason}`);
  report(leg, `SKIPPED (${reason})`);
}

/** Signed in through a login (auth status) or, as behind the Account Pooler, an env token that status does not report. */
function claudeSignedIn(vars: NodeJS.ProcessEnv) {
  if (vars.ANTHROPIC_AUTH_TOKEN || vars.ANTHROPIC_API_KEY || vars.CLAUDE_CODE_OAUTH_TOKEN) return true;
  return /"loggedIn":\s*true/.test(run("claude", ["auth", "status"], vars, 60_000).out);
}

const values = (entries: Contribution) => Object.fromEntries(entries.map((entry) => [entry.name, entry.value]));

/** The smoke skills Claude Code lists at start-up (its stream-json init event), and its reply. */
function claudeSmokeSkills(vars: NodeJS.ProcessEnv) {
  const turn = run("claude", ["-p", "Reply with exactly: SMOKE-OK", "--model", claudeModel, "--max-turns", "1", "--output-format", "stream-json", "--verbose"], vars);
  const init = turn.out.split("\n").map((line) => {
    try {
      return JSON.parse(line) as { type?: string; subtype?: string; skills?: string[] };
    } catch {
      return null;
    }
  }).find((line) => line?.type === "system" && line.subtype === "init");
  return { skills: (init?.skills ?? []).filter((name) => name === "alpha" || name === "beta"), out: turn.out };
}

describe("plugin-computed environment", () => {
  it("gives Claude Code and Codex a skill view that keeps their sign-in, moves a legacy pin's sessions over, and still gives Devin its shadow HOME", async () => {
    const { host, bot, thread, resolve } = await scope();
    const claude = values(await resolve("claude-code", await thread()));
    expect(Object.keys(claude)).toEqual(["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]);
    expect(claude.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
    expect(readdirSync(path.join(String(claude.CLAUDE_CONFIG_DIR), "skills"))).toEqual(["alpha"]);
    expect(existsSync(path.join(String(claude.CLAUDE_CONFIG_DIR), ".credentials.json"))).toBe(false);
    const codex = values(await resolve("codex", await thread()));
    expect(codex.CODEX_HOME).toBe(realCodexHome);
    expect(readdirSync(path.join(String(codex.HOME), ".agents", "skills"))).toEqual(["alpha"]);

    // A thread an older version pinned to a per-bot home, with a real transcript in it.
    const staleClaude = path.join(baseDir, bot.id, "claude");
    mkdirSync(path.join(staleClaude, "projects", "-smoke"), { recursive: true });
    writeFileSync(path.join(staleClaude, "projects", "-smoke", "old.jsonl"), "{}\n");
    const stale = await thread();
    host.store.pinSkillHome({ threadId: stale, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: staleClaude });
    const moved = values(await resolve("claude-code", stale));
    expect(moved.CLAUDE_CONFIG_DIR).toBe(claude.CLAUDE_CONFIG_DIR);
    expect(existsSync(path.join(String(moved.CLAUDE_CONFIG_DIR), "projects", "-smoke", "old.jsonl"))).toBe(true);

    const devin = await resolve("acp-devin", await thread());
    expect(devin).toEqual([expect.objectContaining({ name: "HOME" })]);
    expect(readdirSync(path.join(String(devin[0]!.value), ".agents", "skills"))).toEqual(["alpha"]);
    report("environment", "claude-code: config view + default secure storage; codex: shadow HOME + real CODEX_HOME; legacy pin moved, session copied; devin: HOME shadow");
  });
});

describe("real harness replies under the plugin-computed environment", () => {
  it("Claude Code stays signed in, sees only the bot's skill, and replies", async () => {
    const { thread, resolve } = await scope();
    const vars = launchEnv(await resolve("claude-code", await thread()));
    expect(vars.CLAUDE_CONFIG_DIR).toContain(baseDir);
    if (!claudeSignedIn(vars)) return skipOrFail("claude-code", "claude is not signed in on this host");
    const { skills, out } = claudeSmokeSkills(vars);
    report("claude-code", `${out.includes("SMOKE-OK") ? "PASS" : "FAIL"} model=${claudeModel} skills=${JSON.stringify(skills)}`);
    expect(skills).toEqual(["alpha"]);
    expect(out).toContain("SMOKE-OK");
  });

  // The bug that retired the first per-bot CLAUDE_CONFIG_DIR: Claude Code looked for its
  // login in the per-bot folder and was signed out. A scratch HOME holds a made-up login
  // (no real credential is read); the view must still find it, and must not without
  // CLAUDE_SECURESTORAGE_CONFIG_DIR. macOS keeps the login in the Keychain, so this leg is Linux-only.
  it("Claude Code finds its login through the view (made-up login in a scratch HOME)", async () => {
    const leg = "claude-code-login-store";
    if (process.platform === "darwin") return skipOrFail(leg, "macOS keeps the login in the Keychain");
    const { thread, resolve } = await scope();
    const home = path.join(work, "login-home");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "made-up-smoke-token", refreshToken: "made-up-smoke-refresh", expiresAt: Date.now() + 30 * 86_400_000, scopes: ["user:inference"], subscriptionType: "max" } }), { mode: 0o600 });
    viewHome = home;
    const entries = await resolve("claude-code", await thread());
    viewHome = fakeHome;
    const status = (contribution: Contribution) => {
      const vars = launchEnv(contribution, { HOME: home });
      for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"]) delete vars[name];
      return /"loggedIn":\s*true/.test(run("claude", ["auth", "status"], vars, 60_000).out);
    };
    const withView = status(entries);
    const withoutStore = status(entries.filter((entry) => entry.name !== "CLAUDE_SECURESTORAGE_CONFIG_DIR"));
    report(leg, `${withView && !withoutStore ? "PASS" : "FAIL"} view=${withView} view-without-secure-storage=${withoutStore}`);
    expect(withView).toBe(true);
    expect(withoutStore).toBe(false);
  });

  // A session starts in the normal setup, continues in the bot's view, and is resumed
  // in the normal setup again: the transcript is one file in the real store throughout.
  it("Claude Code resumes a session across the normal setup and the bot's view, both ways", async () => {
    const leg = "claude-code-resume";
    // A scratch HOME has no Library, so on macOS it has no login Keychain and would prompt.
    if (process.platform === "darwin") return skipOrFail(leg, "a scratch HOME on macOS has no login Keychain");
    const { thread, resolve } = await scope();
    const home = path.join(work, "resume-home");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const plain = launchEnv([], { HOME: home });
    if (!(plain.ANTHROPIC_AUTH_TOKEN || plain.ANTHROPIC_API_KEY || plain.CLAUDE_CODE_OAUTH_TOKEN)) return skipOrFail(leg, "claude signs in through a file in HOME here, not an env token");
    const first = run("claude", ["-p", "Remember the code word PINEAPPLE-42. Reply ok.", "--model", claudeModel, "--output-format", "json"], plain);
    const sessionId = /"session_id":\s*"([0-9a-f-]{36})"/.exec(first.out)?.[1];
    expect(sessionId, first.out.slice(0, 200)).toBeTruthy();

    viewHome = home;
    const entries = await resolve("claude-code", await thread());
    viewHome = fakeHome;
    const inView = run("claude", ["-p", "Also remember MANGO-7. What was the first code word?", "--resume", sessionId!, "--model", claudeModel], launchEnv(entries, { HOME: home }));
    const back = run("claude", ["-p", "What was the second code word?", "--resume", sessionId!, "--model", claudeModel], plain);
    report(leg, `${inView.out.includes("PINEAPPLE-42") && back.out.includes("MANGO-7") ? "PASS" : "FAIL"} resumed=${sessionId}`);
    expect(inView.out).toContain("PINEAPPLE-42");
    expect(back.out).toContain("MANGO-7");
  });

  it("Codex stays signed in and replies", async () => {
    const { thread, resolve } = await scope();
    const vars = launchEnv(await resolve("codex", await thread()));
    expect(vars.CODEX_HOME).toBe(realCodexHome);
    if (run("codex", ["login", "status"], vars, 60_000).out.includes("Not logged in")) return skipOrFail("codex", "codex is not signed in on this host");
    const args = ["exec", "--skip-git-repo-check", ...(codexModel ? ["-m", codexModel] : []), "Reply with exactly: SMOKE-OK"];
    const reply = run("codex", args, vars);
    report("codex", `${reply.status === 0 && reply.out.includes("SMOKE-OK") ? "PASS" : "FAIL"}${codexModel ? ` model=${codexModel}` : ""}`);
    expect(reply.out).toContain("SMOKE-OK");
  });
});

// bots-switchable runs every harness as an ACP child of one bridge. The bridge maps only the active
// harness's BB_SWITCH_<HARNESS>_* vars into that child; nothing may move it off its own sign-in.
describe("bots-switchable child environments", () => {
  const SWITCHABLE = "bots-switchable";
  const poolShaped: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[0].startsWith("BB_SWITCH_") && typeof entry[1] === "string")),
    BB_SWITCH_CLAUDE_CLAUDE_CONFIG_DIR: path.join(work, "per-bot-claude"),
    BB_SWITCH_CODEX_CODEX_HOME: path.join(work, "per-bot-codex"),
  };

  it("contributes nothing to bots-switchable and never maps CLAUDE_CONFIG_DIR or CODEX_HOME into any child", async () => {
    const { thread, resolve } = await scope();
    expect(await resolve(SWITCHABLE, await thread())).toEqual([]);
    for (const harness of HARNESSES) {
      const child = childLaunch(harness, HARNESS_SPECS[harness].acpLaunchSpec, poolShaped);
      expect(child.acpLaunchSpec.env.CLAUDE_CONFIG_DIR, harness).toBeUndefined();
      expect(child.acpLaunchSpec.env.CODEX_HOME, harness).toBeUndefined();
      expect(Object.keys(child.envVars ?? {}).filter((name) => name.startsWith("BB_SWITCH_")), harness).toEqual([]);
    }
    report("bots-switchable environment", "no plugin contribution; no CLAUDE_CONFIG_DIR/CODEX_HOME in any of the four children");
  });

  it("Claude Code replies as a switchable child", async () => {
    const child = childLaunch("claude", HARNESS_SPECS.claude.acpLaunchSpec, poolShaped);
    const env = launchEnv([], child.acpLaunchSpec.env);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    if (!claudeSignedIn(env)) return skipOrFail("switchable-claude", "claude is not signed in on this host");
    const reply = run("claude", ["-p", "Reply with exactly: SMOKE-OK", "--model", claudeModel, "--max-turns", "1"], env);
    report("switchable-claude", `${reply.out.includes("SMOKE-OK") ? "PASS" : "FAIL"} model=${claudeModel}`);
    expect(reply.out).toContain("SMOKE-OK");
  });

  it("Codex replies as a switchable child", async () => {
    const child = childLaunch("codex", HARNESS_SPECS.codex.acpLaunchSpec, poolShaped);
    const env = launchEnv([], child.acpLaunchSpec.env);
    expect(env.CODEX_HOME).toBeUndefined();
    if (run("codex", ["login", "status"], env, 60_000).out.includes("Not logged in")) return skipOrFail("switchable-codex", "codex is not signed in on this host");
    const reply = run("codex", ["exec", "--skip-git-repo-check", ...(codexModel ? ["-m", codexModel] : []), "Reply with exactly: SMOKE-OK"], env);
    report("switchable-codex", `${reply.out.includes("SMOKE-OK") ? "PASS" : "FAIL"}`);
    expect(reply.out).toContain("SMOKE-OK");
  });
});
