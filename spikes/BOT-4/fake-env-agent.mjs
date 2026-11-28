#!/usr/bin/env node
// Scripted ACP agent for BOT-4: answers every prompt with the BOT4_* variables it was launched with.
// No network, no credentials. Proves what experimental_contributeEnv hands a thread's agent process.
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let seq = 0;
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] } });
  else if (method === "session/new") send({ id, result: { sessionId: `env-s${++seq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }] } } });
  else if (method === "session/prompt") {
    const text = `BOT4_BOT=${process.env.BOT4_BOT ?? "(unset)"}\nBOT4_HOME=${process.env.BOT4_HOME ?? "(unset)"}\n`;
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) send({ id, result: {} });
});
