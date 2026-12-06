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
import { z } from "zod";
import { errorText, keyedSerial, safeJson, sha256 } from "../kernel";
import { childLaunch, isSwitchEnvName } from "./env";
import { TURN_MAX_CHARS, handoffNote, pushTurn, turnSchema, type Turn } from "./handoff-note";
import { HARNESSES, HARNESS_SPECS, harnessModelLabel, harnessSchema, joinModel, splitModel, type AcpLaunch, type Harness } from "./harnesses";
import { SWITCHES_MAX, outlinePreview, switchRecordSchema, switchesExtensionKind, type SwitchRecord } from "./records";

type Obj = Record<string, unknown>;
const objSchema = z.record(z.string(), z.unknown());
/** A JSON object, or null for anything else. Every JSON-RPC message is read through this. */
const obj = (value: unknown): Obj | null => objSchema.safeParse(value).data ?? null;
const listSchema = z.array(z.unknown()).catch([]);
const list = (value: unknown): unknown[] => listSchema.parse(value);
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const without = (value: Obj, ...keys: string[]): Obj => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/** One thread's bridge state, as stored in switchable/threads/<thread>.json. */
const threadStateSchema = z.looseObject({
  harness: harnessSchema,
  model: z.string().catch(""),
  providerThreadId: z.string().optional().catch(undefined),
  construction: objSchema.optional().catch(undefined),
  transcript: z.array(turnSchema).catch([]),
  switches: z.array(switchRecordSchema).catch([]),
  /** A harness change that happened while the session was released (resume path). */
  pendingSwitch: z.object({ from: harnessSchema, fromModel: z.string() }).optional().catch(undefined),
  updatedAt: z.number().catch(0),
});
export type ThreadState = z.infer<typeof threadStateSchema>;
const modelNamesSchema = z.record(z.string(), z.string()).catch({});
const envVarsSchema = z.record(z.string(), z.string()).optional().catch(undefined);
const launchOverrideSchema = z.looseObject({ command: z.string().refine((command) => command.trim() !== ""), args: z.array(z.string()), env: z.record(z.string(), z.string()).optional() });
const healthSchema = z.object({ health: z.object({ status: z.string() }) });

export type BridgePersistence = {
  /** One thread's state, or null. Read fresh on every session and turn: another workspace's bridge may have written it. */
  loadThread(threadId: string): unknown;
  saveThread(threadId: string, state: ThreadState): void;
  loadModelNames(): unknown;
  saveModelNames(names: Record<string, string>): void;
};

export type SwitchableBridgeDeps = {
  inner: { handleLine(line: string): unknown };
  emit(line: string): void;
  persistence: BridgePersistence;
  log?: (message: string) => void;
  now?: () => number;
  /** The plugin id BB started the bridge for; extension kinds are namespaced by it. */
  pluginId: string;
  /** BB_SWITCH_* the bridge process inherited; already removed from process.env. */
  processSwitchEnv?: Record<string, string>;
  /** Harness and pool routing the bridge process inherited; already removed from process.env. */
  processRoutingEnv?: Record<string, string>;
};

/** A request from BB, read once: `params` is `{}` when the message carries none. */
type Request = { id: unknown; method: string; params: Obj; message: Obj };
/** The stock bridge's answer to one of this bridge's own requests. */
type Reply = { error: Obj | null; result: unknown; data: Obj };
const toReply = (message: Obj): Reply => ({ error: obj(message.error), result: message.result, data: obj(message.result) ?? {} });

const INNER_ID_PREFIX = "bots-switch:";
/** Threads cached in memory; disk keeps its own bound (persistence.ts). */
const MAX_THREADS = 500;
/** In-flight assistant text kept per stream, and streams kept at once, before the oldest goes. */
export const STREAM_MAX_CHARS = TURN_MAX_CHARS + 512;
export const MAX_STREAMS = 256;
const NO_SESSION = "the harness returned no session";

const HEALTH_WORDS: Record<string, string> = {
  not_installed: "not installed",
  unauthenticated: "not signed in",
  expired: "sign-in expired",
  unsupported_version: "needs an update",
  unknown: "status unknown",
};

/** The harness launch the request names, falling back to the built-in spec. */
function configuredLaunch(harnesses: unknown, harness: Harness): { launch: AcpLaunch; dialect: string } {
  const override = obj(obj(harnesses)?.[harness]);
  const spec = HARNESS_SPECS[harness];
  const launch = launchOverrideSchema.safeParse(override?.acpLaunchSpec).data;
  const dialect = str(override?.acpDialect) ?? "";
  return {
    launch: launch ? { ...spec.acpLaunchSpec, ...launch, env: { ...launch.env } } : spec.acpLaunchSpec,
    dialect: dialect === "" ? spec.acpDialect : dialect,
  };
}

/** The text the user can see in a turn's input: agent-only blocks (bot context, other plugins' notes) never cross vendors. */
function visibleText(input: readonly unknown[]): string {
  return input.flatMap((raw) => {
    const block = obj(raw);
    const text = str(block?.text);
    return block?.type === "text" && text !== undefined && block.visibility !== "agent-only" ? [text] : [];
  }).join("\n");
}

/** The divider's key for a user message: a digest of BB's outline preview, never the text. */
export const messageKey = (text: string) => sha256(outlinePreview(text)).slice(0, 16);

/** Drops the oldest entries (insertion order) until `map` holds at most `max`. */
function evict<V>(map: Map<string, V>, max: number) {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}

export function createSwitchableBridge(deps: SwitchableBridgeDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const processSwitchEnv = deps.processSwitchEnv ?? {};
  const processRoutingEnv = deps.processRoutingEnv ?? {};
  const threads = new Map<string, ThreadState>();
  const modelNames = new Map(Object.entries(modelNamesSchema.parse(safeRead(() => deps.persistence.loadModelNames()))));
  const pending = new Map<string, (reply: Reply) => void>();
  /** BB turn/start ids whose switch record waits for the target to accept the turn. */
  const pendingRecords = new Map<string, { threadId: string; record: SwitchRecord; from: { harness: Harness; model: string } }>();
  /** BB turn/start ids, so a refused turn's half-streamed text is dropped. */
  const turnRequests = new Map<string, string>();
  const streams = new Map<string, { threadId: string; text: string }>();
  const serial = keyedSerial();
  let nextId = 1;

  function safeRead(read: () => unknown): unknown {
    try { return read(); } catch (error) { log(`state read failed: ${String(error)}`); return null; }
  }

  /** The thread's state from disk (fresh), else this process's copy. */
  function loadThread(threadId: string): ThreadState | undefined {
    const stored = threadStateSchema.safeParse(safeRead(() => deps.persistence.loadThread(threadId)));
    if (stored.success) threads.set(threadId, stored.data);
    return threads.get(threadId);
  }

  function save(threadId: string) {
    const st = threads.get(threadId);
    if (!st) return;
    // Refresh recency, then drop the least recently used from memory only.
    threads.delete(threadId);
    threads.set(threadId, st);
    evict(threads, MAX_THREADS);
    try { deps.persistence.saveThread(threadId, st); } catch (error) { log(`state save failed: ${String(error)}`); }
  }

  function clearStreams(threadId: string) {
    for (const [key, stream] of streams) if (stream.threadId === threadId) streams.delete(key);
  }

  const send = (message: Obj) => { deps.emit(JSON.stringify(message)); };
  const emitDeltas = (threadId: string, deltas: Obj[]) => { send({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } }); };
  const fail = (id: unknown) => (error: unknown) => { send({ jsonrpc: "2.0", id, error: { code: -32000, message: errorText(error) } }); };

  /** What the thread runs now, plus its switches, for the divider and the header pill. */
  function publish(threadId: string, st: ThreadState) {
    emitDeltas(threadId, [{
      kind: "extension.state", extensionKind: switchesExtensionKind(deps.pluginId),
      payload: { switches: st.switches, active: { harness: st.harness, model: st.model, label: modelLabel(st.model) } },
    }]);
  }

  function modelLabel(model: string): string {
    const name = modelNames.get(model);
    if (name !== undefined && name !== "") return name;
    const split = splitModel(model);
    return split ? harnessModelLabel(split.harness, split.native) : model;
  }

  /**
   * `carrier` (a request's params or execution options) pointed at one harness: its launch from
   * providerOptions.harnesses, and its envVars fenced to that harness. The stock bridge never
   * sees the other harnesses' launches or env.
   */
  function forHarness(carrier: Obj, harness: Harness): Obj {
    const providerOptions = obj(carrier.providerOptions) ?? {};
    const { launch, dialect } = configuredLaunch(providerOptions.harnesses, harness);
    const child = childLaunch(harness, launch, envVarsSchema.parse(carrier.envVars), processSwitchEnv, processRoutingEnv);
    return {
      ...without(carrier, "envVars"),
      providerOptions: { ...without(providerOptions, "harnesses"), acpLaunchSpec: child.acpLaunchSpec, acpDialect: dialect },
      ...(child.envVars === undefined ? {} : { envVars: child.envVars }),
    };
  }

  /** The execution options the stock bridge sees: the native model id plus that harness's isolated launch. */
  function nativeOptions(options: Obj, harness: Harness): Obj {
    const split = splitModel(options.model);
    return { ...forHarness(options, harness), model: split?.harness === harness ? split.native : "default" };
  }

  /** Strips every BB_SWITCH_* var from a forwarded message's top-level envVars. */
  function withoutSwitchEnv(message: Obj): Obj {
    const params = obj(message.params);
    const envVars = obj(params?.envVars);
    if (!params || !envVars) return message;
    return { ...message, params: { ...params, envVars: without(envVars, ...Object.keys(envVars).filter(isSwitchEnvName)) } };
  }

  function innerRequest(method: string, params: Obj): Promise<Reply> {
    const id = `${INNER_ID_PREFIX}${nextId++}`;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      Promise.resolve(deps.inner.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }))).catch((error: unknown) => {
        pending.delete(id);
        resolve({ error: { code: -32000, message: errorText(error) }, result: undefined, data: {} });
      });
    });
  }

  function record(st: ThreadState, turn: Turn) {
    pushTurn(st.transcript, turn);
    st.updatedAt = now();
  }

  function observeDeltas(params: Obj) {
    const threadId = str(params.threadId) ?? "";
    const st = threads.get(threadId);
    if (!st || !Array.isArray(params.deltas)) return;
    let changed = false;
    for (const raw of list(params.deltas)) {
      const delta = obj(raw) ?? {};
      const key = `${threadId}\u0000${JSON.stringify(delta.key)}`;
      const item = obj(delta.item);
      const itemText = str(item?.text) ?? "";
      const agentMessage = delta.channel === "agentMessage";
      if (delta.kind === "item.textDelta" && agentMessage) {
        // Only the start of a long answer reaches the note, so keep only that much.
        const stream = streams.get(key) ?? { threadId, text: "" };
        if (stream.text.length < STREAM_MAX_CHARS) stream.text = (stream.text + (str(delta.text) ?? "")).slice(0, STREAM_MAX_CHARS);
        streams.set(key, stream);
        evict(streams, MAX_STREAMS);
      } else if (delta.kind === "item.textClose" && agentMessage) {
        const text = str(delta.text) ?? streams.get(key)?.text ?? "";
        streams.delete(key);
        if (text.trim() !== "") { record(st, { role: "assistant", text, by: modelLabel(st.model) }); changed = true; }
      } else if (delta.kind === "item.close" && item?.type === "agentMessage" && itemText.trim() !== "") {
        streams.delete(key);
        record(st, { role: "assistant", text: itemText, by: modelLabel(st.model) });
        changed = true;
      } else if (delta.kind === "turn.boundary") {
        // The turn ended (completed, failed or interrupted): nothing still streaming will close.
        clearStreams(threadId);
      }
    }
    if (changed) save(threadId);
  }

  const sessionOptions = (delta: unknown) => {
    const value = obj(delta);
    return value?.kind === "extension.state" && value.extensionKind === "bb/session-options";
  };

  /**
   * Every line the stock bridge writes passes through here; returns the lines to forward.
   * Internal responses are swallowed, everything else is forwarded (possibly rewritten).
   */
  function onOutputLine(line: string): string[] {
    const message = obj(safeJson(line));
    if (!message) return [line];
    const id = message.id;
    if (id !== undefined && !("method" in message)) {
      if (typeof id === "string" && id.startsWith(INNER_ID_PREFIX)) {
        pending.get(id)?.(toReply(message));
        pending.delete(id);
        return [];
      }
      const key = String(message.id);
      const failed = Boolean(message.error);
      const turnThread = turnRequests.get(key);
      turnRequests.delete(key);
      if (turnThread !== undefined && failed) clearStreams(turnThread);
      settleSwitch(key, !failed);
    }
    if (message.method !== "thread/delta") return [line];
    const params = obj(message.params) ?? {};
    observeDeltas(params);
    // BB's picker disables every model that lacks the thread's current session options, so
    // one harness's options (Devin's "Speed") would lock the thread to it. Publish none.
    const deltas = list(params.deltas);
    if (!deltas.some(sessionOptions)) return [line];
    const rewritten = deltas.map((delta) => sessionOptions(delta) ? { ...obj(delta), payload: { options: [] } } : delta);
    return [JSON.stringify({ ...message, params: { ...params, deltas: rewritten } })];
  }

  /** Sends one sessionless request to every harness, each with only its own environment. */
  function perHarness(method: string, params: Obj) {
    return Promise.all(HARNESSES.map(async (harness) => ({ harness, reply: await innerRequest(method, forHarness(params, harness)) })));
  }

  /** Ready when any harness is ready; the message names which ones are not. */
  async function handleHealth({ id, params }: Request) {
    const ready: string[] = [];
    const missing: string[] = [];
    const statuses: string[] = [];
    for (const { harness, reply } of await perHarness("provider/health", params)) {
      const label = HARNESS_SPECS[harness].label;
      const status = healthSchema.safeParse(reply.result).data?.health.status ?? "unknown";
      statuses.push(status);
      log(`provider/health ${harness}: ${reply.error ? `error ${String(reply.error.message)}` : status}`);
      if (status === "ready") ready.push(label);
      else missing.push(`${label} (${HEALTH_WORDS[status] ?? "unavailable"})`);
    }
    const status = ready.length > 0 ? "ready"
      : statuses.includes("unauthenticated") ? "unauthenticated"
      : statuses.every((value) => value === "not_installed") ? "not_installed"
      : "unknown";
    const statusMessage = ready.length > 0
      ? `Ready: ${ready.join(", ")}.${missing.length > 0 ? ` Unavailable: ${missing.join(", ")}.` : ""}`
      : `No harness is ready. ${missing.join(", ")}.`;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        supported: true,
        health: {
          status, statusMessage, accountEmail: null, planLabel: null, installedVersion: null,
          minimumSupportedVersion: null, canInstall: false, canUpdate: false, loginCommand: null,
        },
      },
    });
  }

  async function handleModelList({ id, params }: Request) {
    const models: (Obj & { id: string; isDefault: boolean })[] = [];
    const errors: string[] = [];
    for (const { harness, reply } of await perHarness("model/list", params)) {
      const listed = list(reply.data.models);
      if (reply.error) errors.push(`${HARNESS_SPECS[harness].label}: ${String(reply.error.message)}`);
      log(`model/list ${harness}: ${reply.error ? `error ${String(reply.error.message)}` : `${listed.length} models`}`);
      for (const raw of listed) {
        const model = obj(raw);
        const nativeId = str(model?.id);
        if (!model || nativeId === undefined) continue;
        const modelId = joinModel(harness, nativeId);
        const name = str(model.displayName) ?? "";
        const displayName = harnessModelLabel(harness, name === "" ? nativeId : name);
        modelNames.set(modelId, displayName);
        models.push({ ...without(model, "sessionOptions"), id: modelId, model: modelId, displayName, isDefault: false });
      }
    }
    // model/list and sessions can run in different bridge processes; share names through dataDir.
    try { deps.persistence.saveModelNames(Object.fromEntries(modelNames)); } catch (error) { log(`model names save failed: ${String(error)}`); }
    if (models.length === 0 && errors.length > 0) {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: `No harness listed models. ${errors.join("; ")}` } });
      return;
    }
    const preferred = models.find((model) => model.id.startsWith("claude::")) ?? models.at(0);
    if (preferred) preferred.isDefault = true;
    send({ jsonrpc: "2.0", id, result: { models, selectedOnlyModels: [] } });
  }

  /**
   * A switch whose target failed to start. The kit stops whatever session the thread had before
   * starting another, so put it back: the thread stays on the harness it was on, and nothing
   * about the thread changed.
   */
  async function failSwitch(id: unknown, threadId: string, st: ThreadState, target: Harness, reason: string, options: Obj, error: Obj) {
    log(`switch ${threadId} ${st.harness} -> ${target} failed: ${reason}`);
    await rollback(threadId, st, options);
    save(threadId);
    publish(threadId, st);
    send({ jsonrpc: "2.0", id, error: { ...error, message: `Switching to ${HARNESS_SPECS[target].label} failed: ${reason}. The conversation stays on ${HARNESS_SPECS[st.harness].label}.` } });
  }

  /**
   * Starts or resumes the thread's session. Nothing is committed until the kit answers: a target
   * that fails to start leaves the thread's (harness, session) pair exactly as it was, and the
   * per-thread queue holds every later request until then.
   */
  async function handleSessionStart({ id, method, params }: Request) {
    const threadId = str(params.threadId) ?? "";
    const options = obj(params.options) ?? {};
    const requested = splitModel(options.model)?.harness ?? "claude";
    const existing = loadThread(threadId);
    // The model moved to another harness while the session was released: a resume would hand
    // Codex a Claude session id. Start fresh and carry a note on the next turn.
    const crossed = method === "thread/resume" && existing !== undefined && existing.harness !== requested ? existing : null;
    const out = { ...params, options: nativeOptions(options, requested) };
    log(`${method} ${threadId} harness=${requested}${crossed ? " (as thread/start)" : ""}`);
    const reply = crossed
      ? await innerRequest("thread/start", without(out, "providerThreadId", "providerThreadPrompted"))
      : await innerRequest(method, out);
    const session = str(reply.data.providerThreadId);
    if (reply.error || (method !== "thread/fork" && session === undefined)) {
      const reason = str(reply.error?.message) ?? NO_SESSION;
      if (crossed) await failSwitch(id, threadId, crossed, requested, reason, options, reply.error ?? { code: -32000 });
      else send({ jsonrpc: "2.0", id, error: reply.error ?? { code: -32000, message: reason } });
      return;
    }
    const st: ThreadState = existing ?? { harness: requested, model: "", transcript: [], switches: [], updatedAt: now() };
    if (crossed && !st.pendingSwitch) st.pendingSwitch = { from: crossed.harness, fromModel: crossed.model };
    st.construction = { cwd: params.cwd, dynamicTools: params.dynamicTools, disallowedTools: params.disallowedTools, instructionMode: params.instructionMode };
    st.harness = requested;
    st.model = str(options.model) ?? st.model;
    if (session !== undefined) st.providerThreadId = session;
    st.updatedAt = now();
    threads.set(threadId, st);
    const text = visibleText(list(params.input));
    if (text !== "") record(st, { role: "user", text });
    save(threadId);
    send({ jsonrpc: "2.0", id, result: reply.result });
    publish(threadId, st);
  }

  /** Puts the previous harness's session back after a failed switch. */
  async function rollback(threadId: string, st: ThreadState, options: Obj) {
    if (!st.construction) return;
    const restore = { threadId, ...st.construction, options: nativeOptions({ ...options, model: st.model }, st.harness) };
    const session = st.providerThreadId ?? "";
    const reply = session === ""
      ? await innerRequest("thread/start", restore)
      : await innerRequest("thread/resume", { ...restore, providerThreadId: session });
    if (reply.error) {
      log(`rollback of ${threadId} to ${st.harness} failed: ${String(reply.error.message)}`);
      return;
    }
    const restored = str(reply.data.providerThreadId);
    if (restored !== undefined && restored !== st.providerThreadId) {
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
    } else {
      // The new session never took a turn, so it never read the note: carry it on the next one.
      st.pendingSwitch ??= { from: entry.from.harness, fromModel: entry.from.model };
    }
    st.updatedAt = now();
    save(entry.threadId);
    publish(entry.threadId, st);
  }

  async function handleTurn({ id, method, params, message }: Request) {
    const threadId = str(params.threadId) ?? "";
    const options = obj(params.options) ?? {};
    const st = loadThread(threadId);
    const target = splitModel(options.model)?.harness;
    if (!st || target === undefined) {
      await deps.inner.handleLine(JSON.stringify(withoutSwitchEnv(message)));
      return;
    }
    let from: { harness: Harness; model: string } | null = null;
    let providerThreadId = st.providerThreadId ?? params.providerThreadId;
    if (method === "turn/start" && target !== st.harness) {
      const started = now();
      const reply = await innerRequest("thread/start", { threadId, ...st.construction, options: nativeOptions(options, target) });
      const session = str(reply.data.providerThreadId);
      if (reply.error || session === undefined) {
        await failSwitch(id, threadId, st, target, str(reply.error?.message) ?? NO_SESSION, options, { code: -32000 });
        return;
      }
      providerThreadId = session;
      log(`switch ${threadId} ${st.harness} -> ${target} new session in ${now() - started} ms`);
      from = { harness: st.harness, model: st.model };
      st.harness = target;
      st.providerThreadId = session;
      emitDeltas(threadId, [
        { kind: "thread.identity", providerThreadId: session },
        { kind: "extension.state", extensionKind: "bb/session-options", payload: { options: [] } },
      ]);
    } else if (method === "turn/start" && st.pendingSwitch) {
      from = { harness: st.pendingSwitch.from, model: st.pendingSwitch.fromModel };
      delete st.pendingSwitch;
    }
    const text = visibleText(list(params.input));
    let input = params.input;
    if (from) {
      const toModel = String(options.model);
      const note = handoffNote(st.transcript, modelLabel(from.model), HARNESS_SPECS[target].label);
      input = [{ type: "text", text: note, mentions: [] }, ...list(params.input)];
      pendingRecords.set(String(id), {
        threadId, from,
        record: {
          at: now(),
          clientRequestId: str(params.clientRequestId) ?? "",
          ...(text === "" ? {} : { messageKey: messageKey(text) }),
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
    st.model = str(options.model) ?? st.model;
    if (text !== "") record(st, { role: "user", text });
    st.updatedAt = now();
    save(threadId);
    if (method === "turn/start") turnRequests.set(String(id), threadId);
    publish(threadId, st);
    await deps.inner.handleLine(JSON.stringify({
      ...message,
      params: { ...params, providerThreadId, input, options: nativeOptions(options, target) },
    }));
  }

  /** Sessionless maintenance and anything else carrying options: point it at the thread's harness. */
  function withHarnessOptions(message: Obj): Obj {
    const clean = withoutSwitchEnv(message);
    const params = obj(clean.params);
    if (!params) return clean;
    const threadId = str(params.threadId) ?? "";
    const harness = (threadId === "" ? undefined : threads.get(threadId) ?? loadThread(threadId))?.harness ?? "claude";
    const options = obj(params.options);
    if (options) return { ...clean, params: { ...params, options: nativeOptions(options, harness) } };
    return obj(params.providerOptions) ? { ...clean, params: forHarness(params, harness) } : clean;
  }

  function enqueue(request: Request, handle: (request: Request) => Promise<void>) {
    return serial(String(request.params.threadId), () => handle(request)).catch((error: unknown) => {
      log(`handler error: ${error instanceof Error ? error.stack ?? String(error) : String(error)}`);
      fail(request.id)(error);
    });
  }

  function handleLine(line: string): unknown {
    const message = obj(safeJson(line));
    const method = message?.method;
    if (!message || typeof method !== "string" || message.id === undefined) return deps.inner.handleLine(line);
    const request: Request = { id: message.id, method, params: obj(message.params) ?? {}, message };
    const threadId = request.params.threadId;
    switch (method) {
      case "model/list":
        void handleModelList(request).catch(fail(request.id));
        return undefined;
      case "provider/health":
        void handleHealth(request).catch(fail(request.id));
        return undefined;
      case "thread/start":
      case "thread/resume":
      case "thread/fork":
        return enqueue(request, handleSessionStart);
      case "turn/start":
      case "turn/steer":
        return enqueue(request, handleTurn);
      case "thread/stop":
        clearStreams(String(threadId));
        return deps.inner.handleLine(line);
      case "initialize":
      case "skills/configure":
        return deps.inner.handleLine(line);
      default:
        if (/interrupt|cancel/.test(method) && typeof threadId === "string") clearStreams(threadId);
        return deps.inner.handleLine(JSON.stringify(withHarnessOptions(message)));
    }
  }

  return { handleLine, onOutputLine, streams };
}
