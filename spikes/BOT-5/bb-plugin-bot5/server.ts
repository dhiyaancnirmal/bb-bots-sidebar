// BOT-5 spike backend: `bb bot5 switch <thread>` switches a conversation to another
// harness the way BB's composer handoff does (a NEW thread whose first message is
// `Continue from @thread:<id>`), but with OpenBot's history packet after that line.
//
//   bb bot5 switch <thread> --provider <id> --model <model> [--message <text>]
//        [--reasoning <level>] [--link source|fork|none] [--dry-run]
//
// `--link source` also sets `sourceThreadId` on the new thread, to test whether
// the server accepts a structural link that the composer's handoff does not set.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { adaptTimeline, buildHandoffPrompt, continuedThread, firstUserText, renderHandoffPacket, type HandoffMessage, type TimelineRow } from "./handoff-packet";

const USAGE = "Usage: bb bot5 switch <thread> --provider <id> --model <model> [--message <text>] [--reasoning <level>] [--link source|fork|none] [--dry-run]";

export default async function plugin(bb: BbPluginApi) {
  bb.cli.register({
    name: "bot5",
    summary: "BOT-5 spike: switch a thread to another harness",
    commands: [{ name: "switch", summary: "Hand a thread off to a new thread on another provider", usage: USAGE }],
    async run(argv) {
      const [command, threadId, ...rest] = argv;
      const opt = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
      if (command !== "switch" || !threadId) return { exitCode: 1, stderr: USAGE };
      const providerId = opt("provider"); const model = opt("model");
      if (!providerId || !model) return { exitCode: 1, stderr: USAGE };
      const source = await bb.sdk.threads.get({ threadId });
      // Walk the chain: a switched thread opens with `Continue from @thread:<previous>`,
      // so the chain is recoverable from the threads alone (depth-capped).
      const messages: HandoffMessage[] = [];
      const chain: string[] = [];
      for (let id: string | null = threadId; id && chain.length < 8 && !chain.includes(id); ) {
        const timeline = await bb.sdk.threads.timeline({ threadId: id, includeNestedRows: "true" });
        const rows = timeline.rows as unknown as TimelineRow[];
        messages.unshift(...adaptTimeline(id, rows));
        chain.push(id);
        id = continuedThread(firstUserText(rows));
      }
      const packet = renderHandoffPacket(messages, { sourceThreadId: threadId, from: source.providerId, to: providerId, reason: opt("reason") ?? "manual" });
      if (!packet) return { exitCode: 1, stderr: "The source thread has no messages to hand off." };
      const prompt = buildHandoffPrompt(packet, threadId, opt("message") ?? "");
      const summary = { chain, sourceMessages: messages.length, packetLength: packet.length, promptLength: prompt.length };
      if (rest.includes("--dry-run")) return { exitCode: 0, stdout: JSON.stringify({ ...summary, prompt }, null, 2) };
      const thread = await bb.sdk.threads.spawn({
        projectId: source.projectId,
        providerId, model,
        ...(opt("reasoning") ? { reasoningLevel: opt("reasoning")! } : {}),
        title: `Switch to ${providerId}`,
        prompt,
        environment: source.environmentId ? { type: "reuse" as const, environmentId: source.environmentId } : { type: "project-default" as const },
        ...(opt("link") === "source" ? { sourceThreadId: threadId } : {}),
        ...(opt("link") === "fork" ? { sourceThreadId: threadId, originKind: "fork" as const } : {}),
      });
      const created = await bb.sdk.threads.get({ threadId: thread.id });
      return { exitCode: 0, stdout: JSON.stringify({ ...summary, newThreadId: created.id, parentThreadId: created.parentThreadId, sourceThreadId: created.sourceThreadId, originKind: created.originKind ?? null, originPluginId: created.originPluginId ?? null }, null, 2) };
    },
  });
}
