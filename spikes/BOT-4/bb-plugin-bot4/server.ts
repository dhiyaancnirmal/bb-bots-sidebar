// BOT-4 spike plugin (id bot4, never bots-sidebar). Two questions:
//  1. Route 1: can configure() pick a bot's own plugin skills per thread, and do child threads
//     inherit them through parentThreadId?
//  2. Route 2: can experimental_contributeEnv() hand a thread (and its children) a per-bot provider
//     home, keyed on threadId?
//
// Bot identity lives in an in-memory map seeded from plugin kv. configure() and the env
// resolver are called per thread start/turn, so the lookup must be fast; configure() is
// synchronous, so it cannot await an SDK call for a grandparent. Instead it records the answer for
// the thread it just resolved: a child resolves through parentThreadId, a grandchild through the
// child, whose own configure() ran before it could spawn anything.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const BOTS: Record<string, { skills: string[]; homes: string }> = {
  scout: { skills: ["scout-triage", "scout-notes"], homes: "scout" },
  forge: { skills: ["forge-build", "forge-deploy"], homes: "forge" },
};
// Root of the per-bot homes made by make-homes.mjs. Read from the plugin's own setting in a real
// plugin; the spike takes an env var of the server process.
const HOMES_ROOT = process.env.BOT4_HOMES ?? `/dev/shm/${process.env.USER}/BOT-4/homes`;

export default async function plugin(bb: BbPluginApi) {
  const bound = new Map<string, string>(Object.entries((await bb.storage.kv.get<Record<string, string>>("bound")) ?? {}));
  const log: string[] = [];
  const persist = () => bb.storage.kv.set("bound", Object.fromEntries(bound));
  const note = (line: string) => { log.push(line); if (log.length > 200) log.shift(); };

  bb.agents.configure((ctx) => {
    const id = ctx.thread.id;
    let bot = bound.get(id);
    let via = "own binding";
    // Spike-only first-turn binding: a title like "[scout] ..." binds before the first turn,
    // the way the real plugin's server-issued start token would.
    const tag = /^\[(scout|forge)\]/.exec(ctx.thread.title ?? "")?.[1];
    if (!bot && tag) { bot = tag; bound.set(id, bot); void persist(); via = "title tag"; }
    if (!bot && ctx.thread.parentThreadId) {
      bot = bound.get(ctx.thread.parentThreadId);
      via = `parent ${ctx.thread.parentThreadId}`;
      if (bot) { bound.set(id, bot); void persist(); }
    }
    note(`configure thread=${id} parent=${ctx.thread.parentThreadId} provider=${ctx.provider.id} -> ${bot ?? "none"} (${bot ? via : "no bot"})`);
    return { tools: [], skills: bot ? BOTS[bot].skills : [] };
  });

  // Route 2. One resolver per provider; the variable each harness reads for its home.
  const ENV_BY_PROVIDER: Record<string, { name: string; sub: string }> = {
    "claude-code": { name: "CLAUDE_CONFIG_DIR", sub: "claude" },
    codex: { name: "CODEX_HOME", sub: "codex" },
    "acp-devin": { name: "HOME", sub: "home" },
    "acp-bot4env": { name: "BOT4_HOME", sub: "home" }, // fake agent that echoes it
  };
  for (const [providerId, spec] of Object.entries(ENV_BY_PROVIDER)) {
    bb.providers.experimental_contributeEnv(providerId, (ctx) => {
      const bot = ctx.threadId ? bound.get(ctx.threadId) : undefined;
      note(`env provider=${providerId} thread=${ctx.threadId} -> ${bot ?? "none"}`);
      if (!bot) return [];
      return [
        { name: spec.name, value: `${HOMES_ROOT}/${BOTS[bot].homes}/${spec.sub}`, reason: `BOT-4: per-bot ${providerId} home for bot ${bot}` },
        { name: "BOT4_BOT", value: bot, reason: "BOT-4: which bot this thread belongs to" },
      ];
    });
  }

  bb.cli.register({
    name: "bot4",
    summary: "BOT-4 spike: bind threads to bots, read the resolution log",
    commands: [
      { name: "bind", summary: "Bind a thread to a bot", usage: "bb bot4 bind <thread> scout|forge" },
      { name: "log", summary: "Show configure/env resolutions", usage: "bb bot4 log" },
    ],
    async run(argv) {
      const [cmd, a, b] = argv;
      if (cmd === "bind" && a && b && BOTS[b]) {
        bound.set(a, b); await persist();
        return { exitCode: 0, stdout: `bound ${a} -> ${b}` };
      }
      if (cmd === "log") return { exitCode: 0, stdout: log.join("\n") || "empty" };
      return { exitCode: 2, stderr: "usage: bb bot4 bind <thread> scout|forge | log" };
    },
  });
}
