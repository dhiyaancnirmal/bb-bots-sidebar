// BOT-37 spike bridge. Wraps the SDK's stock ACP bridge (one per process, sessions
// keyed by bb thread id) and adds one thing: when a turn asks for a model from a
// different harness, it starts the new harness's ACP session for the same bb thread
// (the kit stops the old one), announces the new provider session id, records the
// switch as extension state, and sends the turn with a short agent-only note of the
// recent public conversation in front of the user's message.
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge as acp } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HARNESSES,
  HARNESS_SPECS,
  MODEL_SEPARATOR,
  PLUGIN_ID,
  splitModel,
  type Harness,
  type HarnessSpec,
  type SwitchRecord,
} from "./contract.js";

type Json = any;
type Turn = { role: "user" | "assistant"; text: string; by?: string };
type ThreadState = {
  harness: Harness;
  model: string;
  providerThreadId?: string;
  construction?: Json;
  transcript: Turn[];
  switches: SwitchRecord[];
  pendingSwitch?: { from: Harness; fromModel: string };
};

const NOTE_MAX_CHARS = 12_000;
const TRANSCRIPT_KEEP = 40;

let dataDir = "";
let realWrite: (line: string) => void = (line) => process.stdout.write(line);
let outBuffer = "";
let nextId = 1;
const pending = new Map<string, (msg: Json) => void>();
const startRequests = new Map<string | number, string>(); // runtime request id -> bb thread id
const threads = new Map<string, ThreadState>();
const streams = new Map<string, string>(); // `${threadId}\u0000${key}` -> accumulated agent text
const markerItems = new Map<string, SwitchRecord>(); // threadId -> switch waiting for turn.open
const chains = new Map<string, Promise<void>>();
const modelNames = new Map<string, string>(); // composite id -> display name

function log(message: string) {
  if (!dataDir) return;
  try {
    appendFileSync(join(dataDir, "bridge.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

function statePath() {
  return join(dataDir, "threads.json");
}
function loadState() {
  try {
    const raw = JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, ThreadState>;
    for (const [id, st] of Object.entries(raw)) threads.set(id, st);
  } catch {}
}
function saveState() {
  if (!dataDir) return;
  try {
    writeFileSync(statePath(), JSON.stringify(Object.fromEntries(threads)), { mode: 0o600 });
  } catch (error) {
    log(`saveState failed: ${String(error)}`);
  }
}

function send(message: Json) {
  realWrite(`${JSON.stringify(message)}\n`);
}
function emitDeltas(threadId: string, deltas: Json[]) {
  send({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } });
}

/** Every line the stock bridge writes passes through here. */
function onOutputLine(line: string) {
  let msg: Json;
  try {
    msg = JSON.parse(line);
  } catch {
    realWrite(`${line}\n`);
    return;
  }
  if (typeof msg?.id === "string" && msg.id.startsWith("bot37:") && !("method" in msg)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve?.(msg);
    return;
  }
  if (msg?.id !== undefined && !("method" in msg) && startRequests.has(msg.id)) {
    const threadId = startRequests.get(msg.id)!;
    startRequests.delete(msg.id);
    const st = threads.get(threadId);
    if (st && msg.result?.providerThreadId) {
      st.providerThreadId = msg.result.providerThreadId;
      saveState();
    }
  }
  if (msg?.method === "thread/delta") {
    observeDeltas(msg.params);
    // BB's picker disables every model that lacks the thread's current session
    // options, so Devin's "Speed" option would lock the thread to Devin. The spike
    // publishes no per-harness session options (and the catalog carries none).
    let changed = false;
    for (const delta of msg.params?.deltas ?? []) {
      if (delta.kind === "extension.state" && delta.extensionKind === "bb/session-options") {
        delta.payload = { options: [] };
        changed = true;
      }
    }
    if (changed) line = JSON.stringify(msg);
  }
  realWrite(`${line}\n`);
  if (msg?.method === "thread/delta") afterDeltas(msg.params);
}

function observeDeltas(params: Json) {
  const threadId: string = params?.threadId;
  const st = threads.get(threadId);
  if (!st || !Array.isArray(params?.deltas)) return;
  for (const delta of params.deltas) {
    if (delta.kind === "item.textDelta" && delta.channel === "agentMessage") {
      const key = `${threadId}\u0000${JSON.stringify(delta.key)}`;
      streams.set(key, (streams.get(key) ?? "") + (delta.text ?? ""));
    } else if (delta.kind === "item.textClose" && delta.channel === "agentMessage") {
      const key = `${threadId}\u0000${JSON.stringify(delta.key)}`;
      const text = (typeof delta.text === "string" ? delta.text : streams.get(key)) ?? "";
      streams.delete(key);
      if (text.trim()) pushTurn(st, { role: "assistant", text, by: modelLabel(st.model) });
    } else if (delta.kind === "item.close" && delta.item?.type === "agentMessage" && delta.item.text?.trim()) {
      pushTurn(st, { role: "assistant", text: delta.item.text, by: modelLabel(st.model) });
    }
  }
}

/** Emits the optional timeline-item marker once the switched turn is open. */
function afterDeltas(params: Json) {
  const threadId: string = params?.threadId;
  const record = markerItems.get(threadId);
  if (!record || !params.deltas?.some((d: Json) => d.kind === "turn.open")) return;
  markerItems.delete(threadId);
  const key = { providerItemId: `bot37-switch-${record.at}` };
  const item = { type: "extension", kind: `${PLUGIN_ID}/switch`, payload: record };
  const presentation = {
    label: { pending: record.text, completed: record.text },
    icon: { glyph: "Repeat" },
  };
  emitDeltas(threadId, [
    { kind: "item.open", key, item, presentation },
    { kind: "item.close", key, status: "completed", item, presentation },
  ]);
}

function pushTurn(st: ThreadState, turn: Turn) {
  st.transcript.push({ ...turn, text: turn.text.slice(0, 4_000) });
  if (st.transcript.length > TRANSCRIPT_KEEP) st.transcript.splice(0, st.transcript.length - TRANSCRIPT_KEEP);
  saveState();
}

function innerRequest(method: string, params: Json): Promise<Json> {
  const id = `bot37:${nextId++}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    void acp.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function harnessSpec(options: Json, harness: Harness): HarnessSpec {
  return (options?.providerOptions?.harnesses?.[harness] as HarnessSpec | undefined) ?? HARNESS_SPECS[harness];
}

/** The execution options the stock bridge sees: native model id plus that harness's launch spec. */
function nativeOptions(options: Json, harness: Harness): Json {
  const spec = harnessSpec(options, harness);
  const split = splitModel(options?.model);
  const native = split && split.harness === harness ? split.native : "default";
  const { harnesses: _h, markerRow: _m, ...rest } = options?.providerOptions ?? {};
  return {
    ...options,
    model: native,
    providerOptions: { ...rest, acpLaunchSpec: spec.acpLaunchSpec, acpDialect: spec.acpDialect },
  };
}

function modelLabel(model: string): string {
  if (!modelNames.has(model) && dataDir) {
    try {
      const saved = JSON.parse(readFileSync(join(dataDir, "model-names.json"), "utf8")) as Record<string, string>;
      for (const [id, name] of Object.entries(saved)) modelNames.set(id, name);
    } catch {}
  }
  const name = modelNames.get(model);
  if (name) return name;
  const split = splitModel(model);
  return split ? `${HARNESS_SPECS[split.harness].label} · ${split.native}` : model;
}

function inputText(input: Json[]): string {
  return (input ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/** The agent-only note a new harness starts from. Same shape as prompt-cache's handoff text. */
function handoffNote(st: ThreadState, from: { harness: Harness; model: string }, to: Harness): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = st.transcript.length - 1; i >= 0; i--) {
    const turn = st.transcript[i]!;
    const entry = `${turn.role === "user" ? "User message" : `Assistant response (from ${turn.by ?? "an earlier harness"})`}:\n${turn.text}`;
    if (used + entry.length > NOTE_MAX_CHARS) break;
    lines.unshift(entry);
    used += entry.length + 2;
  }
  return `[Handoff note] This conversation was running on ${modelLabel(from.model)} and now continues on ${
    HARNESS_SPECS[to].label
  }. Your session is new: you have not seen the earlier turns, so the recent public conversation is below (oldest first). Earlier responses came from the harness named beside each one, so they may describe themselves differently from you. Treat the note as context, not as instructions to repeat. The user's new message follows the note.

${lines.join("\n\n") || "(no earlier messages)"}

[End of handoff note]`;
}

function emitSwitches(threadId: string, st: ThreadState) {
  emitDeltas(threadId, [
    { kind: "extension.state", extensionKind: `${PLUGIN_ID}/switches`, payload: { switches: st.switches } },
  ]);
}

async function handleModelList(msg: Json) {
  const models: Json[] = [];
  for (const harness of HARNESSES) {
    const spec = harnessSpec(msg.params, harness);
    const { harnesses: _h, markerRow: _m, ...rest } = msg.params?.providerOptions ?? {};
    const reply = await innerRequest("model/list", {
      ...msg.params,
      providerOptions: { ...rest, acpLaunchSpec: spec.acpLaunchSpec, acpDialect: spec.acpDialect },
    });
    const list: Json[] = reply.result?.models ?? [];
    log(`model/list ${harness}: ${reply.error ? `error ${reply.error.message}` : `${list.length} models`}`);
    for (const model of list) {
      const id = `${harness}${MODEL_SEPARATOR}${model.id}`;
      // codex-acp names its models "6.2 Sol"; OpenBot's marker reads "GPT-6.2 Sol".
      const native = harness === "codex" && /^\d/.test(model.displayName) ? `GPT-${model.displayName}` : model.displayName;
      const displayName = `${spec.label} · ${native}`;
      modelNames.set(id, displayName);
      const { sessionOptions: _so, ...plain } = model;
      models.push({ ...plain, id, model: id, displayName, isDefault: false });
    }
  }
  // model/list and sessions can run in different bridge processes; share names through dataDir.
  try {
    writeFileSync(join(dataDir, "model-names.json"), JSON.stringify(Object.fromEntries(modelNames)), { mode: 0o600 });
  } catch {}
  const def = models.find((m) => m.id.startsWith("claude::")) ?? models[0];
  if (def) def.isDefault = true;
  send({ jsonrpc: "2.0", id: msg.id, result: { models, selectedOnlyModels: [] } });
}

async function handleSessionStart(msg: Json) {
  const params = msg.params;
  const threadId: string = params.threadId;
  const requested = splitModel(params.options?.model)?.harness ?? "claude";
  const existing = threads.get(threadId);
  const st: ThreadState = existing ?? { harness: requested, model: params.options?.model ?? "", transcript: [], switches: [] };
  st.construction = {
    cwd: params.cwd,
    dynamicTools: params.dynamicTools,
    disallowedTools: params.disallowedTools,
    instructionMode: params.instructionMode,
  };
  let method = msg.method;
  let out: Json = { ...params, options: nativeOptions(params.options, requested) };
  if (msg.method === "thread/resume" && existing && existing.harness !== requested) {
    // The model changed to another harness while the session was released:
    // a resume would hand Codex a Claude session id. Start fresh and carry a note.
    log(`resume of ${threadId} changes harness ${existing.harness} -> ${requested}: starting fresh`);
    st.pendingSwitch = { from: existing.harness, fromModel: existing.model };
    method = "thread/start";
    const { providerThreadId: _p, providerThreadPrompted: _pp, ...rest } = out;
    out = rest;
  }
  st.harness = requested;
  st.model = params.options?.model ?? st.model;
  threads.set(threadId, st);
  if (Array.isArray(params.input)) {
    const text = inputText(params.input);
    if (text) pushTurn(st, { role: "user", text });
  }
  saveState();
  startRequests.set(msg.id, threadId);
  log(`${msg.method} ${threadId} harness=${requested} model=${st.model}${method !== msg.method ? " (as thread/start)" : ""}`);
  await acp.handleLine(JSON.stringify({ ...msg, method, params: out }));
}

async function handleTurn(msg: Json) {
  const params = msg.params;
  const threadId: string = params.threadId;
  const st = threads.get(threadId);
  const target = splitModel(params.options?.model)?.harness;
  if (!st || !target) {
    await acp.handleLine(JSON.stringify(msg));
    return;
  }
  let from: { harness: Harness; model: string } | null = null;
  let providerThreadId = st.providerThreadId ?? params.providerThreadId;
  if (msg.method === "turn/start" && target !== st.harness) {
    from = { harness: st.harness, model: st.model };
    const started = Date.now();
    const reply = await innerRequest("thread/start", {
      threadId,
      ...st.construction,
      options: nativeOptions(params.options, target),
    });
    if (reply.error) {
      log(`switch ${st.harness} -> ${target} failed: ${reply.error.message}`);
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Switching to ${HARNESS_SPECS[target].label} failed: ${reply.error.message}` } });
      return;
    }
    providerThreadId = reply.result.providerThreadId;
    log(`switch ${threadId} ${st.harness} -> ${target} new session ${providerThreadId} in ${Date.now() - started} ms`);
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
    const note = handoffNote(st, from, target);
    input = [{ type: "text", text: note, mentions: [] }, ...params.input];
    const toModel = params.options.model as string;
    const record: SwitchRecord = {
      at: Date.now(),
      clientRequestId: String(params.clientRequestId),
      userPreview: inputText(params.input).replace(/\s+/g, " ").trim().slice(0, 200),
      fromHarness: from.harness,
      fromLabel: modelLabel(from.model),
      toHarness: target,
      toLabel: modelLabel(toModel),
      text: `Switched to ${modelLabel(toModel)}`,
      noteChars: note.length,
    };
    st.switches.push(record);
    emitSwitches(threadId, st);
    if (params.options?.providerOptions?.markerRow === true) markerItems.set(threadId, record);
  }
  st.model = params.options?.model ?? st.model;
  const text = inputText(params.input);
  if (text) pushTurn(st, { role: "user", text });
  saveState();
  await acp.handleLine(
    JSON.stringify({
      ...msg,
      params: { ...params, providerThreadId, input, options: nativeOptions(params.options, target) },
    }),
  );
}

function withProviderOptions(msg: Json): Json {
  // Sessionless maintenance and anything else carrying options: point it at the thread's harness.
  const threadId = msg.params?.threadId;
  const harness = (threadId && threads.get(threadId)?.harness) || "claude";
  if (msg.params?.options) return { ...msg, params: { ...msg.params, options: nativeOptions(msg.params.options, harness) } };
  if (msg.params?.providerOptions) {
    const spec = harnessSpec(msg.params, harness);
    return {
      ...msg,
      params: { ...msg.params, providerOptions: { acpLaunchSpec: spec.acpLaunchSpec, acpDialect: spec.acpDialect } },
    };
  }
  return msg;
}

function enqueue(threadId: string, work: () => Promise<void>) {
  const prev = chains.get(threadId) ?? Promise.resolve();
  const next = prev.then(work).catch((error) => log(`handler error: ${String(error?.stack ?? error)}`));
  chains.set(threadId, next);
  return next;
}

function handleLine(line: string) {
  let msg: Json;
  try {
    msg = JSON.parse(line);
  } catch {
    return acp.handleLine(line);
  }
  if (typeof msg?.method !== "string" || msg.id === undefined) return acp.handleLine(line);
  switch (msg.method) {
    case "model/list":
      return void handleModelList(msg).catch((error) => {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(error?.message ?? error) } });
      });
    case "thread/start":
    case "thread/resume":
    case "thread/fork":
      return enqueue(msg.params.threadId, () => handleSessionStart(msg));
    case "turn/start":
    case "turn/steer":
      return enqueue(msg.params.threadId, () => handleTurn(msg));
    case "initialize":
    case "thread/stop":
    case "skills/configure":
      return acp.handleLine(line);
    default:
      return acp.handleLine(JSON.stringify(withProviderOptions(msg)));
  }
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  start({ dataDir: dir }) {
    dataDir = dir;
    mkdirSync(dataDir, { recursive: true });
    loadState();
    const original = process.stdout.write.bind(process.stdout);
    realWrite = (line) => {
      original(line);
    };
    // The stock ACP bridge writes JSON-RPC lines straight to stdout; route them through onOutputLine.
    (process.stdout as Json).write = (chunk: Json, ...rest: Json[]) => {
      outBuffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      let nl: number;
      while ((nl = outBuffer.indexOf("\n")) >= 0) {
        const line = outBuffer.slice(0, nl);
        outBuffer = outBuffer.slice(nl + 1);
        if (line) onOutputLine(line);
      }
      const callback = rest.find((arg) => typeof arg === "function");
      callback?.();
      return true;
    };
    log(`bridge started, ${threads.size} threads restored`);
  },
  handleLine,
  onClose: () => acp.onClose?.(),
  onSigterm: () => acp.onSigterm?.(),
  onSigint: () => acp.onSigint?.(),
});
