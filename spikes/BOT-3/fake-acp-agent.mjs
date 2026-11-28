#!/usr/bin/env node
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

async function say(sessionId, text) {
  for (const c of chunks(text)) {
    notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: c } });
    await sleep(15);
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

async function prompt(sessionId, text) {
  const lower = text.toLowerCase();
  if (lower.includes("tools")) {
    await say(sessionId, `**${name}** here. I'll look at the greeter module first.\n\n`);
    await tool(sessionId, { title: "Read src/greeter.ts", kind: "read", rawInput: { path: "src/greeter.ts" }, output: "export const greet = (n: string) => `hi ${n}`;\n" });
    await tool(sessionId, { title: "Run npm test", kind: "execute", rawInput: { command: "npm test" }, output: "PASS src/greeter.test.ts\nTests: 3 passed\n" });
    await say(sessionId, `All three tests pass. Signed, ${name}.\n`);
    return;
  }
  await say(
    sessionId,
    `Hello from **${name}**. You wrote: "${text.slice(0, 80).replace(/\n/g, " ")}".\n\n` +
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
    send({ id, result: { sessionId: `${name.toLowerCase()}-s${++sessionSeq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }, { modelId: "demo-2", name: "Demo 2" }] } } });
  } else if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((p) => p.text ?? "").join("\n");
    await prompt(params.sessionId, text);
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
