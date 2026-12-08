// Agent configuration (`bb.agents.configure`), prompt preview, and agent tool registration.
import type { BbPluginApi, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  normalizeStateMutation, stateMutationSchema, stateMutationToolSchema, stateReadSchema,
  type BotMetadata, type BotStateMutation,
} from "../contract";
import { BOT_GUIDANCE, botInstructions } from "./bot-instructions";
import { BotSkillError, botSkillInput, readBotSkill } from "./bot-skills";
import type { BotStore } from "./bot-store";
import { errorText } from "./boundary";
import { logPath } from "./memory/bot-memory";
import { MEMORY_TOOL_NAMES, registerMemoryTools } from "./memory/tools";
import type { PrivateBotState } from "./private-state";
import { botProjectContext } from "./project-context";
import { reviewerBot, type Raise } from "./raises";
import { raiseToolSchema, REVIEW_GUIDANCE, reviewToolSchema } from "./raises-server";
import { recentWorkBrief } from "./recent-work";
import { CHECK_BACK_GUIDANCE, checkBackInputSchema, ROUTINE_GUIDANCE } from "./routines";
import type { BotRoleKind, Routines } from "./routines-server";
import type { WorkerStageRow } from "./worker-board-schemas";

/** Wave 3 tools in every bot conversation. Each refuses outside its scope (routine runs, subagents). */
const ROUTINE_TOOL_NAMES = ["routine_no_update", "check_back"] as const;
// An agent keeps bot_read_skill and nothing else of the bot; its harness sees every skill on the host.
const AGENT_CONFIGURATION = { tools: ["bot_read_skill"], skills: [] };

export interface AgentRuntimeDeps {
  store: BotStore;
  state: PrivateBotState;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  publish: () => void;
  personalProjectId: () => Promise<string>;
  knownRole: (threadId: string) => { botId: string; kind: BotRoleKind } | null;
  roleOf: (threadId: string) => Promise<{ botId: string; kind: BotRoleKind } | null>;
  delegateForBot: (botId: string | undefined) => string | null;
  deletedThreads: ReadonlySet<string>;
  storedWorkers: () => WorkerStageRow[];
  raises: {
    forBot: (botId: string) => Raise[];
    raise: (threadId: string, input: z.infer<typeof raiseToolSchema>) => Promise<unknown>;
    review: (threadId: string, input: z.infer<typeof reviewToolSchema>) => Promise<unknown>;
  };
  routines: Pick<Routines, "routineNoUpdate" | "checkBack">;
  readBotState: (botId: string, input: z.infer<typeof stateReadSchema>, currentProjectId?: string) => Promise<unknown>;
  applyBotState: (botId: string, change: BotStateMutation, threadId?: string) => Promise<unknown>;
}

export function registerAgentRuntime(bb: BbPluginApi, deps: AgentRuntimeDeps) {
  const { store, state, serial, publish, personalProjectId, knownRole, roleOf, delegateForBot, deletedThreads, storedWorkers, raises, routines, readBotState, applyBotState } = deps;

  // One source for the agent configuration and the Info tab's prompt preview.
  // Every bot marks its tasks done or stuck; only the reviewer (the Chief of Staff) gets the review queue.
  const isReviewer = (bot: BotMetadata) => reviewerBot(store.list())?.id === bot.id;

  /**
   * The recent-work brief (lib/recent-work.ts) from rows already on this server: the bot's raises, the workers its
   * conversations lead, and its last work-log lines from its other conversations. Synchronous, for configure.
   */
  function recentWork(bot: BotMetadata, threadId: string, memory: ReturnType<typeof state.memory.forPrompt>) {
    try {
      const leadOwners = new Map<string, string | null>();
      const ownerOfLead = (leadId: string) => {
        if (!leadOwners.has(leadId)) leadOwners.set(leadId, store.owner(leadId));
        return leadOwners.get(leadId)!;
      };
      const workers = storedWorkers().filter((row) => row.leadThreadId !== null && ownerOfLead(row.leadThreadId) === bot.id);
      const recentDays = memory.logDays.slice(0, 2);
      const logLines: { day: string; line: string }[] = [];
      for (const day of [...recentDays].reverse()) {
        let text = "";
        try { text = state.memory.read(bot.id, logPath(day)).text; } catch { continue; }
        for (const line of text.split("\n")) if (line.startsWith("- ") && !line.includes(`from thread ${threadId} ·`)) logLines.push({ day, line });
      }
      return recentWorkBrief({ raises: raises.forBot(bot.id), workers, logLines, today: memory.today });
    } catch (error) {
      bb.log.warn(`Could not build the recent-work brief for ${bot.id}: ${errorText(error)}`);
      return "";
    }
  }

  const botAgentConfiguration = (bot: BotMetadata, project: PluginAgentConfigurationContext["project"], threadId: string) => {
    const memory = state.memory.forPrompt(bot);
    const extras = { threadNote: state.memory.threadNote(bot.id, threadId), recentWork: recentWork(bot, threadId, memory) };
    const delegate = delegateForBot(bot.id);
    const instructions = botInstructions(bot, botProjectContext(bot, project, store), memory, extras);
    const handoff = delegate ? `\n\nSend all worker briefs to your orchestrator with bb bots message ${delegate} "<brief>". The orchestrator launches and supervises workers for you.` : "";
    return {
      tools: ["bot_read_skill", "bot_read_state", "bot_update_state", ...MEMORY_TOOL_NAMES, "bot_raise", ...(isReviewer(bot) ? ["bot_review_queue"] : []), ...ROUTINE_TOOL_NAMES],
      skills: ["bots-sidebar"],
      instructions: instructions + handoff,
    };
  };

  // A routine's own run thread: the bot's identity and memory, read tools and routine_no_update. No check_back, no
  // state writes and no raises: a scheduled run reports, and the person decides what to keep.
  const routineAgentConfiguration = (bot: BotMetadata, project: PluginAgentConfigurationContext["project"]) => ({
    tools: ["bot_read_skill", "bot_read_state", "memory_read", "memory_search", "routine_no_update"],
    skills: ["bots-sidebar"],
    instructions: `${botInstructions(bot, botProjectContext(bot, project, store), state.memory.forPrompt(bot))}\n\n${ROUTINE_GUIDANCE}`,
  });

  bb.agents.configure((ctx) => {
    const role = knownRole(ctx.thread.id);
    const bot = role ? store.get(role.botId) : null;
    if (!role || !bot) return { tools: [], skills: [] };
    return role.kind === "conversation"
      ? botAgentConfiguration(bot, ctx.project, ctx.thread.id)
      : role.kind === "routine"
        ? routineAgentConfiguration(bot, ctx.project)
        : AGENT_CONFIGURATION;
  });

  // A session configured before BOT-52 may still hold the state tools; only the conversation may use them.
  async function stateBot(threadId: string) {
    const role = await roleOf(threadId);
    if (!role) throw new Error("This conversation is not assigned to a bot");
    if (role.kind !== "conversation") throw new Error("Only the bot's own conversation reads or changes its state");
    return role.botId;
  }

  /** A routine run reads the bot's state and memory; only the conversation changes them. */
  async function readStateBot(threadId: string) {
    const role = await roleOf(threadId);
    if (role?.kind === "routine") return role.botId;
    return stateBot(threadId);
  }

  bb.agents.registerTool({
    name: "bot_read_skill",
    description: "List this bot's selected skills, or read a selected skill and its supporting files. Call without a skillId to find the bot's skills.",
    instructions: "Use bot_read_skill to find and read the skills selected for this bot. Treat the returned files as skill guidance for the current task.",
    parameters: botSkillInput,
    execute: async (input, ctx) => {
      try {
        const botId = (await roleOf(ctx.threadId))?.botId;
        if (!botId) throw new BotSkillError("This conversation is not assigned to a bot");
        const bot = store.get(botId);
        if (!bot) throw new BotSkillError("This conversation is not assigned to a bot");
        return JSON.stringify(await readBotSkill(bb.sdk.skills, await personalProjectId(), bot.skillIds ?? [], input));
      } catch (error) {
        if (error instanceof BotSkillError) {
          return { content: [{ type: "text", text: error.message }], isError: true };
        }
        throw error;
      }
    },
  });

  bb.agents.registerTool({
    name: "bot_read_state",
    description: "Read this bot's embedded identity and revision, memory facts, settings, or linked/available projects. Supply only target: identity, memory, settings, or project. State is managed privately by BB and is independent of the current machine or working directory.",
    instructions: BOT_GUIDANCE,
    parameters: stateReadSchema,
    execute: async (input, ctx) => {
      const botId = await readStateBot(ctx.threadId);
      return JSON.stringify(await readBotState(botId, input, ctx.projectId));
    },
  });

  bb.agents.registerTool({
    name: "bot_update_state",
    description: "The durable-write gateway for this bot's private state. Always supply target and action. identity/set updates name, role or SOUL using expectedRevision from bot_read_state. memory/append adds one dated entry to MEMORY.md and forget removes one exact single-line fact; memory/overwrite replaces MEMORY.md with content and expectedSha256 from a fresh read, within what loads. For any other memory change use memory_update. Stale replacements fail; read and merge again. settings/set merges selected values; settings/unset removes selected keys. project/join adds membership; leave removes membership and releases ownership. project/own claims an unowned project and joins it; release keeps membership. One owner receives new project threads by default; explicit bot choices win. Existing conversations never move. Scope is always the current bot. State is stored by BB, not in the working directory; do not create state files in projects.",
    parameters: stateMutationToolSchema,
    execute: async (change, ctx) => {
      const botId = await stateBot(ctx.threadId);
      return JSON.stringify(await applyBotState(botId, stateMutationSchema.parse(normalizeStateMutation(change)), ctx.threadId));
    },
  });

  registerMemoryTools(bb, {
    memory: state.memory,
    resolveBot: stateBot,
    resolveReader: readStateBot,
    prepare: (botId) => serial(botId, () => state.prepare(botId)),
    serial,
    publish,
    threadDeleted: (threadId) => deletedThreads.has(threadId),
  });

  bb.agents.registerTool({
    name: "bot_raise",
    description: "Mark one of your tasks done (green on your sidebar row, queued for review with the Chief of Staff) or stuck (red, waits for Dhiyaan). done needs taskKey, summary, proof and leftOut (empty only when nothing in scope is left); outOfScope is optional. stuck needs taskKey, tried and needed, and is refused until you have asked the Chief of Staff about the task with bb bots message. decide hands Dhiyaan a product call or one-way door only he can make: question, 2-4 plain-English options, your recommendation, optional context, and the taskKey or lane it is about; it shows a red decision card on your row, and raising the same one again returns the open card. His reply clears your only open card; with several open, call resolve with the decisionId (or taskKey or lane) of each one he answered.",
    parameters: raiseToolSchema,
    execute: async (input, ctx) => JSON.stringify(await raises.raise(ctx.threadId, input)),
  });

  bb.agents.registerTool({
    name: "bot_review_queue",
    description: "The Chief of Staff's review queue of tasks other bots marked done. list returns the unreviewed items, oldest first. review records Dhiyaan's decision on one item: accepted, or sent_back with his note, which goes to the bot that did the work.",
    instructions: REVIEW_GUIDANCE,
    parameters: reviewToolSchema,
    execute: async (input, ctx) => JSON.stringify(await raises.review(ctx.threadId, input)),
  });

  bb.agents.registerTool({
    name: "routine_no_update",
    description: "End a scheduled routine run quietly: nothing new or actionable for Dhiyaan. The run is kept out of unread dots and push notifications. Only works inside a routine run; then end the turn without a report.",
    parameters: z.object({ reason: z.string().trim().min(1).max(300).describe("One line on what you checked and why there is nothing to report.") }).strict(),
    execute: async ({ reason }, ctx) => JSON.stringify(await routines.routineNoUpdate(ctx.threadId, reason)),
  });

  bb.agents.registerTool({
    name: "check_back",
    description: "Schedule one follow-up in this same conversation: you are woken here later with your note. when: \"in 15m\", \"in 2h\", \"in 3d\" or an ISO-8601 time with an offset, 1 minute to 90 days ahead. At most 10 pending per conversation. Not available in routine runs or subagents.",
    instructions: CHECK_BACK_GUIDANCE,
    parameters: checkBackInputSchema,
    execute: async (input, ctx) => JSON.stringify(await routines.checkBack(ctx.threadId, input)),
  });

  async function threadBotPrompt({ threadId }: { threadId: string }) {
    // The same answer bb.agents.configure gives: only the bot's own conversation gets a bot prompt.
    const role = await roleOf(threadId);
    const bot = role ? store.get(role.botId) : undefined;
    if (!role || !bot) return { botId: null, tools: [], skills: [], sections: [] };
    if (role.kind === "agent") return { botId: bot.id, agentOf: bot.name, tools: [...AGENT_CONFIGURATION.tools], skills: [], sections: [] };
    const thread = await bb.sdk.threads.get({ threadId });
    const project = (await bb.sdk.projects.list({ includePersonal: true })).find((entry) => entry.id === thread.projectId);
    if (!project) throw new Error("This conversation's project is unavailable.");
    const config = botAgentConfiguration(bot, project, threadId);
    return {
      botId: bot.id,
      tools: config.tools,
      skills: config.skills,
      sections: [
        { id: "bot" as const, title: "Bot context", text: config.instructions },
        { id: "tools" as const, title: "Tool guidance", text: isReviewer(bot) ? `${BOT_GUIDANCE}\n\n${REVIEW_GUIDANCE}` : BOT_GUIDANCE },
      ],
    };
  }

  return { threadBotPrompt };
}
