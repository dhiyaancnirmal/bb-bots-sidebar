// Live check that bot conversations on Claude Code and Codex keep their sign-in, natively and as
// bots-switchable children.
//   npm run smoke:harnesses
// Env: SMOKE_REQUIRE=claude-code,codex  turn a skipped leg into a failure
//      SMOKE_CLAUDE_MODEL (default claude-haiku-5-5)  SMOKE_CODEX_MODEL (optional)
//
// It computes the provider environment with the plugin's real resolver and real
// host filesystem code, asserts the contribution for each harness, then starts the
// real CLI with exactly that environment on top of the caller's own. It reads no
// credential file: a leg whose CLI is not signed in on this host is reported as
// skipped. On a host that signs in through env tokens (Dahj, Soji) a per-bot
// CLAUDE_CONFIG_DIR still replies, so the environment assertions are what fail on
// the old code; on a host that signs in through a credentials file the reply fails too.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
let adoptHome = fakeHome;
mkdirSync(path.join(fakeHome, ".agents", "skills", "alpha"), { recursive: true });
writeFileSync(path.join(fakeHome, ".agents", "skills", "alpha", "SKILL.md"), "# alpha\n");
mkdirSync(cwd, { recursive: true });

async function scope() {
  const host = await backend([project()], {
    experimental_callHostRpc(call) {
      const input = call.input as Record<string, unknown>;
      if (call.method === "prepareSkillHome") return prepareSkillHomeFs({ baseDir, realHome: fakeHome, botId: String(input.botId), skillNames: input.skillNames as string[] });
      if (call.method === "adoptSessions") return adoptProviderSessionsFs({ baseDir, realHome: adoptHome, providerId: input.providerId as "claude-code" | "codex", homePath: String(input.homePath) });
      throw new Error(`unexpected host call ${call.method}`);
    },
  });
  host.harness.inspection.sdk.stub("skills.list", async () => ({
    skills: [{ id: "skill-alpha", name: "alpha", description: null, filePath: path.join(fakeHome, ".agents", "skills", "alpha", "SKILL.md"), manageable: false, pluginId: null, provider: null, registrySkillId: null, scope: "bb-user" as const }],
  }));
  const bot = await host.harness.behavior.callRpc("bot_create", {
    name: "Smoke", role: "Smoke test", hostId: "host-home", avatar, sectionId: null,
    linkedProjectIds: ["project"], soul: "You are Smoke.", skillIds: ["skill-alpha"],
  }) as BotMetadata;
  const thread = async () => (await host.harness.behavior.callRpc("conversation_create", { botId: bot.id, request: request() }) as { threadId: string }).threadId;
  const resolve = (providerId: string, threadId: string) => host.harness.behavior.resolveProviderEnv(providerId, { threadId, projectId: "project", hostId: "host-home" });
  return { host, bot, thread, resolve };
}

/** The caller's environment with the plugin's contribution applied, as BB's host does. */
function launchEnv(entries: readonly { name: string; value: string | { serverPath: string } }[], extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  for (const entry of entries) env[entry.name] = typeof entry.value === "string" ? entry.value : entry.value.serverPath;
  return { ...env, ...extra } as NodeJS.ProcessEnv;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, timeout = 240_000) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function report(leg: string, outcome: string) {
  process.stdout.write(`smoke ${leg}: ${outcome}\n`);
}

function skipOrFail(leg: string, reason: string) {
  if (required.has(leg)) throw new Error(`${leg} required but skipped: ${reason}`);
  report(leg, `SKIPPED (${reason})`);
}

describe("plugin-computed environment", () => {
  it("leaves Claude Code and Codex sign-in alone for a fresh bot thread and a stale pin, and still gives Devin its shadow HOME", async () => {
    const { host, bot, thread, resolve } = await scope();
    for (const providerId of ["claude-code", "codex"]) {
      expect(await resolve(providerId, await thread()), `${providerId} fresh thread`).toEqual([]);
    }

    // A thread an older version pinned to a per-bot home, with a real transcript in it.
    const legacy = await prepareSkillHomeFs({ baseDir, realHome: fakeHome, botId: bot.id, skillNames: ["alpha"] });
    const staleClaude = path.join(legacy.root, "claude");
    mkdirSync(path.join(staleClaude, "projects", "-smoke"), { recursive: true });
    writeFileSync(path.join(staleClaude, "projects", "-smoke", "old.jsonl"), "{}\n");
    const stale = await thread();
    host.store.pinSkillHome({ threadId: stale, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: staleClaude });
    expect(await resolve("claude-code", stale), "claude-code stale pin").toEqual([]);
    expect(existsSync(path.join(fakeHome, ".claude", "projects", "-smoke", "old.jsonl"))).toBe(true);

    const devin = await resolve("acp-devin", await thread());
    expect(devin).toEqual([expect.objectContaining({ name: "HOME" })]);
    expect(readdirSync(path.join(String(devin[0]!.value), ".agents", "skills"))).toEqual(["alpha"]);
    report("environment", "claude-code: no override; codex: no override; stale pin ignored, session copied; devin: HOME shadow");
  });
});

describe("real harness replies under the plugin-computed environment", () => {
  it("Claude Code replies", async () => {
    const { thread, resolve } = await scope();
    const env = launchEnv(await resolve("claude-code", await thread()));
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    const status = run("claude", ["auth", "status"], env, 60_000);
    if (!/"loggedIn":\s*true/.test(status.out)) return skipOrFail("claude-code", "claude is not signed in on this host");
    const reply = run("claude", ["-p", "Reply with exactly: SMOKE-OK", "--model", claudeModel, "--max-turns", "1"], env);
    report("claude-code", `${reply.status === 0 && reply.out.includes("SMOKE-OK") ? "PASS" : "FAIL"} model=${claudeModel} reply=${JSON.stringify(reply.out.trim().slice(0, 80))}`);
    expect(reply.out).toContain("SMOKE-OK");
  });

  // First turn runs under a retired per-bot CLAUDE_CONFIG_DIR, then the thread is
  // resumed through the plugin-computed (empty) environment. "signed-out" strips the
  // env tokens for the first turn, which is what Doji's threads did: Claude still
  // wrote a session and transcript ("Not logged in") that the next turn must resume.
  for (const first of ["signed-in", "signed-out"] as const) {
    it(`Claude Code resumes a ${first} session a retired per-bot home recorded`, async () => {
      const leg = `claude-code-resume-${first}`;
      const { host, bot, thread, resolve } = await scope();
      const home = path.join(work, `resume-home-${first}`);
      const legacy = path.join(baseDir, `${bot.id}-${first}`, "claude");
      mkdirSync(home, { recursive: true });
      const probe = launchEnv([], { HOME: home });
      if (!/"loggedIn":\s*true/.test(run("claude", ["auth", "status"], probe, 60_000).out)) return skipOrFail(leg, "claude's sign-in does not survive a different HOME on this host");
      const firstEnv: NodeJS.ProcessEnv = { ...probe, CLAUDE_CONFIG_DIR: legacy };
      if (first === "signed-out") for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]) delete firstEnv[name];
      const turn = run("claude", ["-p", "Remember the code word PINEAPPLE-42. Reply ok.", "--model", claudeModel, "--output-format", "json"], firstEnv);
      const sessionId = /"session_id":\s*"([0-9a-f-]{36})"/.exec(turn.out)?.[1];
      expect(sessionId, turn.out.slice(0, 200)).toBeTruthy();

      const threadId = await thread();
      host.store.pinSkillHome({ threadId, botId: bot.id, hostId: "host-home", providerId: "claude-code", homePath: legacy });
      adoptHome = home;
      const entries = await resolve("claude-code", threadId);
      adoptHome = fakeHome;
      expect(entries).toEqual([]);
      expect(readdirSync(path.join(home, ".claude", "projects")).length).toBeGreaterThan(0);
      const question = first === "signed-in" ? "What was the code word?" : "Reply with exactly: SMOKE-OK";
      const resumed = run("claude", ["-p", question, "--resume", sessionId!, "--model", claudeModel], launchEnv(entries, { HOME: home }));
      const expected = first === "signed-in" ? "PINEAPPLE-42" : "SMOKE-OK";
      report(leg, `${resumed.out.includes(expected) ? "PASS" : "FAIL"} resumed=${sessionId}`);
      expect(resumed.out).toContain(expected);
    });
  }

  it("Codex replies", async () => {
    const { thread, resolve } = await scope();
    const env = launchEnv(await resolve("codex", await thread()));
    expect(env.CODEX_HOME).toBeUndefined();
    if (run("codex", ["login", "status"], env, 60_000).out.includes("Not logged in")) return skipOrFail("codex", "codex is not signed in on this host");
    const args = ["exec", "--skip-git-repo-check", ...(codexModel ? ["-m", codexModel] : []), "Reply with exactly: SMOKE-OK"];
    const reply = run("codex", args, env);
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
    if (!/"loggedIn":\s*true/.test(run("claude", ["auth", "status"], env, 60_000).out)) return skipOrFail("switchable-claude", "claude is not signed in on this host");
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
