#!/usr/bin/env node
import fs from "node:fs"; const require_fs = () => fs;
// Scripted ACP agent for BOT-3. No network, no credentials: it answers every
// prompt with fixed, made-up content (markdown, a read, a command, an edit)
// so BB renders a real thread. Usage: node fake-acp-agent.mjs <name>
import readline from "node:readline";

const name = process.argv[2] ?? "Alpha";
const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let toolSeq = 0;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chunks = (text) => text.match(/.{1,48}(\s|$)/gs) ?? [text];

// Prompt keywords (BB adds its own text to prompts, so plain words are unreliable):
//   SLOWDEMO      stream a long reply at ~700ms per chunk, to watch a live turn
//   MARKDOWNDEMO  reply with a list and a code block instead of tool calls
//   ASKDEMO       (view-menu) ask for permission and wait forever: a pending interaction
//   FAILDEMO      (view-menu) fail the turn: an error row
//   HOLDDEMO      (view-menu) stream one chunk every 4s for ten minutes: a long working thread
let delay = 15;
async function say(sessionId, text) {
  for (const c of chunks(text)) {
    notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: c } });
    await sleep(delay);
  }
}

async function tool(sessionId, { title, kind, rawInput, output }) {
  const toolCallId = `t${++toolSeq}`;
  notify(sessionId, { sessionUpdate: "tool_call", toolCallId, title, kind, status: "in_progress", rawInput });
  await sleep(80);
  notify(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: output } }],
    rawOutput: output,
  });
}

const waiting = new Map();
let requestSeq = 1000;
function ask(params) {
  const id = ++requestSeq;
  return new Promise((resolve) => { waiting.set(id, resolve); send({ id, method: "session/request_permission", params }); });
}

async function prompt(sessionId, text) {
  if (text.includes("ASKDEMO")) {
    notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "ask1", title: "Run npm run deploy", kind: "execute", status: "pending", rawInput: { command: "npm run deploy" } });
    await sleep(300);
    await ask({ sessionId, toolCall: { toolCallId: "ask1", title: "Run npm run deploy", kind: "execute", status: "pending", rawInput: { command: "npm run deploy" } }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    return;
  }
  if (text.includes("FAILDEMO")) throw new Error("Synthetic failure for the frames");
  if (text.includes("HOLDDEMO")) {
    for (let i = 0; i < 150; i++) { await say(sessionId, "Still working on it. "); await sleep(4000); }
    return;
  }
  delay = text.includes("SLOWDEMO") ? 700 : 15;
  if (text.includes("SLOWDEMO")) {
    await say(sessionId, `**${name}** is thinking out loud, one phrase at a time. ` + "This sentence is long on purpose so the transcript grows while the turn is still running. ".repeat(4) + "Done.\n");
    return;
  }
  if (!text.includes("MARKDOWNDEMO")) {
    await say(sessionId, `**${name}** here. I'll look at the greeter module first.\n\n`);
    await tool(sessionId, { title: "Read src/greeter.ts", kind: "read", rawInput: { path: "src/greeter.ts" }, output: "export const greet = (n: string) => `hi ${n}`;\n" });
    await tool(sessionId, { title: "Run npm test", kind: "execute", rawInput: { command: "npm test" }, output: "PASS src/greeter.test.ts\nTests: 3 passed\n" });
    await say(sessionId, `All three tests pass. Signed, ${name}.\n`);
    return;
  }
  await say(
    sessionId,
    // Do not echo the prompt: BB wraps it in its own system instructions.
    `Hello from **${name}**.\n\n` +
      "Here is a short plan:\n\n1. Read the `greeter` module\n2. Add a `farewell` helper\n3. Cover it with a test\n\n" +
      "```ts\nexport const farewell = (n: string) => `bye ${n}`;\n```\n",
  );
}

rl.on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: `${name.toLowerCase()}-${process.pid}-${Date.now()}-${++sessionSeq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }, { modelId: "demo-2", name: "Demo 2" }] } } });
  } else if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((p) => p.text ?? "").join("\n");
    try { await prompt(params.sessionId, text); send({ id, result: { stopReason: "end_turn" } }); }
    catch (cause) { send({ id, error: { code: -32000, message: String(cause?.message ?? cause) } }); }
  } else if (method === undefined && waiting.has(id)) {
    require_fs().appendFileSync("/dev/shm/dnirmal/viewmenu-agent.log", JSON.stringify(m) + "\n"); waiting.get(id)(m.result); waiting.delete(id);
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
