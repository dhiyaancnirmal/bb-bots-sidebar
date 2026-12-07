import { useCallback, useRef } from "react";
import type { NewThreadRequest, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import type { ConversationTarget } from "../components/conversation-dialog";
import { allowsConversationProject } from "../lib/bot-start";
import { conversationSeedProjectId, projectLaunchEnvironment, projectLaunchHostId, worktreeLaunchEnvironment } from "../lib/worktree-launch";
import type { useBotData } from "./use-bot-data";

type BotData = ReturnType<typeof useBotData>;

/**
 * Where a new conversation with a bot starts, and how it is created. Both the
 * sidebar's "+" and the bot page's composer go through here, so the same bot
 * gets the same project, machine and binding wherever the chat is started.
 */
export function useStartConversation(data: BotData, firstOf: (bot: BotMetadata) => PluginSidebarThread | undefined) {
  const { rpc, refresh, bots, projects, personalProjectId } = data;
  const preparing = useRef(false);

  /** `preferredProjectId`: the project group the bot was clicked in, which wins when the bot may use it. */
  const prepare = useCallback(async (bot: BotMetadata, options: { preferredProjectId?: string | null } = {}): Promise<ConversationTarget> => {
    if (preparing.current) throw new Error("A conversation is already being prepared.");
    preparing.current = true;
    try {
      let prepared = await rpc.call("bot_prepare", { botId: bot.id });
      // Refresh ownership at the action boundary, then keep the seed stable.
      const snapshot = await refresh();
      if (!snapshot) throw new Error("Could not read current project roles. Try again.");
      const current = snapshot.bots.find((entry) => entry.id === bot.id);
      if (!current) throw new Error("Bot no longer exists.");
      if (current.updatedAt >= prepared.updatedAt) prepared = current;
      if (!prepared.stateReady) throw new Error("The bot’s private state could not be prepared. Try again.");
      const projectId = conversationSeedProjectId({ bot: prepared, projects: snapshot.projects, owners: snapshot.projectOwners ?? [], personalProjectId: snapshot.personalProjectId, main: firstOf(prepared), preferredProjectId: options.preferredProjectId });
      if (projectId) {
        const worktree = prepared.launchPreset?.workspace === "worktree";
        const hostId = projectLaunchHostId(snapshot.projects.find((project) => project.id === projectId), prepared.hostId, snapshot.hosts);
        return { bot: prepared, kind: worktree ? "worktree" : "project", projectId, environment: worktree ? worktreeLaunchEnvironment(hostId) : projectLaunchEnvironment(hostId), makeMain: false };
      }
      if (!snapshot.personalProjectId) throw new Error("BB’s personal project is not available. Refresh and try again.");
      return { bot: prepared, kind: "bot", projectId: snapshot.personalProjectId, environment: { type: "host", hostId: prepared.hostId, workspace: { type: "personal" } }, makeMain: false };
    } finally { preparing.current = false; }
  }, [rpc, refresh, firstOf]);

  const create = useCallback(async (target: ConversationTarget, request: NewThreadRequest): Promise<string> => {
    const bot = bots.find((entry) => entry.id === target.bot.id);
    if (!bot) throw new Error("This bot is no longer available.");
    if (!allowsConversationProject(request.projectId, bot, personalProjectId, projects)) throw new Error("Choose no project or an available work project.");
    const { threadId } = target.kind === "fork"
      ? await rpc.call("conversation_fork", { botId: bot.id, sourceThreadId: target.sourceThreadId!, request })
      : await rpc.call("conversation_create", { botId: bot.id, request, makeMain: target.makeMain });
    void refresh();
    return threadId;
  }, [rpc, refresh, bots, projects, personalProjectId]);

  return { prepare, create };
}
