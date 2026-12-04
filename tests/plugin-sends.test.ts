import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The rule (BOT-50): every message this plugin sends that is not Dhiyaan's own words names a sender
// thread, so BB draws it as a message from an agent and never as his right-aligned bubble. All sends
// go through sendFromThread (lib/plugin-send.ts), whose type requires the sender. This test fails on
// any other call that puts a message into a thread.

const root = join(__dirname, "..");
const SKIP = new Set(["node_modules", "dist", "spikes", "tests", "docs", ".git", ".bb"]);
const SEND = /\bthreads\s*\.\s*send\b|\bqueuedMessages\s*\.\s*(?:create|send)\b/g;
const START = /\bthreads\s*\.\s*(?:spawn|fork)\b/g;

// Thread starts carry a first message too. These are the allowed ones, by file and count.
const ALLOWED_STARTS: Record<string, number> = {
  // A bot start, a harness switch and a fork from the composer: the first message is his own words
  // (a harness switch's handoff is agent-only; a failover retry resends his visible message).
  "server.ts": 3,
  // A new chat from the sidebar composer: his words.
  "components/ob/sidebar.tsx": 1,
  // The stand-in sender: one agent-only line that is deleted before it can run.
  "lib/plugin-send.ts": 1,
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

const count = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;

describe("plugin sends", () => {
  const files = sources(root).map((path) => ({ file: relative(root, path), text: readFileSync(path, "utf8").replace(/^\s*(\/\/|\*).*$/gm, "") }));

  it("go through sendFromThread, which requires a sender thread", () => {
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter(({ file, text }) => file !== "lib/plugin-send.ts" && count(text, SEND) > 0).map(({ file }) => file);
    expect(offenders, "send with sendFromThread from lib/plugin-send.ts so BB never draws the message as Dhiyaan's").toEqual([]);
    const send = files.find(({ file }) => file === "lib/plugin-send.ts")!.text;
    expect(count(send, SEND)).toBe(1);
    expect(send).toMatch(/senderThreadId: string/);
  });

  it("start threads only where the first message is his own words or never runs", () => {
    const starts = Object.fromEntries(files.map(({ file, text }) => [file, count(text, START)]).filter(([, n]) => n));
    expect(starts, "a new thread start with a message that is not Dhiyaan's words draws his bubble too: send it with sendFromThread instead").toEqual(ALLOWED_STARTS);
  });
});
