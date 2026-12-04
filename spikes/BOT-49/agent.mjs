#!/usr/bin/env node
// Scripted ACP agent for the BOT-49 spike. No network, no credentials. It logs every
// session/prompt it receives (time, whether a turn was already running, the TAG words in
// the prompt) to $BOT49_AGENT_LOG, so the log is the order in which BB dispatched messages.
// A prompt containing HOLD<n> keeps its turn running for n seconds.
import readline from "node:readline";
import fs from "node:fs";

const LOG = process.env.BOT49_AGENT_LOG ?? `/dev/shm/${process.env.USER}/BOT-49/agent.log`;
const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let running = 0;
const cancelled = new Set();
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (row) => fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 });

async function prompt(id, sessionId, text) {
  const tags = [...text.matchAll(/TAG:([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  log({ event: "prompt", sessionId, duringRunningTurn: running > 0, tags });
  running++;
  const hold = Number(/HOLD(\d+)/.exec(text)?.[1] ?? 0);
  for (let i = 0; i < hold && !cancelled.has(sessionId); i++) {
    notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `working ${i + 1}/${hold}. ` } });
    await sleep(1000);
  }
  const stopReason = cancelled.delete(sessionId) ? "cancelled" : "end_turn";
  notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${stopReason === "cancelled" ? "Cancelled" : "Done"} with ${tags.join(", ") || "untagged"}.\n` } });
  running--;
  log({ event: "end", sessionId, tags, stopReason });
  send({ id, result: { stopReason } });
}

rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: `probe-${process.pid}-${++sessionSeq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }] } } });
  } else if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((p) => p.text ?? "").join("\n");
    void prompt(id, params.sessionId, text);
  } else if (method === "session/cancel") {
    log({ event: "cancel", sessionId: params?.sessionId, duringRunningTurn: running > 0 });
    if (running > 0) cancelled.add(params?.sessionId);
  } else {
    if (method) log({ event: "method", method });
    if (id !== undefined) send({ id, result: {} });
  }
});
