import { useCallback, useRef } from "react";
import type { NewThreadRequest, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import type { ConversationTarget } from "../components/conversation-dialog";
import { allowsConversationProject } from "../lib/bot-start";
import { ownedConversationProjectId, projectLaunchEnvironment, worktreeLaunchEnvironment } from "../lib/worktree-launch";
import { freshBot, type BotData } from "./use-bot-data";

/**
 * Where a new conversation with a bot starts, and how it is created, so the same bot gets the same
 * project, machine and binding wherever the chat is started.
 */
export function useStartConversation(data: BotData, firstOf: (bot: BotMetadata) => PluginSidebarThread | undefined) {
  const { rpc, refresh, bots, projects, personalProjectId } = data;
  const preparing = useRef(false);

  const prepare = useCallback(async (bot: BotMetadata): Promise<ConversationTarget> => {
    if (preparing.current) throw new Error("A conversation is already being prepared.");
    preparing.current = true;
    try {
      // Refresh ownership at the action boundary, then keep the seed stable.
      const { bot: prepared, snapshot } = await freshBot({ rpc, refresh }, bot.id);
      if (!prepared.stateReady) throw new Error("The bot’s private state could not be prepared. Try again.");
      const ownedProjectId = ownedConversationProjectId({ bot: prepared, projects: snapshot.projects, owners: snapshot.projectOwners ?? [], personalProjectId: snapshot.personalProjectId, main: firstOf(prepared) ?? null });
      if (ownedProjectId !== null && ownedProjectId !== "") {
        const worktree = prepared.launchPreset?.workspace === "worktree";
        return { bot: prepared, kind: worktree ? "worktree" : "project", projectId: ownedProjectId, environment: worktree ? worktreeLaunchEnvironment(prepared.hostId) : projectLaunchEnvironment(prepared.hostId) };
      }
      if (snapshot.personalProjectId === "") throw new Error("BB’s personal project is not available. Refresh and try again.");
      return { bot: prepared, kind: "bot", projectId: snapshot.personalProjectId, environment: { type: "host", hostId: prepared.hostId, workspace: { type: "personal" } } };
    } finally { preparing.current = false; }
  }, [rpc, refresh, firstOf]);

  const create = useCallback(async (target: ConversationTarget, request: NewThreadRequest): Promise<string> => {
    const bot = bots.find((entry) => entry.id === target.bot.id);
    if (!bot) throw new Error("This bot is no longer available.");
    if (!allowsConversationProject(request.projectId, bot, personalProjectId, projects)) throw new Error("Choose no project or an available work project.");
    const { threadId } = await rpc.call("conversation_create", { botId: bot.id, request, makeMain: false });
    void refresh();
    return threadId;
  }, [rpc, refresh, bots, projects, personalProjectId]);

  return { prepare, create };
}
