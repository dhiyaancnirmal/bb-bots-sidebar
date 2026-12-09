import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, PERSONAL_ID } from "./backend-fixture";
import { USER_WORDS_MARKER } from "../lib/message-lanes";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

async function setup() {
  const host = await backend(); hosts.push(host);
  // After the one-conversation-per-bot cutover, as on a live server: a new thread is a segment only when linked.
  host.store.setState("segments_since", 1);
  const a = await host.create("Atlas"), b = await host.create("Beryl");
  // Each bot has a conversation that is its main one.
  for (const bot of [a, b]) {
    host.threads.set(`thr_${bot.id.slice(4, 12)}`, makeThreadResponse({ id: `thr_${bot.id.slice(4, 12)}`, projectId: "project", environmentId: "env" }));
    host.store.bind(`thr_${bot.id.slice(4, 12)}`, bot.id);
    host.store.save({ ...host.store.require(bot.id), mainThreadId: `thr_${bot.id.slice(4, 12)}` });
  }
  const main = (bot: { id: string }) => `thr_${bot.id.slice(4, 12)}`;
  const run = host.harness.behavior.runCli.bind(host.harness.behavior);
  const texts = (threadId: string) => (host.spawnInputs.find((entry) => entry.threadId === threadId)!.input as { text?: string; visibility?: string }[]);
  return { host, a, b, main, run, texts };
}

describe("bb bots thread new", () => {
  it("starts a bot conversation that is bound before its first turn and becomes its main", async () => {
    const { host, a, run, texts } = await setup();
    const result = await run(["thread", "new", a.name, "--prompt", "Take over the release", "--title", "Release", "--json"]);
    expect(result.stderr || "").toBe("");
    expect(result.exitCode).toBe(0);
    const value = JSON.parse(result.stdout!);
    expect(value).toMatchObject({ botId: a.id, projectId: "project", hostId: "host-project", workspace: "checkout", main: true });
    expect(host.store.owner(value.threadId)).toBe(a.id);
    expect(host.store.require(a.id).mainThreadId).toBe(value.threadId);
    // The first turn's configuration was resolved inside spawn, as BB does: it is already the bot's.
    const first = host.initialConfigurations.find((entry) => entry.threadId === value.threadId)!;
    expect(first.instructions).toContain("# Bot: Atlas");
    expect(first.tools).toContain("bot_update_state");
    const spawn = host.spawnInputs.find((entry) => entry.threadId === value.threadId)!;
    expect(spawn.environment).toEqual({ type: "host", hostId: "host-project", workspace: { type: "unmanaged", path: null } });
    expect(spawn.title).toBe("Release");
    // From a bare command line the words are Dhiyaan's own, and the start token binds the thread.
    expect(texts(value.threadId).map((part) => part.text)).toEqual([
      "Take over the release",
      expect.stringContaining(USER_WORDS_MARKER),
      expect.stringMatching(/^\[bb-bot-start:[a-f0-9-]{36}\]\nThis conversation belongs to bot Atlas\./),
    ]);
  });

  it("sends an agent's first message as that agent's, never as Dhiyaan's words", async () => {
    const { host, a, b, main, run, texts } = await setup();
    const result = await run(["thread", "new", a.id, "--prompt", "Pick up from my notes", "--json"], { threadId: main(b) });
    expect(result.exitCode).toBe(0);
    const { threadId } = JSON.parse(result.stdout!);
    const parts = texts(threadId);
    expect(parts[0]!.text).toBe("**From Beryl**\n\nPick up from my notes");
    expect(parts[1]).toMatchObject({ visibility: "agent-only" });
    expect(parts[1]!.text).toContain(`bb bots message '${b.id}' '<reply>' --thread '${main(b)}'`);
    expect(parts.some((part) => part.text?.startsWith(USER_WORDS_MARKER))).toBe(false);
    // A top-level start cannot name a sender in BB (it would need a parent), and a parent would make it an agent.
    expect(host.threads.get(threadId)!.parentThreadId).toBeNull();
    expect(host.store.owner(threadId)).toBe(a.id);
  });

  it("keeps the bot's main conversation with --no-main", async () => {
    const { host, a, main, run } = await setup();
    const result = await run(["thread", "new", a.id, "--prompt", "Side task", "--no-main", "--json"]);
    expect(JSON.parse(result.stdout!)).toMatchObject({ main: false });
    expect(host.store.require(a.id).mainThreadId).toBe(main(a));
    expect(host.store.owner(JSON.parse(result.stdout!).threadId)).toBe(a.id);
  });

  it("uses the bot's saved model, workspace and first message, and lets flags override them", async () => {
    const { host, a, run, texts } = await setup();
    host.store.save({ ...host.store.require(a.id), launchPreset: { execution: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", permissionMode: "full" }, workspace: "worktree", initialPrompt: "Read the board first." } });
    const preset = JSON.parse((await run(["thread", "new", a.id, "--json"])).stdout!);
    expect(preset).toMatchObject({ workspace: "worktree", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" });
    const spawn = host.spawnInputs.find((entry) => entry.threadId === preset.threadId)!;
    expect(spawn).toMatchObject({ providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", permissionMode: "full" });
    expect(spawn.environment).toEqual({ type: "host", hostId: "host-project", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
    expect(texts(preset.threadId)[0]!.text).toBe("Read the board first.");

    // Another harness takes none of the preset's model settings unless they are given too.
    const other = JSON.parse((await run(["thread", "new", a.id, "--provider", "acp-antigravity", "--reasoning-level", "high", "--base-branch", "dev", "--prompt", "Go", "--json"])).stdout!);
    const otherSpawn = host.spawnInputs.find((entry) => entry.threadId === other.threadId)!;
    expect(otherSpawn).toMatchObject({ providerId: "acp-antigravity", reasoningLevel: "high", model: undefined, permissionMode: undefined });
    expect(otherSpawn.environment).toMatchObject({ workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "dev" } } });
  });

  it("takes --project and --machine by ID or exact name", async () => {
    const { host, a, run } = await setup();
    const result = JSON.parse((await run(["thread", "new", a.id, "--project", PERSONAL_ID, "--machine", "Execution machine", "--prompt", "Hi", "--json"])).stdout!);
    expect(result).toMatchObject({ projectId: PERSONAL_ID, hostId: "host-home", workspace: "personal" });
    expect(host.spawnInputs.find((entry) => entry.threadId === result.threadId)!.environment).toEqual({ type: "host", hostId: "host-home", workspace: { type: "personal" } });
    const byName = JSON.parse((await run(["thread", "new", a.id, "--project", "Project project", "--worktree", "--prompt", "Hi", "--json"])).stdout!);
    expect(byName).toMatchObject({ projectId: "project", workspace: "worktree" });
  });

  it("reads --prompt-file on the calling thread's machine, relative to its folder", async () => {
    const { a, b, main, run, texts, host } = await setup();
    host.harness.inspection.sdk.stub("environments.get", async () => ({ id: "env", hostId: "host-home", hostLifecycle: "active" }) as never);
    host.put("host-home", "/work/handoff.md", "Line one\nLine two\n");
    const caller = { threadId: main(b), cwd: "/work" };
    const result = JSON.parse((await run(["thread", "new", a.id, "--prompt-file", "handoff.md", "--json"], caller)).stdout!);
    expect(texts(result.threadId)[0]!.text).toBe("**From Beryl**\n\nLine one\nLine two");
    expect(await run(["thread", "new", a.id, "--prompt-file", "-"], caller)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("does not pass stdin") });
    expect(await run(["thread", "new", a.id, "--prompt-file", "/missing.md"], caller)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Could not read /missing.md") });
    host.put("host-home", "/work/huge.md", "x".repeat(400_001));
    expect(await run(["thread", "new", a.id, "--prompt-file", "huge.md"], caller)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("at most 400000") });
  });

  it("never reads --prompt-file on a machine it cannot confirm is the caller's", async () => {
    const { a, b, main, run, host } = await setup();
    // The same path on the server's machine must not stand in for the caller's.
    host.files.set("undefined:/work/handoff.md", "Wrong machine");
    host.put("host-home", "/work/handoff.md", "Wrong machine");
    // From a terminal the caller's machine is unknown.
    expect(await run(["thread", "new", a.id, "--prompt-file", "handoff.md"], { cwd: "/work" })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("--prompt \"$(cat <file>)\"") });
    // From a thread whose machine cannot be looked up, it fails closed.
    host.harness.inspection.sdk.stub("environments.get", async () => { throw new Error("HTTP 503"); });
    expect(await run(["thread", "new", a.id, "--prompt-file", "handoff.md"], { threadId: main(b), cwd: "/work" })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Could not find the machine this thread runs on") });
    host.harness.inspection.sdk.stub("environments.get", async () => ({ id: "env", hostId: "host-home", hostLifecycle: "removed" }) as never);
    expect(await run(["thread", "new", a.id, "--prompt-file", "handoff.md"], { threadId: main(b), cwd: "/work" })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Could not find the machine") });
    expect(host.spawnInputs).toEqual([]);
  });

  it("refuses what it cannot start, before spawning anything", async () => {
    const { host, a, run } = await setup();
    const refusals: [string[], string][] = [
      [["thread", "new", "Nobody", "--prompt", "Hi"], "Bot not found"],
      [["thread", "new", a.id], "first message"],
      [["thread", "new", a.id, "--project", PERSONAL_ID, "--worktree", "--prompt", "Hi"], "A worktree needs a work project"],
      [["thread", "new", a.id, "--base-branch", "dev", "--prompt", "Hi"], "--base-branch goes with a worktree"],
      [["thread", "new", a.id, "--project", "missing", "--prompt", "Hi"], "Project not found"],
      [["thread", "new", a.id, "--machine", "missing", "--prompt", "Hi"], "Machine not found"],
      [["thread", "new", a.id, "--prompt", "Hi", "--prompt-file", "x"], "not both"],
      [["thread", "new", a.id, "--force", "--prompt", "Hi"], "Unknown option: --force"],
      [["thread", "new", a.id, "--json", "--json", "--prompt", "Hi"], "Repeated option: --json"],
      [["thread", "new", a.id, "--prompt"], "Missing value for --prompt"],
      [["thread", "open", a.id], "Unknown thread command"],
    ];
    for (const [argv, message] of refusals) expect(await run(argv), argv.join(" ")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
    expect(host.spawnInputs).toEqual([]);
  });

  it("explains itself with --help", async () => {
    const { run } = await setup();
    for (const argv of [["thread"], ["thread", "--help"], ["thread", "new", "--help"], ["--help"]]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("bb bots thread new <bot-id-or-exact-name>");
      expect(result.stdout).toContain("bb bots thread attach <bot-id-or-exact-name> <thread-id>");
    }
  });
});

describe("bb bots thread attach", () => {
  it("binds an unbound thread to the bot and makes it main", async () => {
    const { host, a, run } = await setup();
    host.threads.set("thr_spawned", makeThreadResponse({ id: "thr_spawned", projectId: "project" }));
    const result = await run(["thread", "attach", a.name, "thr_spawned", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!)).toEqual({ botId: a.id, threadId: "thr_spawned", attached: true, movedFrom: null, threadIds: ["thr_spawned"], main: true });
    expect(host.store.owner("thr_spawned")).toBe(a.id);
    expect(host.store.require(a.id).mainThreadId).toBe("thr_spawned");
  });

  it("leaves the main conversation alone with --no-main", async () => {
    const { host, a, main, run } = await setup();
    host.threads.set("thr_side", makeThreadResponse({ id: "thr_side", projectId: "project" }));
    const result = await run(["thread", "attach", a.id, "thr_side", "--no-main"]);
    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("main thread is unchanged") });
    expect(host.store.owner("thr_side")).toBe(a.id);
    expect(host.store.require(a.id).mainThreadId).toBe(main(a));
  });

  it("moves another bot's thread, with the threads below it, only with --force", async () => {
    const { host, a, b, run } = await setup();
    host.threads.set("thr_theirs", makeThreadResponse({ id: "thr_theirs", projectId: "project" }));
    host.threads.set("thr_child", makeThreadResponse({ id: "thr_child", projectId: "project", parentThreadId: "thr_theirs" }));
    host.store.bind("thr_theirs", b.id); host.store.bind("thr_child", b.id);
    const refused = await run(["thread", "attach", a.id, "thr_theirs"]);
    expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(`belongs to Beryl (${b.id}). Add --force`) });
    expect(host.store.owner("thr_theirs")).toBe(b.id);
    const moved = JSON.parse((await run(["thread", "attach", a.id, "thr_theirs", "--force", "--json"])).stdout!);
    expect(moved).toMatchObject({ attached: true, movedFrom: b.id, threadIds: ["thr_theirs", "thr_child"], main: true });
    expect(host.store.owner("thr_theirs")).toBe(a.id);
    expect(host.store.owner("thr_child")).toBe(a.id);
  });

  it("never lets a thread attach itself, or a thread above it, to a bot, even with --force", async () => {
    const { host, a, b, main, run } = await setup();
    // Beryl's conversation, a worker under it, and a fork of that worker.
    host.threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", projectId: "project", parentThreadId: main(b) }));
    host.threads.set("thr_fork", makeThreadResponse({ id: "thr_fork", projectId: "project", sourceThreadId: "thr_worker" }));
    for (const [caller, target] of [[main(b), main(b)], ["thr_worker", main(b)], ["thr_fork", "thr_worker"], ["thr_fork", main(b)], ["thr_worker", "thr_worker"]] as const) {
      expect(await run(["thread", "attach", a.id, target, "--force"], { threadId: caller }), `${caller} → ${target}`).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("cannot attach itself, or a thread above it") });
    }
    expect(host.store.owner(main(b))).toBe(b.id);
    expect(host.store.owner("thr_worker")).toBeNull();
    // Afterwards Beryl's conversation still cannot read Atlas's memory.
    expect(await run(["memory", a.id], { threadId: main(b) })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("only its own bot's memory") });
    // A thread below the caller may be handed on; Dhiyaan's terminal may move any thread.
    expect(await run(["thread", "attach", a.id, "thr_worker", "--force", "--json"], { threadId: main(b) })).toMatchObject({ exitCode: 0 });
    expect(await run(["thread", "attach", a.id, main(b), "--force", "--no-main", "--json"])).toMatchObject({ exitCode: 0 });
    expect(host.store.owner(main(b))).toBe(a.id);
  });

  it("treats another bot's background thread as held by that bot", async () => {
    const { host, a, b, main, run } = await setup();
    host.threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", projectId: "project", parentThreadId: main(b) }));
    expect(await run(["thread", "attach", a.id, "thr_worker"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(`background thread of Beryl (${b.id}). Add --force`) });
    expect(host.store.owner("thr_worker")).toBeNull();
    // Beryl itself may take its own worker without --force.
    expect(JSON.parse((await run(["thread", "attach", b.id, "thr_worker", "--no-main", "--json"])).stdout!)).toMatchObject({ attached: true, movedFrom: null });
  });

  it("lets only one of two concurrent attaches without --force win", async () => {
    const { host, a, b, run } = await setup();
    host.threads.set("thr_free", makeThreadResponse({ id: "thr_free", projectId: "project" }));
    const results = await Promise.all([run(["thread", "attach", a.id, "thr_free"]), run(["thread", "attach", b.id, "thr_free"])]);
    expect(results.map((result) => result.exitCode).sort()).toEqual([0, 1]);
    const winner = results[0]!.exitCode === 0 ? a.id : b.id;
    expect(host.store.owner("thr_free")).toBe(winner);
    expect(results.find((result) => result.exitCode === 1)!.stderr).toContain("Add --force");
  });

  it("is a no-op bind for the bot's own thread, and still sets main", async () => {
    const { host, a, run } = await setup();
    host.threads.set("thr_mine", makeThreadResponse({ id: "thr_mine", projectId: "project" }));
    host.store.bind("thr_mine", a.id);
    expect(JSON.parse((await run(["thread", "attach", a.id, "thr_mine", "--json"])).stdout!)).toMatchObject({ attached: false, movedFrom: null, threadIds: [], main: true });
    expect(host.store.require(a.id).mainThreadId).toBe("thr_mine");
  });

  it("refuses unknown bots and threads, archived threads and malformed IDs", async () => {
    const { host, a, run } = await setup();
    host.threads.set("thr_old", makeThreadResponse({ id: "thr_old", projectId: "project", archivedAt: 5 }));
    const refusals: [string[], string][] = [
      [["thread", "attach", "Nobody", "thr_old"], "Bot not found"],
      [["thread", "attach", a.id, "thr_missing"], "Thread thr_missing was not found"],
      [["thread", "attach", a.id, "thr_old"], "archived or deleted"],
      [["thread", "attach", a.id, "not-a-thread"], "Give a thread ID"],
      [["thread", "attach", a.id], "Supply one bot and one thread ID"],
      [["thread", "attach", a.id, "thr_old", "--prompt", "x"], "Unknown option: --prompt"],
    ];
    for (const [argv, message] of refusals) expect(await run(argv), argv.join(" ")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
    expect(host.store.owner("thr_old")).toBeNull();
  });
});
