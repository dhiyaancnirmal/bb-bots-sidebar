// BOT-ONE spike backend. It keeps one fact: "thread `to` is the next segment of
// thread `from`", plus the harness labels for the divider. The app reads the chain
// over RPC and asks for the id of the segment's first user message, the message the
// earlier segments render above.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const linkSchema = z.object({ from: z.string(), to: z.string(), label: z.string() });
export type Link = z.infer<typeof linkSchema>;

export const rpcContract = defineRpcContract({
  chain_get: {
    input: z.object({ threadId: z.string() }),
    output: z.object({
      /** Earlier segments, oldest first, each with the divider shown after it. */
      earlier: z.array(z.object({ threadId: z.string(), label: z.string() })),
      /** Id of this thread's first user message (null when the thread has none yet). */
      anchorMessageId: z.string().nullable(),
    }),
  },
});

export default async function plugin(bb: BbPluginApi) {
  const read = async () => (await bb.storage.kv.get<Link[]>("links")) ?? [];

  bb.rpc.register(rpcContract, {
    chain_get: async ({ threadId }) => {
      const links = await read();
      const earlier: { threadId: string; label: string }[] = [];
      for (let cur = threadId, guard = 0; guard < 50; guard++) {
        const prev = links.find((l) => l.to === cur);
        if (!prev) break;
        earlier.unshift({ threadId: prev.from, label: prev.label });
        cur = prev.from;
      }
      if (earlier.length === 0) return { earlier, anchorMessageId: null };
      const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "user" });
      return { earlier, anchorMessageId: outline.items[0]?.id ?? null };
    },
  });

  bb.cli.register({
    name: "botone",
    summary: "BOT-ONE spike: chain threads into one conversation",
    commands: [
      { name: "link", summary: "Make <to> the next segment of <from>", usage: "bb botone link <from> <to> <label>" },
      { name: "clear", summary: "Remove all links", usage: "bb botone clear" },
    ],
    async run(argv) {
      const [command, from, to, ...label] = argv;
      if (command === "clear") {
        await bb.storage.kv.set("links", []);
        return { exitCode: 0, stdout: "cleared" };
      }
      if (command === "link" && from && to && label.length) {
        const links = (await read()).filter((l) => l.to !== to);
        links.push({ from, to, label: label.join(" ") });
        await bb.storage.kv.set("links", links);
        return { exitCode: 0, stdout: `linked ${from} -> ${to}` };
      }
      return { exitCode: 1, stderr: "Usage: bb botone link <from> <to> <label> | bb botone clear" };
    },
  });
}
