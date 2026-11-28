#!/usr/bin/env node
// Scripted ACP agent for BOT-5. No network, no credentials. It records the exact
// prompt text BB hands it (one file per prompt under $BOT5_PROMPT_DIR) and answers
// with the prompt's length, so a spike can show what a handed-off thread receives.
// Usage: node echo-acp-agent.mjs <name>
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const name = process.argv[2] ?? "Alpha";
const dir = process.env.BOT5_PROMPT_DIR ?? `/dev/shm/${process.env.USER}/BOT-5/prompts`;
fs.mkdirSync(dir, { recursive: true });
const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let promptSeq = 0;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });

rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: `${name.toLowerCase()}-${process.pid}-${Date.now()}-${++sessionSeq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }] } } });
  } else if (method === "session/load") {
    // BB resumes the same session for a follow-up message; there is no state to restore.
    send({ id, result: { modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }] } } });
  } else if (method === "session/prompt") {
    const blocks = params.prompt ?? [];
    const text = blocks.map((p) => p.text ?? `[${p.type}:${p.uri ?? p.name ?? ""}]`).join("\n");
    const file = path.join(dir, `${name}-${Date.now()}-${++promptSeq}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    // LONGREPLY in the prompt makes a long answer, to build a thread past the handoff budget.
    const long = text.includes("LONGREPLY") ? ` ${"This is filler for a long made-up answer. ".repeat(45)}` : "";
    const note = `${long ? `**${name}** answers at length.${long}\n\n` : ""}**${name}** received ${text.length} characters in ${blocks.length} block(s). Saved to ${path.basename(file)}.`;
    notify(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: note } });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
