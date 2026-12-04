import fs from "node:fs";
import type { BbPluginApi, ThreadQueuedMessage } from "@get-bb/plugin-sdk";

const DIR = process.env.BOT49_DIR ?? `/dev/shm/${process.env.USER}/BOT-49`;
const LOG = `${DIR}/probe.log`;
const log = (row: Record<string, unknown>) => fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 });
const mode = () => { try { return fs.readFileSync(`${DIR}/probe-mode`, "utf8").trim(); } catch { return "log"; } };
const tags = (text: string) => [...text.matchAll(/TAG:([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
const row = (e: ThreadQueuedMessage) => ({
  id: e.id, state: e.state, initiator: e.initiator, origin: e.origin, originPluginId: e.originPluginId,
  senderThreadId: e.senderThreadId, groupWithNext: e.groupWithNext, waitingOn: e.waitingOn, createdAt: e.createdAt,
  tags: tags(e.content.map((c: any) => c.text ?? "").join(" ")),
});

export default function plugin(bb: BbPluginApi) {
  bb.events.on("message.queued", ({ entry }) => log({ event: "message.queued", threadId: entry.threadId, entry: row(entry) }));
  bb.events.on("message.dispatched", ({ entry }) => log({ event: "message.dispatched", threadId: entry.threadId, entry: row(entry) }));
  for (const name of ["thread.idle", "thread.active"] as const) bb.events.on(name, async ({ thread }) => {
    log({ event: name, threadId: thread.id });
    if (name === "thread.idle" && mode() === "demote-recheck") { await bb.experimental_hooks.recheck("message.dispatch"); log({ event: "rechecked" }); }
  });
  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    const his = ctx.queuedMessages.length
      ? ctx.queuedMessages.every((m) => m.initiator === "user" && !m.senderThreadId && m.origin !== "plugin")
      : ctx.initiator === "user" && ctx.senderThreadId === null && ctx.origin !== "plugin";
    const urgent = ctx.input.text.includes("URGENT");
    const decision = mode().startsWith("demote") && ctx.attempt === "join-turn" && !his && !urgent
      ? { action: "wait" as const, reason: "probe: not his, held until the turn ends" } : { action: "proceed" as const };
    log({ event: "hook", threadId: ctx.thread.id, attempt: ctx.attempt, initiator: ctx.initiator, senderThreadId: ctx.senderThreadId,
      origin: ctx.origin, originPluginId: ctx.originPluginId, tags: tags(ctx.input.text), queued: ctx.queuedMessages.map(row), decision: decision.action });
    return decision;
  });
  bb.cli.register({
    name: "bot49probe",
    summary: "send <thread> <queue|steer> <text> [sender] | list <thread> | recheck",
    async run(argv) {
      const [cmd, threadId, a, b, c] = argv;
      if (cmd === "send") {
        const r = await bb.sdk.threads.send({ threadId: threadId!, mode: a === "steer" ? "steer-if-active" : "queue-if-active",
          input: [{ type: "text", text: b!, mentions: [] }], ...(c ? { senderThreadId: c } : {}) });
        return { exitCode: 0, stdout: JSON.stringify(r) };
      }
      if (cmd === "list") return { exitCode: 0, stdout: JSON.stringify((await bb.sdk.threads.queuedMessages.list({ threadId: threadId! })).map(row), null, 1) };
      if (cmd === "recheck") { await bb.experimental_hooks.recheck("message.dispatch"); return { exitCode: 0, stdout: "rechecked" }; }
      return { exitCode: 2, stderr: "unknown" };
    },
  });
}
