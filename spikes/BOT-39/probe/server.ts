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
      if (argv[0] === "standin") {
        // BOT-50: can a plugin make a hidden sender thread without starting a turn?
        const [, projectId, environmentId, how] = argv;
        const base = { projectId: projectId!, environment: { type: "reuse", environmentId: environmentId! } as never, title: "bb bots message (BOT-50 probe)", visibility: "hidden" as const, origin: "plugin" as never };
        const input = how === "empty" ? [] : [{ type: "text" as const, text: "Stand-in sender thread. Reply with one word: ok.", mentions: [], visibility: "agent-only" as const }];
        const r = await bb.sdk.threads.spawn({ ...base, input, ...(how === "later" ? { sendAt: Date.now() + 365 * 864e5 } : {}) } as never);
        return { exitCode: 0, stdout: JSON.stringify({ id: (r as any).id, status: (r as any).status }) };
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
