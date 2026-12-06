// The bots-switchable provider bridge (graduated from spikes/BOT-37).
//
// It wraps the SDK's stock ACP bridge (one per process, sessions keyed by BB thread id) and
// adds one thing: when a turn asks for a model from a different harness, it starts the new
// harness's ACP session for the same BB thread (the kit stops the old one), announces the new
// provider session id, records the switch as extension state, and sends the turn with a
// redacted agent-only note of the recent public conversation in front of the user's message.
//
// Everything here is plain logic over injected I/O so the state machine is unit-tested
// without a real agent: `inner` is the stock bridge, `emit` writes one line to the runtime,
// and the stock bridge's own output reaches `onOutputLine` through the stdout tap.
import { childLaunch, takeSwitchEnv } from "./env";
import { handoffNote, pushTurn, type Turn } from "./handoff-note";
import { HARNESSES, HARNESS_SPECS, harnessModelLabel, joinModel, isHarness, splitModel, type AcpLaunch, type Harness } from "./harnesses";
import { SWITCHES_MAX, switchesExtensionKind, type SwitchRecord } from "./records";

type Json = any;

export type ThreadState = {
  harness: Harness;
  model: string;
  providerThreadId?: string;
  construction?: Json;
  transcript: Turn[];
  switches: SwitchRecord[];
  /** A harness change that happened while the session was released (resume path). */
  pendingSwitch?: { from: Harness; fromModel: string };
  updatedAt: number;
};

export type BridgePersistence = {
  loadThreads(): Record<string, ThreadState>;
  saveThreads(threads: Record<string, ThreadState>): void;
  loadModelNames(): Record<string, string>;
  saveModelNames(names: Record<string, string>): void;
};

export type SwitchableBridgeDeps = {
  inner: { handleLine(line: string): unknown };
  emit(line: string): void;
  persistence: BridgePersistence;
  log?(message: string): void;
  now?(): number;
  /** The plugin id BB started the bridge for; extension kinds are namespaced by it. */
  pluginId: string;
  /** BB_SWITCH_* the bridge process inherited; already removed from process.env. */
  processSwitchEnv?: Record<string, string>;
};

const INNER_ID_PREFIX = "bots-switch:";
export const MAX_THREADS = 500;

/** The harness launch the request names, falling back to the built-in spec. */
function configuredLaunch(providerOptions: Json, harness: Harness): { launch: AcpLaunch; dialect: string } {
  const override = providerOptions?.harnesses?.[harness];
  const spec = HARNESS_SPECS[harness];
  const launch = override?.acpLaunchSpec;
  const valid = launch && typeof launch.command === "string" && launch.command.trim() && Array.isArray(launch.args)
    && launch.args.every((arg: unknown) => typeof arg === "string");
  return {
    launch: valid ? { ...spec.acpLaunchSpec, ...launch, env: { ...(launch.env ?? {}) } } : spec.acpLaunchSpec,
    dialect: typeof override?.acpDialect === "string" && override.acpDialect ? override.acpDialect : spec.acpDialect,
  };
}

const HEALTH_WORDS: Record<string, string> = {
  not_installed: "not installed",
  unauthenticated: "not signed in",
  expired: "sign-in expired",
  unsupported_version: "needs an update",
  unknown: "status unknown",
};

function inputText(input: Json[] | undefined): string {
  return (input ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

export function createSwitchableBridge(deps: SwitchableBridgeDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const processSwitchEnv = deps.processSwitchEnv ?? {};
  const threads = new Map<string, ThreadState>(Object.entries(safe(() => deps.persistence.loadThreads(), {})));
  const modelNames = new Map<string, string>(Object.entries(safe(() => deps.persistence.loadModelNames(), {})));
  const pending = new Map<string, (msg: Json) => void>();
  const startRequests = new Map<string | number, string>();
  const streams = new Map<string, string>();
  const chains = new Map<string, Promise<void>>();
  let nextId = 1;

  function safe<T>(read: () => T, fallback: T): T {
    try { return read() ?? fallback; } catch (error) { log(`state read failed: ${String(error)}`); return fallback; }
  }

  function save() {
    if (threads.size > MAX_THREADS) {
      const oldest = [...threads.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt).slice(0, threads.size - MAX_THREADS);
      for (const [id] of oldest) threads.delete(id);
    }
    try { deps.persistence.saveThreads(Object.fromEntries(threads)); } catch (error) { log(`state save failed: ${String(error)}`); }
  }

  const send = (message: Json) => deps.emit(JSON.stringify(message));
  const emitDeltas = (threadId: string, deltas: Json[]) => send({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } });

  function modelLabel(model: string): string {
    const name = modelNames.get(model);
    if (name) return name;
    const split = splitModel(model);
    return split ? harnessModelLabel(split.harness, split.native) : model;
  }

  /** Strips every BB_SWITCH_* var from a forwarded message's top-level envVars. */
  function cleanEnvVars(params: Json): Json {
    if (!params?.envVars || typeof params.envVars !== "object") return params;
    const envVars = { ...params.envVars };
    takeSwitchEnv(envVars);
    return { ...params, envVars };
  }

  /** The execution options the stock bridge sees: the native model id plus that harness's isolated launch. */
  function nativeOptions(options: Json, harness: Harness): Json {
    const { harnesses: _h, ...rest } = options?.providerOptions ?? {};
    const { launch, dialect } = configuredLaunch(options?.providerOptions, harness);
    const child = childLaunch(harness, launch, options?.envVars, processSwitchEnv);
    const split = splitModel(options?.model);
    const native = split && split.harness === harness ? split.native : "default";
    const out: Json = { ...options, model: native, providerOptions: { ...rest, acpLaunchSpec: child.acpLaunchSpec, acpDialect: dialect } };
    if (child.envVars === undefined) delete out.envVars; else out.envVars = child.envVars;
    return out;
  }

  function innerRequest(method: string, params: Json): Promise<Json> {
    const id = `${INNER_ID_PREFIX}${nextId++}`;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      Promise.resolve(deps.inner.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }))).catch((error) => {
        pending.delete(id);
        resolve({ error: { code: -32000, message: String(error?.message ?? error) } });
      });
    });
  }

  function record(st: ThreadState, turn: Turn) {
    pushTurn(st.transcript, turn);
    st.updatedAt = now();
  }

  function observeDeltas(params: Json) {
    const threadId: string = params?.threadId;
    const st = threads.get(threadId);
    if (!st || !Array.isArray(params?.deltas)) return;
    let changed = false;
    for (const delta of params.deltas) {
      const key = `${threadId}\u0000${JSON.stringify(delta?.key)}`;
      if (delta?.kind === "item.textDelta" && delta.channel === "agentMessage") {
        streams.set(key, (streams.get(key) ?? "") + (delta.text ?? ""));
      } else if (delta?.kind === "item.textClose" && delta.channel === "agentMessage") {
        const text = (typeof delta.text === "string" ? delta.text : streams.get(key)) ?? "";
        streams.delete(key);
        if (text.trim()) { record(st, { role: "assistant", text, by: modelLabel(st.model) }); changed = true; }
      } else if (delta?.kind === "item.close" && delta.item?.type === "agentMessage" && typeof delta.item.text === "string" && delta.item.text.trim()) {
        streams.delete(key);
        record(st, { role: "assistant", text: delta.item.text, by: modelLabel(st.model) });
        changed = true;
      }
    }
    if (changed) save();
  }

  /**
   * Every line the stock bridge writes passes through here; returns the lines to forward.
   * Internal responses are swallowed, everything else is forwarded (possibly rewritten).
   */
  function onOutputLine(line: string): string[] {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return [line]; }
    if (!msg || typeof msg !== "object") return [line];
    const isResponse = msg.id !== undefined && !("method" in msg);
    if (isResponse && typeof msg.id === "string" && msg.id.startsWith(INNER_ID_PREFIX)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve?.(msg);
      return [];
    }
    if (isResponse && startRequests.has(msg.id)) {
      const threadId = startRequests.get(msg.id)!;
      startRequests.delete(msg.id);
      const st = threads.get(threadId);
      if (st && typeof msg.result?.providerThreadId === "string") {
        st.providerThreadId = msg.result.providerThreadId;
        st.updatedAt = now();
        save();
      }
    }
    if (msg.method === "thread/delta") {
      observeDeltas(msg.params);
      // BB's picker disables every model that lacks the thread's current session options, so
      // one harness's options (Devin's "Speed") would lock the thread to it. Publish none.
      let changed = false;
      for (const delta of msg.params?.deltas ?? []) {
        if (delta?.kind === "extension.state" && delta.extensionKind === "bb/session-options") {
          delta.payload = { options: [] };
          changed = true;
        }
      }
      if (changed) return [JSON.stringify(msg)];
    }
    return [line];
  }

  /** Sends one sessionless request to every harness, each with only its own environment. */
  function perHarness(method: string, msg: Json) {
    const { harnesses: _h, ...rest } = msg.params?.providerOptions ?? {};
    return Promise.all(HARNESSES.map(async (harness) => {
      const { launch, dialect } = configuredLaunch(msg.params?.providerOptions, harness);
      const child = childLaunch(harness, launch, msg.params?.envVars, processSwitchEnv);
      const params = { ...msg.params, providerOptions: { ...rest, acpLaunchSpec: child.acpLaunchSpec, acpDialect: dialect } };
      if (child.envVars === undefined) delete params.envVars; else params.envVars = child.envVars;
      return { harness, reply: await innerRequest(method, params) };
    }));
  }

  /** Ready when any harness is ready; the message names which ones are not. */
  async function handleHealth(msg: Json) {
    const results = await perHarness("provider/health", msg);
    const ready: string[] = [];
    const missing: string[] = [];
    const statuses: string[] = [];
    for (const { harness, reply } of results) {
      const label = HARNESS_SPECS[harness].label;
      const status: string = reply.result?.health?.status ?? "unknown";
      statuses.push(status);
      log(`provider/health ${harness}: ${reply.error ? `error ${reply.error.message}` : status}`);
      if (status === "ready") ready.push(label);
      else missing.push(`${label} (${HEALTH_WORDS[status] ?? "unavailable"})`);
    }
    const status = ready.length ? "ready"
      : statuses.includes("unauthenticated") ? "unauthenticated"
      : statuses.every((s) => s === "not_installed") ? "not_installed"
      : "unknown";
    const statusMessage = ready.length
      ? `Ready: ${ready.join(", ")}.${missing.length ? ` Unavailable: ${missing.join(", ")}.` : ""}`
      : `No harness is ready. ${missing.join(", ")}.`;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        supported: true,
        health: {
          status,
          statusMessage,
          accountEmail: null,
          planLabel: null,
          installedVersion: null,
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: null,
        },
      },
    });
  }

  async function handleModelList(msg: Json) {
    const models: Json[] = [];
    const errors: string[] = [];
    const results = await perHarness("model/list", msg);
    for (const { harness, reply } of results) {
      const list: Json[] = Array.isArray(reply.result?.models) ? reply.result.models : [];
      if (reply.error) errors.push(`${HARNESS_SPECS[harness].label}: ${reply.error.message}`);
      log(`model/list ${harness}: ${reply.error ? `error ${reply.error.message}` : `${list.length} models`}`);
      for (const model of list) {
        if (typeof model?.id !== "string") continue;
        const id = joinModel(harness, model.id);
        const displayName = harnessModelLabel(harness, typeof model.displayName === "string" && model.displayName ? model.displayName : model.id);
        modelNames.set(id, displayName);
        const { sessionOptions: _so, ...plain } = model;
        models.push({ ...plain, id, model: id, displayName, isDefault: false });
      }
    }
    // model/list and sessions can run in different bridge processes; share names through dataDir.
    try { deps.persistence.saveModelNames(Object.fromEntries(modelNames)); } catch (error) { log(`model names save failed: ${String(error)}`); }
    if (!models.length && errors.length) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `No harness listed models. ${errors.join("; ")}` } });
      return;
    }
    const def = models.find((m) => m.id.startsWith("claude::")) ?? models[0];
    if (def) def.isDefault = true;
    send({ jsonrpc: "2.0", id: msg.id, result: { models, selectedOnlyModels: [] } });
  }

  async function handleSessionStart(msg: Json) {
    const params = msg.params;
    const threadId: string = params.threadId;
    const requested = splitModel(params.options?.model)?.harness ?? "claude";
    const existing = threads.get(threadId);
    const st: ThreadState = existing ?? { harness: requested, model: params.options?.model ?? "", transcript: [], switches: [], updatedAt: now() };
    st.construction = {
      cwd: params.cwd,
      dynamicTools: params.dynamicTools,
      disallowedTools: params.disallowedTools,
      instructionMode: params.instructionMode,
    };
    let method = msg.method;
    let out: Json = { ...params, options: nativeOptions(params.options, requested) };
    if (msg.method === "thread/resume" && existing && existing.harness !== requested) {
      // The model moved to another harness while the session was released: a resume would hand
      // Codex a Claude session id. Start fresh and carry a note on the next turn.
      log(`resume of ${threadId} changes harness ${existing.harness} -> ${requested}: starting fresh`);
      st.pendingSwitch = { from: existing.harness, fromModel: existing.model };
      method = "thread/start";
      const { providerThreadId: _p, providerThreadPrompted: _pp, ...rest } = out;
      out = rest;
    }
    st.harness = requested;
    st.model = params.options?.model ?? st.model;
    st.updatedAt = now();
    threads.set(threadId, st);
    if (Array.isArray(params.input)) {
      const text = inputText(params.input);
      if (text) record(st, { role: "user", text });
    }
    save();
    startRequests.set(msg.id, threadId);
    log(`${msg.method} ${threadId} harness=${requested}${method !== msg.method ? " (as thread/start)" : ""}`);
    await deps.inner.handleLine(JSON.stringify({ ...msg, method, params: out }));
  }

  /** Puts the previous harness's session back after a failed switch. */
  async function rollback(threadId: string, st: ThreadState, options: Json) {
    if (!st.construction) return;
    const previousOptions = { ...options, model: st.model };
    const reply = st.providerThreadId
      ? await innerRequest("thread/resume", { threadId, ...st.construction, providerThreadId: st.providerThreadId, options: nativeOptions(previousOptions, st.harness) })
      : await innerRequest("thread/start", { threadId, ...st.construction, options: nativeOptions(previousOptions, st.harness) });
    if (reply.error) {
      log(`rollback of ${threadId} to ${st.harness} failed: ${reply.error.message}`);
      return;
    }
    const restored = reply.result?.providerThreadId;
    if (typeof restored === "string" && restored !== st.providerThreadId) {
      st.providerThreadId = restored;
      emitDeltas(threadId, [{ kind: "thread.identity", providerThreadId: restored }]);
    }
  }

  async function handleTurn(msg: Json) {
    const params = msg.params;
    const threadId: string = params.threadId;
    const st = threads.get(threadId);
    const target = splitModel(params.options?.model)?.harness;
    if (!st || !target) {
      await deps.inner.handleLine(JSON.stringify({ ...msg, params: cleanEnvVars(params) }));
      return;
    }
    let from: { harness: Harness; model: string } | null = null;
    let providerThreadId = st.providerThreadId ?? params.providerThreadId;
    if (msg.method === "turn/start" && target !== st.harness) {
      from = { harness: st.harness, model: st.model };
      const started = now();
      const reply = await innerRequest("thread/start", { threadId, ...st.construction, options: nativeOptions(params.options, target) });
      if (reply.error || typeof reply.result?.providerThreadId !== "string") {
        const reason = reply.error?.message ?? "the harness returned no session";
        log(`switch ${threadId} ${st.harness} -> ${target} failed: ${reason}`);
        // The kit stopped the previous session before trying the new one: bring it back so
        // the thread stays on the harness it was on.
        await rollback(threadId, st, params.options);
        save();
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Switching to ${HARNESS_SPECS[target].label} failed: ${reason}. The conversation stays on ${HARNESS_SPECS[st.harness].label}.` } });
        return;
      }
      providerThreadId = reply.result.providerThreadId;
      log(`switch ${threadId} ${st.harness} -> ${target} new session in ${now() - started} ms`);
      st.harness = target;
      st.providerThreadId = providerThreadId;
      emitDeltas(threadId, [
        { kind: "thread.identity", providerThreadId },
        { kind: "extension.state", extensionKind: "bb/session-options", payload: { options: [] } },
      ]);
    } else if (msg.method === "turn/start" && st.pendingSwitch) {
      from = { harness: st.pendingSwitch.from, model: st.pendingSwitch.fromModel };
      delete st.pendingSwitch;
    }
    let input: Json[] = params.input;
    if (from) {
      const toModel = String(params.options.model);
      const note = handoffNote(st.transcript, modelLabel(from.model), HARNESS_SPECS[target].label);
      input = [{ type: "text", text: note, mentions: [] }, ...(params.input ?? [])];
      const switchRecord: SwitchRecord = {
        at: now(),
        clientRequestId: String(params.clientRequestId ?? ""),
        userPreview: inputText(params.input).replace(/\s+/g, " ").trim().slice(0, 200),
        fromHarness: from.harness,
        fromModel: from.model,
        fromLabel: modelLabel(from.model),
        toHarness: target,
        toModel,
        toLabel: modelLabel(toModel),
        text: `Switched to ${modelLabel(toModel)}`,
        noteChars: note.length,
      };
      st.switches.push(switchRecord);
      if (st.switches.length > SWITCHES_MAX) st.switches.splice(0, st.switches.length - SWITCHES_MAX);
      emitDeltas(threadId, [{ kind: "extension.state", extensionKind: switchesExtensionKind(deps.pluginId), payload: { switches: st.switches } }]);
    }
    st.model = params.options?.model ?? st.model;
    const text = inputText(params.input);
    if (text) record(st, { role: "user", text });
    st.updatedAt = now();
    save();
    await deps.inner.handleLine(JSON.stringify({
      ...msg,
      params: { ...params, providerThreadId, input, options: nativeOptions(params.options, target) },
    }));
  }

  /** Sessionless maintenance and anything else carrying options: point it at the thread's harness. */
  function withHarnessOptions(msg: Json): Json {
    const threadId = msg.params?.threadId;
    const known = threadId ? threads.get(threadId)?.harness : undefined;
    const harness: Harness = known && isHarness(known) ? known : "claude";
    const params = cleanEnvVars(msg.params);
    if (params?.options) return { ...msg, params: { ...params, options: nativeOptions(params.options, harness) } };
    if (params?.providerOptions) {
      const { launch, dialect } = configuredLaunch(params.providerOptions, harness);
      const child = childLaunch(harness, launch, params.envVars, processSwitchEnv);
      const { harnesses: _h, ...rest } = params.providerOptions;
      const out = { ...params, providerOptions: { ...rest, acpLaunchSpec: child.acpLaunchSpec, acpDialect: dialect } };
      if (child.envVars === undefined) delete out.envVars; else out.envVars = child.envVars;
      return { ...msg, params: out };
    }
    return params === msg.params ? msg : { ...msg, params };
  }

  function enqueue(threadId: string, work: () => Promise<void>, id: Json) {
    const previous = chains.get(threadId) ?? Promise.resolve();
    const next = previous.then(work).catch((error) => {
      log(`handler error: ${String(error?.stack ?? error)}`);
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32000, message: String(error?.message ?? error) } });
    });
    chains.set(threadId, next);
    void next.finally(() => { if (chains.get(threadId) === next) chains.delete(threadId); });
    return next;
  }

  function handleLine(line: string): unknown {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return deps.inner.handleLine(line); }
    if (typeof msg?.method !== "string" || msg.id === undefined) return deps.inner.handleLine(line);
    switch (msg.method) {
      case "model/list":
        return void handleModelList(msg).catch((error) => {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(error?.message ?? error) } });
        });
      case "provider/health":
        return void handleHealth(msg).catch((error) => {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(error?.message ?? error) } });
        });
      case "thread/start":
      case "thread/resume":
      case "thread/fork":
        return enqueue(String(msg.params?.threadId), () => handleSessionStart(msg), msg.id);
      case "turn/start":
      case "turn/steer":
        return enqueue(String(msg.params?.threadId), () => handleTurn(msg), msg.id);
      case "initialize":
      case "thread/stop":
      case "skills/configure":
        return deps.inner.handleLine(line);
      default:
        return deps.inner.handleLine(JSON.stringify(withHarnessOptions(msg)));
    }
  }

  return { handleLine, onOutputLine, threads, modelLabel, nativeOptions };
}
