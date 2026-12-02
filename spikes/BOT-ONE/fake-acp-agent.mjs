#!/usr/bin/env node
// Scripted ACP agent for BOT-ONE (from BOT-3's). Adds TURN-<n> echo, FASTDEMO
// (no chunk delay), LONGDEMO (a command with 2,000 lines of output) and USAGE-<n>
// (a usage_update reporting n tokens in context), HOLDDEMO (busy for 20 minutes),
// /compact (manual compaction) and session/load.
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
  await sleep(delay ? 80 : 0);
  notify(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: output } }],
    rawOutput: output,
  });
}

async function prompt(sessionId, text) {
  // BB's manual compaction (supportsManualCompaction in the agent config) arrives as /compact.
  if (text.split("\n").some((line) => line.trim() === "/compact")) {
    // Take a few seconds, as a real summary does, so the held turn can be seen.
    await new Promise((r) => setTimeout(r, 6000));
    notify(sessionId, { sessionUpdate: "usage_update", used: 20000, size: 200000 });
    await say(sessionId, "Compacted the conversation to a summary.\n");
    return;
  }
  // HOLDDEMO: stay busy for 20 minutes, as a long-running subagent would.
  if (text.includes("HOLDDEMO")) { await say(sessionId, "Working through the audit…\n"); await new Promise((r) => setTimeout(r, 20 * 60 * 1000)); return; }
  delay = text.includes("SLOWDEMO") ? 700 : text.includes("FASTDEMO") ? 0 : 15;
  const turn = (text.match(/TURN-\w+-\d+/) ?? [""])[0];
  // USAGE-<n>: report n tokens in context, the way a real agent reports usage_update.
  const usage = text.match(/USAGE-(\d+)/);
  if (usage) notify(sessionId, { sessionUpdate: "usage_update", used: Number(usage[1]), size: 200000 });
  if (turn) {
    await say(sessionId, `**${name}** answering ${turn}. I'll check the module.\n\n`);
    await tool(sessionId, { title: `Read src/mod-${turn}.ts`, kind: "read", rawInput: { path: `src/mod-${turn}.ts` }, output: `export const id = "${turn}";\n` });
    if (text.includes("LONGDEMO")) {
      const lines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} of the long output for ${turn}`).join("\n");
      await tool(sessionId, { title: "Run npm run dump", kind: "execute", rawInput: { command: "npm run dump" }, output: lines + "\nEND-OF-LONG-OUTPUT\n" });
    }
    await say(sessionId, `Done with ${turn}: REPLY-${turn}.\n`);
    return;
  }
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
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: `${name.toLowerCase()}-${process.pid}-${Date.now()}-s${++sessionSeq}`, modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }, { modelId: "demo-2", name: "Demo 2" }] } } });
  } else if (method === "session/load") {
    // No history to replay: the session id is enough for BB to keep going on it.
    send({ id, result: { modes: null, models: { currentModelId: "demo-1", availableModels: [{ modelId: "demo-1", name: "Demo 1" }, { modelId: "demo-2", name: "Demo 2" }] } } });
  } else if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((p) => p.text ?? "").join("\n");
    await prompt(params.sessionId, text);
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
