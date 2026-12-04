import type { BbPluginApi } from "@get-bb/plugin-sdk";
export default function plugin(bb: BbPluginApi) {
  bb.cli.register({
    name: "bot39probe",
    summary: "send <thread> <visible|agentonly|mixed> [sender]",
    async run(argv) {
      if (argv[0] === "events") {
        const [, threadId, afterSeq, limit] = argv;
        const rows = await bb.sdk.threads.events.list({ threadId: threadId!, afterSeq, limit });
        return { exitCode: 0, stdout: JSON.stringify(rows.map((r: any) => ({ seq: r.seq, type: r.type, keys: Object.keys(r), data: JSON.stringify(r.data ?? r.payload ?? null).slice(0, 900) })), null, 1) };
      }
      const [threadId, shape, sender] = argv;
      const visible = { type: "text" as const, text: `probe ${shape} visible text`, mentions: [] };
      const hidden = { type: "text" as const, text: `[probe] agent-only part for ${shape}. Reply with one word: ok.`, mentions: [], visibility: "agent-only" as const };
      const input = shape === "visible" ? [visible] : shape === "agentonly" ? [hidden] : [visible, hidden];
      const r = await bb.sdk.threads.send({ threadId: threadId!, mode: "queue-if-active", input, ...(sender ? { senderThreadId: sender } : {}) });
      return { exitCode: 0, stdout: JSON.stringify(r) };
    },
  });
}
