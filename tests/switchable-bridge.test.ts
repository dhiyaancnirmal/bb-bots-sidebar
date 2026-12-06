// The bots-switchable bridge against a fake stock ACP kit: the switch state machine across all
// four harnesses, per-harness env isolation, redacted handoff notes and failure rollback.
import { describe, expect, it } from "vitest";
import { MAX_STREAMS, STREAM_MAX_CHARS, createSwitchableBridge, messageKey, type BridgePersistence, type ThreadState } from "../lib/switchable/bridge";
import { HARNESSES, HARNESS_SPECS, joinModel, type Harness } from "../lib/switchable/harnesses";
import { SWITCH_ENV_PREFIX } from "../lib/switchable/env";
import { harnessBridgeOptions } from "../lib/switchable/provider";
import { fakeKey } from "./fake-keys";

type Json = any;
const PLUGIN_ID = "bots-sidebar";
const COMMAND_HARNESS: Record<string, Harness> = {
  "claude-agent-acp": "claude", "codex-acp": "codex", agy: "antigravity", "agy-pool": "antigravity", devin: "devin", "devin-pool": "devin",
};

/** Every harness's pooled routing, as unified-pool contributes it to bots-switchable (values are synthetic). */
function pooledEnv(): Record<string, string> {
  return {
    BB_THREAD_ID: "thread-1",
    [`${SWITCH_ENV_PREFIX.claude}ANTHROPIC_BASE_URL`]: "http://hub/claude",
    [`${SWITCH_ENV_PREFIX.claude}ANTHROPIC_AUTH_TOKEN`]: "claude-token",
    [`${SWITCH_ENV_PREFIX.claude}_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`]: "1",
    [`${SWITCH_ENV_PREFIX.codex}CODEX_OPENAI_BASE_URL`]: "http://hub/v1",
    [`${SWITCH_ENV_PREFIX.codex}CODEX_POOL_AUTH_TOKEN`]: "codex-token",
    [`${SWITCH_ENV_PREFIX.devin}BB_UNIFIED_POOL_DEVIN_URL`]: "http://hub/devin",
    [`${SWITCH_ENV_PREFIX.devin}BB_UNIFIED_POOL_TOKEN`]: "devin-token",
    [`${SWITCH_ENV_PREFIX.antigravity}BB_UNIFIED_POOL_ANTIGRAVITY_URL`]: "http://hub/agy",
    [`${SWITCH_ENV_PREFIX.antigravity}BB_UNIFIED_POOL_TOKEN`]: "agy-token",
    // Never mapped, whatever arrives under a prefix.
    [`${SWITCH_ENV_PREFIX.claude}CLAUDE_CONFIG_DIR`]: "/tmp/per-bot-claude",
    [`${SWITCH_ENV_PREFIX.codex}CODEX_HOME`]: "/tmp/per-bot-codex",
  };
}
const OTHER_TOKENS = (harness: Harness) => (["claude-token", "codex-token", "devin-token", "agy-token"] as const).filter((token) => !token.startsWith(harness === "antigravity" ? "agy" : harness));

function memoryPersistence(initial: Record<string, ThreadState> = {}) {
  const threads: Record<string, ThreadState> = structuredClone(initial);
  let names: Record<string, string> = {};
  const persistence: BridgePersistence = {
    loadThread: (threadId) => threads[threadId] ? structuredClone(threads[threadId]) : null,
    saveThread: (threadId, value) => { threads[threadId] = structuredClone(value); },
    loadModelNames: () => ({ ...names }),
    saveModelNames: (value) => { names = { ...value }; },
  };
  return { persistence, saved: () => threads };
}

/** A stand-in for the stock ACP kit: one session per BB thread, replies written to its stdout. */
function harness(options: {
  failStart?: Harness[]; failList?: Harness[]; health?: Partial<Record<Harness, string>>; persistence?: BridgePersistence;
  /** Harnesses whose session starts but which refuse the turn itself. */
  failTurn?: Harness[];
  /** Session starts answer on a later tick, as a real agent does. */
  slowStart?: boolean;
  /** Assistant text per reply, and whether the turn ends without closing it. */
  reply?: { text?: string; unclosed?: boolean };
} = {}) {
  const calls: Json[] = [];
  const out: Json[] = [];
  const sessions = new Map<string, string>();
  let sessionSeq = 0;
  let bridge: ReturnType<typeof createSwitchableBridge>;
  const stdout = (message: Json) => { for (const line of bridge.onOutputLine(JSON.stringify(message))) out.push(JSON.parse(line)); };
  const inner = {
    handleLine(line: string) {
      const msg = JSON.parse(line);
      calls.push(msg);
      const launch = msg.params?.options?.providerOptions?.acpLaunchSpec ?? msg.params?.providerOptions?.acpLaunchSpec;
      const which = launch ? COMMAND_HARNESS[launch.command] : undefined;
      if (msg.method === "model/list") {
        if (which && options.failList?.includes(which)) return stdout({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: `${which} not signed in` } });
        const models = which === "codex"
          ? [{ id: "gpt-6.2-sol", displayName: "6.2 Sol", sessionOptions: [{ id: "x" }] }]
          : [{ id: `${which}-model`, displayName: `${which} model` }];
        return stdout({ jsonrpc: "2.0", id: msg.id, result: { models } });
      }
      if (msg.method === "provider/health") {
        return stdout({ jsonrpc: "2.0", id: msg.id, result: { supported: true, health: { status: (which && options.health?.[which]) ?? "ready" } } });
      }
      if (msg.method === "thread/start" || msg.method === "thread/resume") {
        sessions.delete(msg.params.threadId); // the kit stops the existing session first
        if (which && options.failStart?.includes(which)) return stdout({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `${which} exited` } });
        const providerThreadId = msg.method === "thread/resume" ? msg.params.providerThreadId : `${which}-session-${++sessionSeq}`;
        sessions.set(msg.params.threadId, providerThreadId);
        const answer = () => stdout({ jsonrpc: "2.0", id: msg.id, result: { providerThreadId, sessionRestorable: true } });
        if (options.slowStart) { setTimeout(answer, 5); return; }
        return answer();
      }
      if (msg.method === "turn/start") {
        const threadId = msg.params.threadId;
        if (!sessions.has(threadId)) return stdout({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "No active ACP session" } });
        if (which && options.failTurn?.includes(which)) return stdout({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `${which} refused the prompt` } });
        const key = { providerItemId: `msg-${calls.length}` };
        stdout({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas: [
          { kind: "turn.open" },
          { kind: "item.textDelta", channel: "agentMessage", key, text: options.reply?.text ?? `reply from ${which}` },
          ...(options.reply?.unclosed ? [] : [{ kind: "item.textClose", channel: "agentMessage", key }]),
          { kind: "extension.state", extensionKind: "bb/session-options", payload: { options: [{ id: "speed" }] } },
        ] } });
        return stdout({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
      return stdout({ jsonrpc: "2.0", id: msg.id, result: {} });
    },
  };
  const memory = memoryPersistence();
  let now = 1_000;
  bridge = createSwitchableBridge({
    inner, pluginId: PLUGIN_ID, persistence: options.persistence ?? memory.persistence,
    emit: (line) => out.push(JSON.parse(line)), now: () => ++now,
  });
  let requestId = 0;
  const providerOptions = { harnesses: harnessBridgeOptions() };
  const options_ = (model: string) => ({ model, reasoningLevel: "medium", envVars: pooledEnv(), providerOptions });
  async function request(method: string, params: Json) {
    const id = ++requestId;
    await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    await new Promise((resolve) => setTimeout(resolve, options.slowStart ? 20 : 0));
    return out.find((msg) => msg.id === id);
  }
  const extensionStates = () => out.filter((msg) => msg.method === "thread/delta").flatMap((msg) => msg.params.deltas).filter((delta: Json) => delta.extensionKind === `${PLUGIN_ID}/switches`);
  return {
    bridge, calls, out, saved: memory.saved,
    start: (model: string, threadId = "thread-1") => request("thread/start", { threadId, cwd: "/work", options: options_(model) }),
    resume: (model: string, providerThreadId: string, threadId = "thread-1") => request("thread/resume", { threadId, cwd: "/work", providerThreadId, options: options_(model) }),
    turn: (model: string, text: string, threadId = "thread-1", extra: Json[] = []) => request("turn/start", { threadId, clientRequestId: `req-${requestId + 1}`, input: [...extra, { type: "text", text, mentions: [] }], options: options_(model) }),
    /** Sends without waiting, for ordering tests. */
    fire: (method: string, params: Json) => { const id = ++requestId; void bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params })); return id; },
    options: options_,
    reply: (id: number) => out.find((msg) => msg.id === id),
    active: () => extensionStates().at(-1)?.payload.active,
    modelList: () => request("model/list", { envVars: pooledEnv(), providerOptions }),
    health: () => request("provider/health", { envVars: pooledEnv(), providerOptions }),
    lastCall: (method: string) => calls.filter((call) => call.method === method).at(-1),
    switches: () => extensionStates().at(-1)?.payload.switches ?? [],
  };
}

const MODELS: Record<Harness, string> = {
  claude: joinModel("claude", "claude-opus-5-5"), codex: joinModel("codex", "gpt-6.2-sol"),
  antigravity: joinModel("antigravity", "gemini-4-neon"), devin: joinModel("devin", "swe-2-1-medium"),
};

function expectIsolated(call: Json, harnessId: Harness) {
  const options = call.params.options;
  const launch = options.providerOptions.acpLaunchSpec;
  const serialized = JSON.stringify(call);
  expect(serialized, "no prefixed var reaches any child").not.toMatch(/BB_SWITCH_/);
  for (const token of OTHER_TOKENS(harnessId)) expect(serialized, `${harnessId} must not see ${token}`).not.toContain(token);
  expect(launch.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(launch.env.CODEX_HOME).toBeUndefined();
  expect(options.envVars.BB_THREAD_ID).toBe("thread-1");
  expect(options.providerOptions.harnesses).toBeUndefined();
  expect(options.providerOptions.acpDialect).toBe(HARNESS_SPECS[harnessId].acpDialect);
}

describe("switchable bridge", () => {
  it("drives each of the four harnesses with only its own pooled env", async () => {
    for (const target of HARNESSES) {
      const h = harness();
      await h.start(MODELS[target]);
      const call = h.lastCall("thread/start");
      expectIsolated(call, target);
      expect(call.params.options.model).toBe(MODELS[target].split("::")[1]);
      const env = call.params.options.providerOptions.acpLaunchSpec.env;
      if (target === "claude") expect(env).toEqual({ ANTHROPIC_BASE_URL: "http://hub/claude", ANTHROPIC_AUTH_TOKEN: "claude-token", _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1" });
      if (target === "codex") expect(env).toEqual({ CODEX_OPENAI_BASE_URL: "http://hub/v1", CODEX_POOL_AUTH_TOKEN: "codex-token" });
      if (target === "devin") expect(env).toEqual({ BB_UNIFIED_POOL_DEVIN_URL: "http://hub/devin", BB_UNIFIED_POOL_TOKEN: "devin-token" });
      if (target === "antigravity") expect(env).toEqual({ BB_UNIFIED_POOL_ANTIGRAVITY_URL: "http://hub/agy", BB_UNIFIED_POOL_TOKEN: "agy-token" });
      // Pooled Devin and Antigravity run through their launchers, which keep the hub token from the agent.
      const command = call.params.options.providerOptions.acpLaunchSpec.command;
      expect(command).toBe({ claude: "claude-agent-acp", codex: "codex-acp", devin: "devin-pool", antigravity: "agy-pool" }[target]);
      const turn = await h.turn(MODELS[target], "hello");
      expect(turn).toEqual({ jsonrpc: "2.0", id: expect.any(Number), result: {} });
      expectIsolated(h.lastCall("turn/start"), target);
    }
  });

  it("switches Claude → Codex → Antigravity → Devin on one BB thread, carrying a handoff note each time", async () => {
    const h = harness();
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "turn one: remember PINEAPPLE");
    let previous: Harness = "claude";
    for (const target of ["codex", "antigravity", "devin"] as const) {
      const before = h.calls.length;
      await h.turn(MODELS[target], `now on ${target}`);
      const started = h.calls.slice(before).find((call) => call.method === "thread/start");
      expect(started, `a ${target} session starts for the same BB thread`).toMatchObject({ params: { threadId: "thread-1", cwd: "/work" } });
      expectIsolated(started, target);
      const turn = h.lastCall("turn/start");
      expectIsolated(turn, target);
      expect(turn.params.providerThreadId).toMatch(new RegExp(`^${target}-session-`));
      const [note, user] = turn.params.input;
      expect(note.text).toMatch(/^\[Handoff note\] This conversation was running on /);
      expect(note.text).toContain(`now continues on ${HARNESS_SPECS[target].label}`);
      expect(note.text).toContain("turn one: remember PINEAPPLE");
      expect(note.text).toContain(`reply from ${previous}`);
      expect(user.text).toBe(`now on ${target}`);
      expect(h.out).toContainEqual({ jsonrpc: "2.0", method: "thread/delta", params: { threadId: "thread-1", deltas: expect.arrayContaining([{ kind: "thread.identity", providerThreadId: turn.params.providerThreadId }]) } });
      previous = target;
    }
    const switches = h.switches();
    expect(switches.map((record: Json) => `${record.fromHarness}->${record.toHarness}`)).toEqual(["claude->codex", "codex->antigravity", "antigravity->devin"]);
    expect(switches[0]).toMatchObject({ toModel: MODELS.codex, fromModel: MODELS.claude, text: "Switched to Codex · gpt-6.2-sol", messageKey: messageKey("now on codex"), clientRequestId: expect.stringMatching(/^req-/) });
    expect(h.saved()["thread-1"]).toMatchObject({ harness: "devin", model: MODELS.devin });
  });

  it("keeps a same-harness model change on the live session with no note", async () => {
    const h = harness();
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "one");
    const before = h.calls.length;
    await h.turn(joinModel("claude", "claude-sonnet-5-5"), "two");
    expect(h.calls.slice(before).map((call) => call.method)).toEqual(["turn/start"]);
    expect(h.lastCall("turn/start").params.input).toEqual([{ type: "text", text: "two", mentions: [] }]);
    expect(h.switches()).toEqual([]);
  });

  it("scrubs secrets from every handoff note before it crosses to another vendor", async () => {
    const h = harness();
    const key = fakeKey("sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz0123456789");
    const github = fakeKey("ghp_", "0123456789abcdefghijklmnopqrstuvwxyzAB");
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, `use ${key} and ${github} for the deploy`);
    await h.turn(MODELS.codex, "continue");
    const note = h.lastCall("turn/start").params.input[0].text;
    expect(note).toContain("for the deploy");
    expect(note).not.toContain(key);
    expect(note).not.toContain(github);
    // The stored transcript is redacted too, so the thread's state file never keeps the raw secret.
    expect(JSON.stringify(h.saved())).not.toContain(key);
  });

  it("rolls back to the previous harness's session when the target fails to start", async () => {
    const h = harness({ failStart: ["codex"] });
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "one");
    const session = h.saved()["thread-1"]!.providerThreadId!;
    const reply = await h.turn(MODELS.codex, "two");
    expect(reply.error.message).toMatch(/^Switching to Codex failed: codex exited\. The conversation stays on Claude Code\.$/);
    const resumed = h.lastCall("thread/resume");
    expect(resumed.params).toMatchObject({ threadId: "thread-1", providerThreadId: session, options: { model: "claude-opus-5-5" } });
    expectIsolated(resumed, "claude");
    expect(h.saved()["thread-1"]).toMatchObject({ harness: "claude", model: MODELS.claude, providerThreadId: session });
    expect(h.switches()).toEqual([]);
    // The thread still works on the harness it stayed on.
    expect(await h.turn(MODELS.claude, "three")).toMatchObject({ result: {} });
  });

  it("starts fresh instead of resuming another harness's session after an idle model change", async () => {
    const h = harness();
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "one");
    const claudeSession = h.saved()["thread-1"]!.providerThreadId!;
    await h.resume(MODELS.antigravity, claudeSession);
    const started = h.lastCall("thread/start");
    expect(started.params.providerThreadId).toBeUndefined();
    expectIsolated(started, "antigravity");
    expect(h.calls.filter((call) => call.method === "thread/resume")).toEqual([]);
    await h.turn(MODELS.antigravity, "two");
    expect(h.lastCall("turn/start").params.input[0].text).toContain("This conversation was running on Claude Code · claude-opus-5-5");
    expect(h.switches().map((record: Json) => record.toHarness)).toEqual(["antigravity"]);
  });

  it("resumes the same harness's session in place", async () => {
    const h = harness();
    await h.start(MODELS.codex);
    const session = h.saved()["thread-1"]!.providerThreadId!;
    await h.resume(MODELS.codex, session);
    expect(h.lastCall("thread/resume").params.providerThreadId).toBe(session);
  });

  it("lists every harness's models as composite ids, tolerating one harness that fails", async () => {
    const h = harness({ failList: ["devin"] });
    const reply = await h.modelList();
    const ids = reply.result.models.map((model: Json) => model.id);
    expect(ids).toEqual(["claude::claude-model", "codex::gpt-6.2-sol", "antigravity::antigravity-model"]);
    expect(reply.result.models.find((model: Json) => model.id === "codex::gpt-6.2-sol")).toMatchObject({ displayName: "Codex · GPT-6.2 Sol", isDefault: false });
    expect(reply.result.models[0].isDefault).toBe(true);
    expect(JSON.stringify(reply)).not.toContain("sessionOptions");
    for (const call of h.calls.filter((c) => c.method === "model/list")) {
      const which = COMMAND_HARNESS[call.params.providerOptions.acpLaunchSpec.command]!;
      expect(JSON.stringify(call)).not.toMatch(/BB_SWITCH_/);
      for (const token of OTHER_TOKENS(which)) expect(JSON.stringify(call)).not.toContain(token);
    }
    // Labels learned from the catalog name later switches.
    await h.start(MODELS.claude);
    await h.turn("codex::gpt-6.2-sol", "go");
    expect(h.switches()[0].text).toBe("Switched to Codex · GPT-6.2 Sol");
  });

  it("answers model/list with an error only when no harness lists anything", async () => {
    const h = harness({ failList: [...HARNESSES] });
    const reply = await h.modelList();
    expect(reply.error.message).toMatch(/^No harness listed models\. Claude Code: claude not signed in; Codex: codex not signed in/);
  });

  it("reports ready when any harness is ready and names the ones that are not, each checked with only its own env", async () => {
    const h = harness({ health: { claude: "unauthenticated", antigravity: "not_installed" } });
    const reply = await h.health();
    expect(reply.result).toMatchObject({ supported: true, health: { status: "ready", canInstall: false, loginCommand: null } });
    expect(reply.result.health.statusMessage).toBe("Ready: Codex, Devin. Unavailable: Claude Code (not signed in), Antigravity (not installed).");
    const calls = h.calls.filter((c) => c.method === "provider/health");
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const which = COMMAND_HARNESS[call.params.providerOptions.acpLaunchSpec.command]!;
      expect(JSON.stringify(call)).not.toMatch(/BB_SWITCH_/);
      for (const token of OTHER_TOKENS(which)) expect(JSON.stringify(call)).not.toContain(token);
    }
    const none = await harness({ health: { claude: "unauthenticated", codex: "not_installed", antigravity: "not_installed", devin: "not_installed" } }).health();
    expect(none.result.health.status).toBe("unauthenticated");
    expect(none.result.health.statusMessage).toMatch(/^No harness is ready\. Claude Code \(not signed in\), Codex \(not installed\)/);
  });

  it("publishes no per-harness session options, so the picker never locks the thread to one harness", async () => {
    const h = harness();
    await h.start(MODELS.devin);
    await h.turn(MODELS.devin, "go");
    const options = h.out.filter((msg) => msg.method === "thread/delta").flatMap((msg) => msg.params.deltas).filter((delta: Json) => delta.extensionKind === "bb/session-options");
    expect(options.length).toBeGreaterThan(0);
    for (const delta of options) expect(delta.payload).toEqual({ options: [] });
  });

  it("swallows its own internal responses and forwards everything else untouched", () => {
    const h = harness();
    expect(h.bridge.onOutputLine("not json")).toEqual(["not json"]);
    expect(h.bridge.onOutputLine(JSON.stringify({ jsonrpc: "2.0", id: "bots-switch:999", result: {} }))).toEqual([]);
    const other = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } });
    expect(h.bridge.onOutputLine(other)).toEqual([other]);
  });

  it("restores thread state across bridge processes", async () => {
    const memory = memoryPersistence();
    const first = harness({ persistence: memory.persistence });
    await first.start(MODELS.claude);
    await first.turn(MODELS.claude, "one");
    const second = harness({ persistence: memory.persistence });
    await second.start(MODELS.claude);
    await second.turn(MODELS.codex, "two");
    expect(second.lastCall("turn/start").params.input[0].text).toContain("reply from claude");
    expect(memory.saved()["thread-1"]).toMatchObject({ harness: "codex" });
  });

  it("never lets two workspace bridges erase each other's threads", async () => {
    const memory = memoryPersistence();
    const a = harness({ persistence: memory.persistence });
    const b = harness({ persistence: memory.persistence });
    await a.start(MODELS.claude, "thread-a");
    await b.start(MODELS.codex, "thread-b");
    await a.turn(MODELS.claude, "a again", "thread-a");
    expect(Object.keys(memory.saved()).sort()).toEqual(["thread-a", "thread-b"]);
  });

  it("hands over only what the user can see, and keeps no prompt text in extension state", async () => {
    const h = harness();
    const agentOnly = { type: "text", text: "BOT CONTEXT: private memory of the bot", mentions: [], visibility: "agent-only" };
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "visible question", "thread-1", [agentOnly]);
    await h.turn(MODELS.codex, "secret plan for the launch", "thread-1", [agentOnly]);
    const note = h.lastCall("turn/start").params.input[0].text;
    expect(note).toContain("visible question");
    expect(note).not.toContain("BOT CONTEXT");
    expect(JSON.stringify(h.saved())).not.toContain("BOT CONTEXT");
    const record = h.switches()[0];
    expect(record.messageKey).toBe(messageKey("secret plan for the launch"));
    const published = JSON.stringify(h.out.filter((msg) => msg.method === "thread/delta"));
    expect(published).not.toContain("secret plan");
  });

  it("keeps the thread's harness and session when an idle switch fails to start, and holds later requests until it answers", async () => {
    const h = harness({ failStart: ["antigravity"], slowStart: true });
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "one");
    const before = structuredClone(h.saved()["thread-1"]!);
    // BB resumes on Antigravity and immediately queues a turn behind it.
    const resume = h.fire("thread/resume", { threadId: "thread-1", cwd: "/work", providerThreadId: before.providerThreadId, options: h.options(MODELS.antigravity) });
    const turn = h.fire("turn/start", { threadId: "thread-1", clientRequestId: "req-x", input: [{ type: "text", text: "two", mentions: [] }], options: h.options(MODELS.claude) });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.reply(resume).error.message).toBe("Switching to Antigravity failed: antigravity exited. The conversation stays on Claude Code.");
    const after = h.saved()["thread-1"]!;
    expect({ harness: after.harness, providerThreadId: after.providerThreadId, model: after.model, pendingSwitch: after.pendingSwitch })
      .toEqual({ harness: "claude", providerThreadId: before.providerThreadId, model: MODELS.claude, pendingSwitch: undefined });
    expect(h.active()).toMatchObject({ harness: "claude", model: MODELS.claude });
    // The queued turn ran only after the failed start answered, on the thread's real harness.
    const order = h.calls.map((call) => call.method);
    expect(order.lastIndexOf("thread/start")).toBeLessThan(order.lastIndexOf("turn/start"));
    expect(h.reply(turn)).toMatchObject({ result: {} });
    expect(h.switches()).toEqual([]);
  });

  it("records a switch only once the new harness accepts the turn", async () => {
    const refusing: Harness[] = ["codex"];
    const h = harness({ failTurn: refusing });
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "one");
    const refused = await h.turn(MODELS.codex, "two");
    expect(refused.error.message).toBe("codex refused the prompt");
    expect(h.switches()).toEqual([]);
    expect(h.active()).toMatchObject({ harness: "codex" });
    // The new session never read the note, so the next accepted turn carries it and is the switch.
    refusing.length = 0;
    expect(await h.turn(MODELS.codex, "three")).toMatchObject({ result: {} });
    expect(h.lastCall("turn/start").params.input[0].text).toMatch(/^\[Handoff note\] This conversation was running on Claude Code/);
    expect(h.switches().map((record: Json) => `${record.fromHarness}->${record.toHarness}`)).toEqual(["claude->codex"]);
  });

  it("publishes what actually runs, so a rolled-back switch is never shown as current", async () => {
    const h = harness({ failStart: ["codex"] });
    await h.start(MODELS.claude);
    await h.turn(MODELS.codex, "two");
    expect(h.active()).toEqual({ harness: "claude", model: MODELS.claude, label: "Claude Code · claude-opus-5-5" });
  });

  it("bounds in-flight assistant text and drops it when the turn ends", async () => {
    const h = harness({ reply: { text: "x".repeat(STREAM_MAX_CHARS * 3), unclosed: true } });
    await h.start(MODELS.claude);
    await h.turn(MODELS.claude, "write a lot");
    const [stream] = [...h.bridge.streams.values()];
    expect(stream!.text.length).toBe(STREAM_MAX_CHARS);
    h.bridge.onOutputLine(JSON.stringify({ jsonrpc: "2.0", method: "thread/delta", params: { threadId: "thread-1", deltas: [{ kind: "turn.boundary", status: "interrupted" }] } }));
    expect(h.bridge.streams.size).toBe(0);
    for (let i = 0; i < MAX_STREAMS + 20; i++) {
      h.bridge.onOutputLine(JSON.stringify({ jsonrpc: "2.0", method: "thread/delta", params: { threadId: "thread-1", deltas: [{ kind: "item.textDelta", channel: "agentMessage", key: { i }, text: "y" }] } }));
    }
    expect(h.bridge.streams.size).toBe(MAX_STREAMS);
    await h.bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "thread/stop", params: { threadId: "thread-1" } }));
    expect(h.bridge.streams.size).toBe(0);
  });
});
