// Measures the text this plugin adds to agent turns, in characters: what a bot conversation, the Chief of Staff,
// a routine run and a worker under a bot get from `bb.agents.configure` (instructions, tool instructions, tool
// descriptions and parameter schemas), and the plugin's recurring wake and nudge messages.
// Run: PROMPT_SIZES_OUT=<dir> npm run measure:prompts. It writes <dir>/sizes.md (the table), sizes.json and each
// rendered text, so a before and an after directory can be diffed.
// The bot, SOUL, memory and messages are fixed synthetic samples, so two runs differ only where the harness text did.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, project } from "../tests/backend-fixture";
import { botInstructions } from "../lib/bot-instructions";
import * as routines from "../lib/routines";
import { frameStallAlert, frameWorkerBoardMessage } from "../lib/worker-board-schemas";
import { frameBotMessageParts } from "../lib/bots-cli-parse";
import { formatDigest } from "../lib/main-digest";
import { REVIEW_BATCH_CONTEXT } from "../lib/raises";
import { workerAnswer, forwardedQuestion } from "../lib/worker-questions";
import { userWordsPart } from "../lib/message-lanes";

type Tool = { name: string; description?: string; instructions: string | null; inputSchema?: unknown };
type Config = { tools: Tool[]; skills: string[]; instructions: string | null };

const SOUL = "You are Atlas, a research bot. You keep answers short and cite sources.\n".repeat(6);
const MEMORY_FACTS = [
  "Dhiyaan prefers short answers with links.",
  "The weekly report goes out on Fridays.",
  "Project X ships from the main branch.",
];

/** Everything a configured thread pays for on every turn, split by where it comes from. */
function measureConfig(config: Config) {
  const toolInstructions = config.tools.reduce((sum, tool) => sum + (tool.instructions?.length ?? 0), 0);
  const toolDescriptions = config.tools.reduce((sum, tool) => sum + (tool.description?.length ?? 0), 0);
  const toolSchemas = config.tools.reduce((sum, tool) => sum + JSON.stringify(tool.inputSchema ?? {}).length, 0);
  const instructions = config.instructions?.length ?? 0;
  return { instructions, toolInstructions, toolDescriptions, toolSchemas, total: instructions + toolInstructions + toolDescriptions + toolSchemas, tools: config.tools.map((tool) => tool.name) };
}

const texts = (parts: readonly { text: string }[]) => parts.reduce((sum, part) => sum + part.text.length, 0);
const agentOnly = (parts: readonly { text: string; visibility?: string }[]) => texts(parts.filter((part) => part.visibility === "agent-only"));

it("measures prompt sizes", async () => {
  const host = await backend([project()]);
  try {
    const atlas = await host.create("Atlas", ["project"]);
    host.store.mutate(atlas.id, (bot) => ({ ...bot, soul: SOUL }));
    const chief = await host.create("Chief of Staff", ["project"]);
    for (const [id, bot] of [["atlas-chat", atlas.id], ["chief-chat", chief.id]] as const) {
      host.threads.set(id, makeThreadResponse({ id, projectId: "project", parentThreadId: null, createdAt: 1, originPluginId: null }));
      host.store.bind(id, bot);
    }
    host.threads.set("worker", makeThreadResponse({ id: "worker", projectId: "project", parentThreadId: "atlas-chat", createdAt: 1, originPluginId: null }));
    for (const text of MEMORY_FACTS) await host.harness.behavior.callAgentTool("memory_update", { action: "append", text }, { threadId: "atlas-chat", projectId: "project" });

    const projectContext = (await host.bb.sdk.projects.list()).find((entry) => entry.id === "project")!;
    const botConfig = await host.turn("atlas-chat", projectContext) as Config;
    const reviewerConfig = await host.turn("chief-chat", projectContext) as Config;
    const workerConfig = await host.turn("worker") as Config;
    const [bot, reviewer, worker] = [botConfig, reviewerConfig, workerConfig].map(measureConfig) as [ReturnType<typeof measureConfig>, ReturnType<typeof measureConfig>, ReturnType<typeof measureConfig>];
    // A routine run's configuration needs BB Automations; its instructions are the bot block plus ROUTINE_GUIDANCE,
    // and its prompt carries the quiet footer.
    const atlasNow = host.store.require(atlas.id);
    const routineInstructions = `${botInstructions(atlasNow, undefined, { memory: null, topicIndex: "", logDays: [], today: "2026-12-09" })}\n\n${routines.ROUTINE_GUIDANCE}`;
    const emptyBotBlock = botInstructions(atlasNow, undefined, { memory: null, topicIndex: "", logDays: [], today: "2026-12-09" });

    const sender = { threadId: "atlas-chat", bot: atlasNow };
    const board = frameWorkerBoardMessage("- BOT-1 · Ready for review · PR #12");
    const stall = frameStallAlert("thr_x has been active for 30 minutes with no new event.");
    const digest = formatDigest([{ id: "1", toBotId: chief.id, threadId: "chief-chat", fromBotId: atlas.id, senderThreadId: "atlas-chat", text: "FYI: report sent.", repeats: 1, queuedAt: 1, lastAt: 1 }], () => "Atlas");
    const wake = {
      "bot message (agent-only frame)": frameBotMessageParts(sender, "hello").agentOnly.length,
      "worker board (agent-only frame)": agentOnly(board),
      "stall alert (agent-only frame)": agentOnly(stall),
      "Chief digest (agent-only frame)": digest.agentOnly.length,
      "review batch context": REVIEW_BATCH_CONTEXT.length,
      "check-back wake (empty note)": routines.checkBackPrompt("", undefined, 0, 60_000).length,
      "routine quiet footer": routines.QUIET_FOOTER.length,
      "worker question answer": workerAnswer("thr_parent", true).length,
      "forwarded question (frame)": forwardedQuestion({ id: "thr_w" }, []).length,
      "user's-own-words marker": userWordsPart().text.length,
    };

    const surfaces = {
      "bot conversation": bot,
      "Chief of Staff conversation": reviewer,
      "worker under a bot": worker,
      "routine run": { instructions: routineInstructions.length, emptyBotBlock: emptyBotBlock.length, routineGuidance: routines.ROUTINE_GUIDANCE.length },
    };
    const rows: string[] = ["surface | instructions | tool instructions | tool descriptions | tool schemas | total", "--- | ---: | ---: | ---: | ---: | ---:"];
    for (const [name, value] of Object.entries({ "bot conversation": bot, "Chief of Staff conversation": reviewer, "worker under a bot": worker })) {
      rows.push(`${name} | ${value.instructions} | ${value.toolInstructions} | ${value.toolDescriptions} | ${value.toolSchemas} | ${value.total}`);
    }
    rows.push(`routine run (bot block ${emptyBotBlock.length} + routine guidance ${routines.ROUTINE_GUIDANCE.length}) | ${routineInstructions.length} | | | | ${routineInstructions.length}`);
    rows.push("", "message | chars", "--- | ---:");
    for (const [name, value] of Object.entries(wake)) rows.push(`${name} | ${value}`);
    const out = process.env.PROMPT_SIZES_OUT ?? "/tmp/prompt-sizes";
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "sizes.md"), `${rows.join("\n")}\n`);
    writeFileSync(join(out, "sizes.json"), JSON.stringify({ surfaces, wake }, null, 2));
    const toolText = (config: Config) => config.tools.map((tool) => `## ${tool.name}\n${tool.description ?? ""}\n\ninstructions: ${tool.instructions ?? "(none)"}\n\nschema: ${JSON.stringify(tool.inputSchema)}`).join("\n\n");
    for (const [name, config] of [["bot", botConfig], ["reviewer", reviewerConfig], ["worker", workerConfig]] as const) {
      writeFileSync(join(out, `${name}-instructions.md`), config.instructions ?? "");
      writeFileSync(join(out, `${name}-tools.md`), toolText(config));
    }
    writeFileSync(join(out, "routine-instructions.md"), routineInstructions);
    writeFileSync(join(out, "messages.md"), [
      frameBotMessageParts(sender, "hello").agentOnly, ...board.map((part) => part.text), ...stall.map((part) => part.text), digest.agentOnly,
      REVIEW_BATCH_CONTEXT, routines.checkBackPrompt("", undefined, 0, 60_000), routines.QUIET_FOOTER, workerAnswer("thr_parent", true),
      forwardedQuestion({ id: "thr_w" }, []), userWordsPart().text,
    ].join("\n\n---\n\n"));
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
