// Runs the worker board's real collector and stage code against the live BB server through the
// read-only `bb` CLI. Every write (task status, archive, send, worktree removal) throws.
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createBotStore } from "../../lib/bot-store";
import { createWorkerBoard } from "../../lib/worker-board-server";
import { formatBoard, formatLeadMessage, stageLabel } from "../../lib/worker-board";

const scratch = mkdtempSync(join(process.env.BOT36_SCRATCH ?? "/dev/shm", "bot36-"));
const bbJson = (...args: string[]) => JSON.parse(execFileSync("bb", [...args, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
const READ_METHODS = new Set(["tasks/listAllTasks", "tasks/getTask", "tasks/listTaskThreads", "tasks/labelsByProject", "bb--github-pr-status/pullRequests", "bb--git/status"]);
const refuse = (what: string) => async () => { throw new Error(`dry run: refused ${what}`); };

it("prints the live worker board", async () => {
  const threads = bbJson("thread", "list", "--include-hidden") as { id: string; parentThreadId: string | null; environmentId: string | null; archivedAt: number | null }[];
  const projects = bbJson("project", "list") as { id: string; gitRemoteUrl: string | null }[];
  const bots = bbJson("bots", "list").bots as { id: string; name: string; mainThreadId: string | null; ownedProjects: { id: string }[] }[];
  const writes: string[] = [];
  const host = createFakePluginHost({ pluginId: "bots-sidebar", sdk: {
    plugins: {
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input?: unknown }) => {
        if (!READ_METHODS.has(`${pluginId}/${method}`)) { writes.push(`${pluginId}.${method} ${JSON.stringify(input)}`); throw new Error(`dry run: refused ${pluginId}.${method}`); }
        const file = join(scratch, "input.json");
        writeFileSync(file, JSON.stringify(input ?? null));
        return JSON.parse(execFileSync("bb", ["plugin", "rpc", "call", pluginId, method, "--input-file", file, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
      },
    },
    projects: { get: async ({ projectId }: { projectId: string }) => projects.find((project) => project.id === projectId) ?? (() => { throw new Error("no project"); })() },
    threads: {
      list: async ({ threadIds, parentThreadId, environmentId }: { threadIds?: readonly string[]; parentThreadId?: string; environmentId?: string } = {}) => threads.filter((thread) =>
        !thread.archivedAt && (!threadIds || threadIds.includes(thread.id)) && (!parentThreadId || thread.parentThreadId === parentThreadId) && (!environmentId || thread.environmentId === environmentId)),
      get: async ({ threadId }: { threadId: string }) => bbJson("thread", "show", threadId).thread,
      output: async ({ threadId }: { threadId: string }) => ({ output: execFileSync("bb", ["thread", "output", threadId], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }) || null }),
      promptHistory: async ({ threadId }: { threadId: string }) => bbJson("thread", "history", threadId),
      send: refuse("threads.send"), archive: refuse("threads.archive"),
    },
    environments: { delete: refuse("environments.delete") },
  } as never });
  createBotStore(host.bb);
  const mainOf = new Map(bots.filter((bot) => bot.mainThreadId).map((bot) => [bot.mainThreadId!, bot.id]));
  const board = createWorkerBoard(host.bb, {
    resolveOwner: async (threadId) => mainOf.get(threadId) ?? null,
    projectOwner: (projectId) => bots.find((bot) => bot.ownedProjects.some((project) => project.id === projectId))?.id ?? null,
    botConversation: async (botId) => bots.find((bot) => bot.id === botId)?.mainThreadId ?? null,
    botName: (botId) => bots.find((bot) => bot.id === botId)?.name ?? null,
    isBotConversation: async (threadId) => mainOf.has(threadId),
  });
  const plan = await board.plan();
  const out = [
    `Worker board dry run, ${new Date().toISOString()} (first sweep: no stored stages)`, "",
    formatBoard(plan.rows), "",
    "Task status changes the sweep would make:",
    ...(plan.taskUpdates.length ? plan.taskUpdates.map((update) => `  ${update.taskKey}: ${update.from} -> ${update.to}`) : ["  none"]), "",
    "Workers the sweep would close (archive; worktrees are never removed):",
    ...(plan.closing.length ? plan.closing.map((row) => `  ${row.taskKey} ${row.threadId} ${stageLabel(row)}`) : ["  none"]), "",
    "Lead messages the sweep would queue:",
    ...(plan.messages.length ? plan.messages.flatMap((message) => [`  to ${message.leadThreadId}:`, ...formatLeadMessage(message.rows, message.untracked).split("\n").map((line) => `    ${line}`)]) : ["  none"]),
    "", `Refused writes during the run: ${writes.length ? writes.join("; ") : "none"}`,
  ].join("\n");
  writeFileSync(process.env.BOT36_OUT ?? join(scratch, "board.txt"), `${out}\n`);
  console.log(out);
  rmSync(scratch, { recursive: true, force: true });
});
