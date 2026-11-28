#!/usr/bin/env node --experimental-strip-types
// BOT-5 live demo driver: switch a real thread to another provider with the same
// packet builder the plugin uses. Runs on the CLI because the live server must not
// get the spike plugin. It reads the raw event log (`bb thread log --format json`)
// where the plugin would read `threads.timeline`.
//
//   node live-switch.mjs <thread> --project <id> --provider <id> --model <model>
//        [--reasoning <level>] [--message <text>] [--dry-run]
//
// Set BB to the CLI to use (default `bb`).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHandoffPrompt, continuedThread, renderHandoffPacket, stripHandoff } from "./bb-plugin-bot5/handoff-packet.ts";

const BB = process.env.BB ?? "bb";
const run = (...args) => execFileSync(BB, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const [threadId, ...rest] = process.argv.slice(2);
const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
if (!threadId || !opt("provider") || !opt("model") || !opt("project")) {
  console.error("usage: live-switch.mjs <thread> --project <id> --provider <id> --model <model> [--reasoning <level>] [--message <text>] [--dry-run]");
  process.exit(2);
}

/** Raw events to messages: user turns from `client/turn/requested`, answers from completed `agentMessage` items. */
function messagesOf(id) {
  const events = JSON.parse(run("thread", "log", id, "--format", "json", "--all"));
  const out = [];
  for (const e of events) {
    if (e.type === "client/turn/requested" && e.data.direction === "outbound") {
      const text = (e.data.input ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (text) out.push({ threadId: id, ref: String(e.seq), createdAt: new Date(e.createdAt).toISOString(), author: "user", text, first: out.length === 0 });
    } else if (e.type === "item/completed" && e.data.item?.type === "agentMessage" && e.data.item.text?.trim()) {
      out.push({ threadId: id, ref: String(e.seq), createdAt: new Date(e.createdAt).toISOString(), author: "assistant", text: e.data.item.text.trim() });
    } else if (e.type === "item/completed" && out.length && !["agentMessage", "reasoning", "userMessage"].includes(e.data.item?.type)) {
      const owner = [...out].reverse().find((m) => m.author === "user");
      const line = `- ${e.data.item?.type ?? "work"}`;
      if (owner) owner.steps = owner.steps ? `${owner.steps}\n${line}` : line;
    }
  }
  return out;
}

const messages = [];
const chain = [];
for (let id = threadId; id && chain.length < 8 && !chain.includes(id); ) {
  const own = messagesOf(id);
  const next = continuedThread(own[0]?.text);
  messages.unshift(...own.map(({ first, ...m }) => ({ ...m, text: m.author === "user" ? stripHandoff(m.text) : m.text })).filter((m) => m.text));
  chain.push(id);
  id = next;
}
const source = JSON.parse(run("thread", "show", threadId, "--json"));
const from = (source.thread ?? source).providerId;
const packet = renderHandoffPacket(messages, { sourceThreadId: threadId, from, to: opt("provider"), reason: "manual" });
if (!packet) { console.error("nothing to hand off"); process.exit(1); }
const prompt = buildHandoffPrompt(packet, threadId, opt("message") ?? "");
const summary = { chain, sourceMessages: messages.length, packetLength: packet.length, promptLength: prompt.length };
if (rest.includes("--dry-run")) { console.log(JSON.stringify(summary)); process.exit(0); }

const dir = fs.mkdtempSync(path.join(process.env.BOT5_TMP ?? os.tmpdir(), "bot5-"));
const file = path.join(dir, "prompt.txt");
fs.writeFileSync(file, prompt, { mode: 0o600 });
const args = ["thread", "spawn", "--project", opt("project"), "--provider", opt("provider"), "--model", opt("model"), "--title", `BOT-5 demo: switched to ${opt("provider")}`, "--prompt-file", file, "--json"];
if (opt("reasoning")) args.push("--reasoning-level", opt("reasoning"));
const spawned = JSON.parse(run(...args));
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ ...summary, newThreadId: spawned.id }));
