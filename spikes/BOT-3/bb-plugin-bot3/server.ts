// BOT-3 spike backend. It owns one thing: the "seam" links between threads.
//
// A link says "thread `to` continues thread `from`, and the switch was manual
// or automatic". BB has no native place for the reason, so the plugin keeps it
// (this is the data BOT-9 would keep in bot-store). `bb bot3 link` writes it;
// the pages read it over RPC.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const linkSchema = z.object({
  from: z.string(),
  to: z.string(),
  kind: z.enum(["manual", "automatic"]),
  /** Marker label. OpenBot writes "<reason>. Switched to <model>." */
  text: z.string(),
  /** ISO time shown at the right of the marker. */
  at: z.string(),
});
export type Link = z.infer<typeof linkSchema>;

export const rpcContract = defineRpcContract({
  links_get: { input: z.null(), output: z.object({ links: z.array(linkSchema) }) },
});

const CHANGED = "links-changed";

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("bot3 spike loaded");
  const read = async () => (await bb.storage.kv.get<Link[]>("links")) ?? [];
  const write = async (links: Link[]) => {
    await bb.storage.kv.set("links", links);
    bb.realtime.publish(CHANGED, { count: links.length });
  };

  bb.rpc.register(rpcContract, { links_get: async () => ({ links: await read() }) });

  const usage = [
    "Usage:",
    "  bb bot3 link <from-thread> <to-thread> --kind manual|automatic --text <label> [--at <iso>]",
    "  bb bot3 links",
    "  bb bot3 clear",
  ].join("\n");

  bb.cli.register({
    name: "bot3",
    summary: "BOT-3 spike: link threads with a switch marker",
    commands: [
      { name: "link", summary: "Link two threads", usage: "bb bot3 link <from> <to> --kind manual|automatic --text <label>" },
      { name: "links", summary: "List links", usage: "bb bot3 links" },
      { name: "clear", summary: "Remove all links", usage: "bb bot3 clear" },
    ],
    async run(argv) {
      const [command, ...rest] = argv;
      const opt = (name: string) => {
        const i = rest.indexOf(`--${name}`);
        return i >= 0 ? rest[i + 1] : undefined;
      };
      if (command === "links") return { exitCode: 0, stdout: JSON.stringify(await read(), null, 2) };
      if (command === "clear") {
        await write([]);
        return { exitCode: 0, stdout: "cleared" };
      }
      if (command === "link") {
        const [from, to] = rest;
        const kind = opt("kind");
        const text = opt("text");
        if (!from || !to || (kind !== "manual" && kind !== "automatic") || !text) return { exitCode: 1, stderr: usage };
        const links = (await read()).filter((l) => l.to !== to);
        links.push({ from, to, kind, text, at: opt("at") ?? new Date().toISOString() });
        await write(links);
        return { exitCode: 0, stdout: `linked ${from} -> ${to} (${kind})` };
      }
      return { exitCode: 1, stderr: usage };
    },
  });
}
