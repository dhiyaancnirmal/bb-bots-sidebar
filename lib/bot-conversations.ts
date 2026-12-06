import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotMetadata } from "../contract";
import { conversationRoots, orderConversations } from "./conversation-order";
import { allThreads, type SdkThread } from "./kernel";

export async function listBotConversations(bb: BbPluginApi, bot: BotMetadata, resolveOwner: (id: string, persist: boolean) => Promise<string | null>) {
  const rows: SdkThread[] = [];
  for (const row of await allThreads(bb, { archived: false })) {
    if ((row.archivedAt ?? 0) === 0 && (row.deletedAt ?? 0) === 0 && row.visibility !== "hidden" && await resolveOwner(row.id, false) === bot.id) rows.push(row);
  }
  const ordered = orderConversations(rows, bot.threadOrder);
  return { rows: ordered, roots: conversationRoots(ordered) };
}
