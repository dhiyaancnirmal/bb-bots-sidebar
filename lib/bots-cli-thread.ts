// `bb bots thread new` and `bb bots thread attach` handlers.
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import type { BotMetadata } from "../contract";
import type { BotStore } from "./bot-store";
import { errorText, isNotFound } from "./boundary";
import { frameBotMessageParts, printable, recipient, THREAD_ID, type Sender, type ThreadOptions } from "./bots-cli-parse";
import { launchComposerSeeds } from "./launch-preset";
import { conversationSeedProjectId, projectHostIds, projectLaunchEnvironment, projectLaunchHostId } from "./worktree-launch";

type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
/** What a new bot conversation is started with: a thread spawn with its first message as input. */
export type ConversationRequest = Omit<SpawnArgs, "input" | "prompt"> & { input: NonNullable<SpawnArgs["input"]> };

/** The server's own paths for bot conversations: the ones conversation_create, conversation_set_bot and main_set use. */
export interface ThreadCliAccess {
  prepare: (botId: string) => Promise<BotMetadata>;
  personalProjectId: () => Promise<string>;
  /** The bot's live conversation: the newest segment of its chain, as every reader resolves it. */
  mainConversation: (botId: string) => Promise<string | null>;
  create: (botId: string, request: ConversationRequest, options: { makeMain: boolean; userWords: boolean }) => Promise<{ threadId: string }>;
  /** `keepOtherBots` refuses, atomically, a thread another bot holds (bound to it or a background thread under it). */
  setBot: (threadId: string, botId: string, options: { keepOtherBots: boolean }) => Promise<{ threadIds: string[]; from: string | null }>;
  /** `justBound`: the attach just bound or moved the thread to this bot. */
  setMain: (botId: string, threadId: string, options?: { justBound?: boolean }) => Promise<void>;
  /** Server-side delegation guard: returns orchestrator bot ID when `threadId` may not start threads directly. */
  delegateForThread?: (threadId: string) => Promise<string | null>;
}

const PROMPT_MAX_CHARS = 100_000;
const PROMPT_FILE_MAX_BYTES = 400_000;

export function createThreadCliHandlers(
  bb: BbPluginApi,
  store: BotStore,
  resolveSender: (ctx: PluginCliContext) => Promise<Sender>,
) {
  /**
   * --prompt-file, read on the calling thread's machine, relative to its folder. Without a calling thread the
   * caller's machine is unknown (the CLI may run anywhere), and when its machine cannot be found it fails
   * closed: never a read of the same path on another machine.
   */
  async function readPromptFile(path: string, ctx: PluginCliContext) {
    const inline = "Pass the text instead: --prompt \"$(cat <file>)\".";
    if (path.includes("\0")) throw new Error("Invalid --prompt-file path.");
    if (path === "-") throw new Error(`bb does not pass stdin to plugin commands. ${inline}`);
    if (!ctx.threadId) throw new Error(`--prompt-file works from an agent's thread, where its machine is known; from a terminal it is not. ${inline}`);
    const absolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
    if (!absolute && !ctx.cwd) throw new Error("Give --prompt-file an absolute path.");
    const full = absolute ? path : `${ctx.cwd!.replace(/[\\/]+$/, "")}/${path}`;
    const caller = await bb.sdk.threads.get({ threadId: ctx.threadId }).catch(() => null);
    const environment = caller?.environmentId ? await bb.sdk.environments.get({ environmentId: caller.environmentId }).catch(() => null) : null;
    if (!environment || environment.hostLifecycle !== "active") throw new Error(`Could not find the machine this thread runs on, so --prompt-file was not read. ${inline}`);
    let file: Awaited<ReturnType<typeof bb.sdk.files.read>>;
    try { file = await bb.sdk.files.read({ path: full, hostId: environment.hostId, ...(ctx.signal ? { signal: ctx.signal } : {}) }); }
    catch (error) { throw new Error(`Could not read ${full}: ${errorText(error)}`); }
    if (file.sizeBytes > PROMPT_FILE_MAX_BYTES) throw new Error(`${full} is ${file.sizeBytes} bytes; --prompt-file takes at most ${PROMPT_FILE_MAX_BYTES}.`);
    return file.contentEncoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : file.content;
  }

  /** The calling thread and every thread above it (parents and fork sources); moving any of them moves the caller. */
  async function callerLineage(threadId: string) {
    const lineage = new Set<string>();
    const queue = [threadId];
    while (queue.length && lineage.size < 64) {
      const id = queue.shift()!;
      if (lineage.has(id)) continue;
      lineage.add(id);
      const thread = await bb.sdk.threads.get({ threadId: id }).catch(() => null);
      if (!thread) { if (id === threadId) throw new Error("Could not read the calling thread."); continue; }
      for (const above of [thread.parentThreadId, thread.sourceThreadId]) if (above) queue.push(above);
    }
    return lineage;
  }

  async function threadNew(options: ThreadOptions, access: ThreadCliAccess, ctx: PluginCliContext) {
    if (ctx.threadId && access.delegateForThread) {
      const delegate = await access.delegateForThread(ctx.threadId);
      if (delegate) {
        throw new Error(`This bot delegates worker launches. Send the work with bb bots message ${delegate} "<brief>".`);
      }
    }
    const bot = await access.prepare(recipient(store.list(), options.positional[0]!).id);
    if (!bot.stateReady) throw new Error("The bot's private state could not be prepared. Try again.");
    ctx.signal?.throwIfAborted();
    const [allProjects, hosts, personalId] = await Promise.all([bb.sdk.projects.list({ includePersonal: true }), bb.sdk.hosts.list(), access.personalProjectId()]);
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId).filter(Boolean));
    const work = allProjects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name, hostIds: projectHostIds(project.sources) }));
    const personal = allProjects.find((project) => project.id === personalId);

    // The project: --project, else the sidebar's rule (owned, then joined, its main conversation's first), else Personal.
    let projectId: string;
    if (options.project !== undefined) {
      const choices = [...work, ...(personal ? [{ id: personal.id, name: personal.name }] : [])];
      const named = choices.filter((project) => project.name === options.project);
      const chosen = choices.find((project) => project.id === options.project) ?? (named.length > 1 ? (() => { throw new Error("Several projects have that name. Use the project ID."); })() : named[0]);
      if (!chosen) throw new Error("Project not found. Pass a work project's ID or exact name, or the personal project's.");
      projectId = chosen.id;
    } else {
      const mainId = await access.mainConversation(bot.id).catch(() => null);
      const main = mainId ? await bb.sdk.threads.get({ threadId: mainId }).catch(() => null) : null;
      projectId = conversationSeedProjectId({ bot, projects: work, owners: store.projectOwners(), personalProjectId: personalId, main: main ? { projectId: main.projectId } : null }) ?? personalId;
    }
    const isPersonal = projectId === personalId;
    const worktree = options.worktree || (!isPersonal && bot.launchPreset?.workspace === "worktree");
    if (worktree && isPersonal) throw new Error("A worktree needs a work project. Pass --project, or link one to the bot.");
    if (options.baseBranch !== undefined && !worktree) throw new Error("--base-branch goes with a worktree. Add --worktree.");

    // The machine: --machine, else the bot's when the project has a checkout there, else one that has it.
    let hostId: string;
    if (options.machine !== undefined) {
      const named = hosts.filter((host) => host.name === options.machine);
      const host = hosts.find((entry) => entry.id === options.machine) ?? (named.length > 1 ? (() => { throw new Error("Several machines have that name. Use the machine ID."); })() : named[0]);
      if (!host) throw new Error("Machine not found. Pass an enrolled machine's ID or exact name (bb machine list).");
      hostId = host.id;
    } else {
      hostId = isPersonal ? bot.hostId : projectLaunchHostId(work.find((project) => project.id === projectId), bot.hostId, hosts.map((host) => ({ id: host.id, connected: host.status === "connected" })));
    }
    const environment: ConversationRequest["environment"] = isPersonal
      ? { type: "host", hostId, workspace: { type: "personal" } }
      : worktree
        ? { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: options.baseBranch ? { kind: "named", name: options.baseBranch } : { kind: "default" } } }
        : projectLaunchEnvironment(hostId);

    // The model: the flags, else the bot's saved preset as the sidebar's composer seeds it, else BB's defaults.
    const seeds = launchComposerSeeds(bot.launchPreset, bot.preferSwitchableProvider === true);
    const sameProvider = options.provider === undefined || options.provider === seeds.defaultProviderId;
    const providerId = options.provider ?? seeds.defaultProviderId;
    const model = options.model ?? (sameProvider ? seeds.defaultModel : undefined);
    const reasoningLevel = options.reasoningLevel ?? (sameProvider ? seeds.defaultReasoningLevel : undefined);
    const serviceTier = sameProvider && options.model === undefined ? seeds.defaultServiceTier : undefined;
    const permissionMode = sameProvider ? seeds.defaultPermissionMode : undefined;

    const text = options.prompt ?? (options.promptFile !== undefined ? await readPromptFile(options.promptFile, ctx) : bot.launchPreset?.initialPrompt);
    const prompt = text?.trim();
    if (!prompt) throw new Error("Give the new conversation its first message with --prompt or --prompt-file. BB starts a turn with every new thread.");
    if (prompt.length > PROMPT_MAX_CHARS) throw new Error(`The first message must be at most ${PROMPT_MAX_CHARS} characters.`);
    ctx.signal?.throwIfAborted();
    // An agent's first message is that agent's: framed "From <sender>" with a reply address, and never marked as
    // Dhiyaan's words. BB cannot draw a sender row on a top-level start (startedOnBehalfOf needs a parent, and a
    // parent would make the thread the bot's agent, not its conversation), so the framing carries it.
    const sender = await resolveSender(ctx);
    const parts = sender ? frameBotMessageParts(sender, prompt) : null;
    const request: ConversationRequest = {
      projectId, environment,
      ...(options.title ? { title: options.title } : {}),
      ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(serviceTier ? { serviceTier } : {}), ...(permissionMode ? { permissionMode } : {}),
      input: parts
        ? [{ type: "text", text: parts.visible, mentions: [] }, { type: "text", text: parts.agentOnly, mentions: [], visibility: "agent-only" }]
        : [{ type: "text", text: prompt, mentions: [] }],
    };
    const { threadId } = await access.create(bot.id, request, { makeMain: !options.noMain, userWords: !sender });
    // What every reader resolves now (list, segments, the sidebar, bb bots message), not what was asked for.
    const main = await access.mainConversation(bot.id).catch(() => null) === threadId;
    const projectName = isPersonal ? "Personal" : work.find((project) => project.id === projectId)?.name ?? projectId;
    const hostName = hosts.find((host) => host.id === hostId)?.name ?? hostId;
    const value = { botId: bot.id, threadId, projectId, hostId, workspace: isPersonal ? "personal" : worktree ? "worktree" : "checkout", main, ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(reasoningLevel ? { reasoningLevel } : {}) };
    return {
      exitCode: 0,
      stdout: options.json ? JSON.stringify(value) : [
        `Started ${printable(bot.name)} (${bot.id}) in thread ${threadId}: ${printable(projectName)} on ${printable(hostName)}${worktree ? ", new worktree" : ""}${model ? `, ${printable(model)}` : ""}.`,
        main ? "Recorded as the bot's main thread." : "The bot's main thread is unchanged.",
        `Message it: bb bots message ${bot.id} "<message>" --thread ${threadId}. Follow it: bb thread log ${threadId}`,
      ].join("\n"),
    };
  }

  async function threadAttach(options: ThreadOptions, access: ThreadCliAccess, ctx: PluginCliContext) {
    const bot = recipient(store.list(), options.positional[0]!);
    const threadId = options.positional[1]!;
    if (!THREAD_ID.test(threadId)) throw new Error("Give a thread ID (thr_…). Use bb thread list for IDs.");
    ctx.signal?.throwIfAborted();
    const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
      if (isNotFound(error)) throw new Error(`Thread ${threadId} was not found.`);
      throw error;
    });
    if (thread.archivedAt || thread.deletedAt) throw new Error("That thread is archived or deleted. Restore it before attaching it.");
    // A thread binding itself (or a thread above it) to a bot would take that bot's private memory with it.
    // --force does not override this; Dhiyaan can do it from the thread header or a terminal.
    if (ctx.threadId && (await callerLineage(ctx.threadId)).has(threadId)) {
      throw new Error("A thread cannot attach itself, or a thread above it, to a bot. Dhiyaan can do that from the thread header or a terminal.");
    }
    const { threadIds, from } = await access.setBot(threadId, bot.id, { keepOtherBots: !options.force });
    if (!options.noMain) await access.setMain(bot.id, threadId, { justBound: from !== bot.id });
    const main = await access.mainConversation(bot.id).catch(() => null) === threadId;
    const value = { botId: bot.id, threadId, attached: from !== bot.id, movedFrom: from && from !== bot.id ? from : null, threadIds, main };
    const what = from === bot.id ? `Thread ${threadId} already belongs to ${printable(bot.name)} (${bot.id}).`
      : `Attached thread ${threadId} to ${printable(bot.name)} (${bot.id})${from ? `, moved from ${printable(store.get(from)?.name ?? from)}` : ""}${threadIds.length > 1 ? ` with ${threadIds.length - 1} thread${threadIds.length === 2 ? "" : "s"} below it` : ""}.`;
    return { exitCode: 0, stdout: options.json ? JSON.stringify(value) : `${what}\n${main ? "Recorded as the bot's main thread." : "The bot's main thread is unchanged."}` };
  }

  return { threadNew, threadAttach };
}
