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
import { createHash } from "node:crypto";
import { childLaunch, takeSwitchEnv } from "./env";
import { TURN_MAX_CHARS, handoffNote, pushTurn, type Turn } from "./handoff-note";
import { HARNESSES, HARNESS_SPECS, harnessModelLabel, joinModel, isHarness, splitModel, type AcpLaunch, type Harness } from "./harnesses";
import { SWITCHES_MAX, switchesExtensionKind, type SwitchRecord } from "./records";
import { outlinePreview } from "./divider";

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
  /** One thread's state, or null. Read fresh on every session and turn: another workspace's bridge may have written it. */
  loadThread(threadId: string): ThreadState | null;
  saveThread(threadId: string, state: ThreadState): void;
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
  /** Harness and pool routing the bridge process inherited; already removed from process.env. */
  processRoutingEnv?: Record<string, string>;
};

const INNER_ID_PREFIX = "bots-switch:";
/** Threads cached in memory; disk keeps its own bound (persistence.ts). */
export const MAX_THREADS = 500;
/** In-flight assistant text kept per stream, and streams kept at once, before the oldest goes. */
export const STREAM_MAX_CHARS = TURN_MAX_CHARS + 512;
export const MAX_STREAMS = 256;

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

/** The text the user can see in a turn's input: agent-only blocks (bot context, other plugins' notes) never cross vendors. */
export function visibleText(input: Json[] | undefined): string {
  return (input ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string" && block.visibility !== "agent-only")
    .map((block) => block.text)
    .join("\n");
}

/** The divider's key for a user message: a digest of BB's outline preview, never the text. */
export function messageKey(text: string): string {
  return createHash("sha256").update(outlinePreview(text)).digest("hex").slice(0, 16);
}

export function createSwitchableBridge(deps: SwitchableBridgeDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const processSwitchEnv = deps.processSwitchEnv ?? {};
  const processRoutingEnv = deps.processRoutingEnv ?? {};
  const threads = new Map<string, ThreadState>();
  const modelNames = new Map<string, string>(Object.entries(safe(() => deps.persistence.loadModelNames(), {})));
  const pending = new Map<string, (msg: Json) => void>();
  /** BB turn/start ids whose switch record waits for the target to accept the turn. */
  const pendingRecords = new Map<string, { threadId: string; record: SwitchRecord; from: { harness: Harness; model: string } }>();
  /** BB turn/start ids, so a refused turn's half-streamed text is dropped. */
  const turnRequests = new Map<string, string>();
  const streams = new Map<string, { threadId: string; text: string }>();
  const chains = new Map<string, Promise<void>>();
  let nextId = 1;

  function safe<T>(read: () => T, fallback: T): T {
    try { return read() ?? fallback; } catch (error) { log(`state read failed: ${String(error)}`); return fallback; }
  }

  /** The thread's state from disk (fresh), else this process's copy. */
  function loadThread(threadId: string): ThreadState | undefined {
    const stored = safe<ThreadState | null>(() => deps.persistence.loadThread(threadId), null);
    if (stored && typeof stored === "object" && isHarness(stored.harness)) {
      stored.transcript = Array.isArray(stored.transcript) ? stored.transcript : [];
      stored.switches = Array.isArray(stored.switches) ? stored.switches : [];
      threads.set(threadId, stored);
    }
    return threads.get(threadId);
  }

  function save(threadId: string) {
    const st = threads.get(threadId);
    if (!st) return;
    // Refresh recency, then drop the least recently used from memory only.
    threads.delete(threadId);
    threads.set(threadId, st);
    while (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value!);
    try { deps.persistence.saveThread(threadId, st); } catch (error) { log(`state save failed: ${String(error)}`); }
  }

  function clearStreams(threadId: string) {
    for (const [key, stream] of streams) if (stream.threadId === threadId) streams.delete(key);
  }

  /** What the thread runs now, plus its switches, for the divider and the Info tab's harness row. */
  function publish(threadId: string, st: ThreadState) {
    emitDeltas(threadId, [{
      kind: "extension.state", extensionKind: switchesExtensionKind(deps.pluginId),
      payload: { switches: st.switches, active: { harness: st.harness, model: st.model, label: modelLabel(st.model) } },
    }]);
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
    const child = childLaunch(harness, launch, options?.envVars, processSwitchEnv, processRoutingEnv);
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
        // Only the start of a long answer reaches the note, so keep only that much.
        const stream = streams.get(key) ?? { threadId, text: "" };
        if (stream.text.length < STREAM_MAX_CHARS) stream.text = (stream.text + String(delta.text ?? "")).slice(0, STREAM_MAX_CHARS);
        streams.set(key, stream);
        while (streams.size > MAX_STREAMS) streams.delete(streams.keys().next().value!);
      } else if (delta?.kind === "item.textClose" && delta.channel === "agentMessage") {
        const text = (typeof delta.text === "string" ? delta.text : streams.get(key)?.text) ?? "";
        streams.delete(key);
        if (text.trim()) { record(st, { role: "assistant", text, by: modelLabel(st.model) }); changed = true; }
      } else if (delta?.kind === "item.close" && delta.item?.type === "agentMessage" && typeof delta.item.text === "string" && delta.item.text.trim()) {
        streams.delete(key);
        record(st, { role: "assistant", text: delta.item.text, by: modelLabel(st.model) });
        changed = true;
      } else if (delta?.kind === "turn.boundary") {
        // The turn ended (completed, failed or interrupted): nothing still streaming will close.
        clearStreams(threadId);
      }
    }
    if (changed) save(threadId);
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
    if (isResponse && turnRequests.has(String(msg.id))) {
      const threadId = turnRequests.get(String(msg.id))!;
      turnRequests.delete(String(msg.id));
      if (msg.error) clearStreams(threadId);
    }
    if (isResponse && pendingRecords.has(String(msg.id))) settleSwitch(String(msg.id), !msg.error);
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
      const child = childLaunch(harness, launch, msg.params?.envVars, processSwitchEnv, processRoutingEnv);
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

  /**
   * Starts or resumes the thread's session. Nothing is committed until the kit answers: a target
   * that fails to start leaves the thread's (harness, session) pair exactly as it was, and the
   * per-thread queue holds every later request until then.
   */
  async function handleSessionStart(msg: Json) {
    const params = msg.params;
    const threadId: string = params.threadId;
    const requested = splitModel(params.options?.model)?.harness ?? "claude";
    const existing = loadThread(threadId);
    const construction = {
      cwd: params.cwd,
      dynamicTools: params.dynamicTools,
      disallowedTools: params.disallowedTools,
      instructionMode: params.instructionMode,
    };
    let method = msg.method;
    let out: Json = { ...params, options: nativeOptions(params.options, requested) };
    const crossing = msg.method === "thread/resume" && existing !== undefined && existing.harness !== requested;
    if (crossing) {
      // The model moved to another harness while the session was released: a resume would hand
      // Codex a Claude session id. Start fresh and carry a note on the next turn.
      method = "thread/start";
      const { providerThreadId: _p, providerThreadPrompted: _pp, ...rest } = out;
      out = rest;
    }
    log(`${msg.method} ${threadId} harness=${requested}${crossing ? " (as thread/start)" : ""}`);
    const reply = await innerRequest(method, out);
    const session = reply.result?.providerThreadId;
    if (reply.error || (method !== "thread/fork" && typeof session !== "string")) {
      const reason = reply.error?.message ?? "the harness returned no session";
      if (crossing) {
        log(`switch ${threadId} ${existing.harness} -> ${requested} failed: ${reason}`);
        // The kit stops whatever session the thread had before starting another: put it back.
        await rollback(threadId, existing, params.options);
        save(threadId);
        publish(threadId, existing);
        send({ jsonrpc: "2.0", id: msg.id, error: { ...(reply.error ?? { code: -32000 }), message: `Switching to ${HARNESS_SPECS[requested].label} failed: ${reason}. The conversation stays on ${HARNESS_SPECS[existing.harness].label}.` } });
      } else send({ jsonrpc: "2.0", id: msg.id, error: reply.error ?? { code: -32000, message: reason } });
      return;
    }
    const st: ThreadState = existing ?? { harness: requested, model: "", transcript: [], switches: [], updatedAt: now() };
    if (crossing && !st.pendingSwitch) st.pendingSwitch = { from: existing.harness, fromModel: existing.model };
    st.construction = construction;
    st.harness = requested;
    st.model = params.options?.model ?? st.model;
    if (typeof session === "string") st.providerThreadId = session;
    st.updatedAt = now();
    threads.set(threadId, st);
    const text = Array.isArray(params.input) ? visibleText(params.input) : "";
    if (text) record(st, { role: "user", text });
    save(threadId);
    send({ jsonrpc: "2.0", id: msg.id, result: reply.result });
    publish(threadId, st);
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

  /** The target accepted the turn (or refused it): only then does the switch count. */
  function settleSwitch(requestId: string, accepted: boolean) {
    const entry = pendingRecords.get(requestId);
    pendingRecords.delete(requestId);
    const st = entry && threads.get(entry.threadId);
    if (!entry || !st) return;
    if (accepted) {
      st.switches.push(entry.record);
      if (st.switches.length > SWITCHES_MAX) st.switches.splice(0, st.switches.length - SWITCHES_MAX);
    } else if (!st.pendingSwitch) {
      // The new session never took a turn, so it never read the note: carry it on the next one.
      st.pendingSwitch = { from: entry.from.harness, fromModel: entry.from.model };
    }
    st.updatedAt = now();
    save(entry.threadId);
    publish(entry.threadId, st);
  }

  async function handleTurn(msg: Json) {
    const params = msg.params;
    const threadId: string = params.threadId;
    const st = loadThread(threadId);
    const target = splitModel(params.options?.model)?.harness;
    if (!st || !target) {
      await deps.inner.handleLine(JSON.stringify({ ...msg, params: cleanEnvVars(params) }));
      return;
    }
    let from: { harness: Harness; model: string } | null = null;
    let providerThreadId = st.providerThreadId ?? params.providerThreadId;
    if (msg.method === "turn/start" && target !== st.harness) {
      const started = now();
      const reply = await innerRequest("thread/start", { threadId, ...st.construction, options: nativeOptions(params.options, target) });
      if (reply.error || typeof reply.result?.providerThreadId !== "string") {
        const reason = reply.error?.message ?? "the harness returned no session";
        log(`switch ${threadId} ${st.harness} -> ${target} failed: ${reason}`);
        // The kit stopped the previous session before trying the new one: bring it back so
        // the thread stays on the harness it was on. Nothing about the thread changed.
        await rollback(threadId, st, params.options);
        save(threadId);
        publish(threadId, st);
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Switching to ${HARNESS_SPECS[target].label} failed: ${reason}. The conversation stays on ${HARNESS_SPECS[st.harness].label}.` } });
        return;
      }
      providerThreadId = reply.result.providerThreadId;
      log(`switch ${threadId} ${st.harness} -> ${target} new session in ${now() - started} ms`);
      from = { harness: st.harness, model: st.model };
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
    const text = visibleText(params.input);
    let input: Json[] = params.input;
    if (from) {
      const toModel = String(params.options.model);
      const note = handoffNote(st.transcript, modelLabel(from.model), HARNESS_SPECS[target].label);
      input = [{ type: "text", text: note, mentions: [] }, ...(params.input ?? [])];
      pendingRecords.set(String(msg.id), {
        threadId, from,
        record: {
          at: now(),
          clientRequestId: String(params.clientRequestId ?? ""),
          ...(text ? { messageKey: messageKey(text) } : {}),
          fromHarness: from.harness,
          fromModel: from.model,
          fromLabel: modelLabel(from.model),
          toHarness: target,
          toModel,
          toLabel: modelLabel(toModel),
          text: `Switched to ${modelLabel(toModel)}`,
          noteChars: note.length,
        },
      });
    }
    st.model = params.options?.model ?? st.model;
    if (text) record(st, { role: "user", text });
    st.updatedAt = now();
    save(threadId);
    if (msg.method === "turn/start") turnRequests.set(String(msg.id), threadId);
    publish(threadId, st);
    await deps.inner.handleLine(JSON.stringify({
      ...msg,
      params: { ...params, providerThreadId, input, options: nativeOptions(params.options, target) },
    }));
  }

  /** Sessionless maintenance and anything else carrying options: point it at the thread's harness. */
  function withHarnessOptions(msg: Json): Json {
    const threadId = msg.params?.threadId;
    const known = threadId ? (threads.get(threadId) ?? loadThread(threadId))?.harness : undefined;
    const harness: Harness = known && isHarness(known) ? known : "claude";
    const params = cleanEnvVars(msg.params);
    if (params?.options) return { ...msg, params: { ...params, options: nativeOptions(params.options, harness) } };
    if (params?.providerOptions) {
      const { launch, dialect } = configuredLaunch(params.providerOptions, harness);
      const child = childLaunch(harness, launch, params.envVars, processSwitchEnv, processRoutingEnv);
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
      case "thread/stop":
        clearStreams(String(msg.params?.threadId));
        return deps.inner.handleLine(line);
      case "initialize":
      case "skills/configure":
        return deps.inner.handleLine(line);
      default:
        if (/interrupt|cancel/.test(msg.method) && typeof msg.params?.threadId === "string") clearStreams(msg.params.threadId);
        return deps.inner.handleLine(JSON.stringify(withHarnessOptions(msg)));
    }
  }

  return { handleLine, onOutputLine, threads, modelLabel, nativeOptions, streams };
}
