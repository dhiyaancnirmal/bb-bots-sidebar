import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BotMetadata } from "../contract";
import { conversationRoots, orderConversations } from "./conversation-order";

type LiveThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
export type KnownThreadMap = ReadonlyMap<string, Pick<LiveThread, "id" | "sourceThreadId">>;
export type OwnerResolver = (id: string, persist: boolean, known?: KnownThreadMap) => Promise<string | null>;

/** List every visible, unarchived, undeleted thread once (paged). */
export async function listVisibleLiveThreads(bb: BbPluginApi): Promise<LiveThread[]> {
  const visible: LiveThread[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await bb.sdk.threads.list({ archived: false, offset, limit: 100 });
    for (const row of page) {
      if (!row.archivedAt && !row.deletedAt && row.visibility !== "hidden") visible.push(row);
    }
    if (page.length < 100) break;
  }
  return visible;
}

export async function listBotConversations(bb: BbPluginApi, bot: BotMetadata, resolveOwner: OwnerResolver) {
  const visible = await listVisibleLiveThreads(bb);
  const byId = new Map(visible.map((row) => [row.id, row]));
  const rows: LiveThread[] = [];
  for (const row of visible) {
    if (await resolveOwner(row.id, false, byId) === bot.id) rows.push(row);
  }
  const ordered = orderConversations(rows, bot.threadOrder);
  return { rows: ordered, roots: conversationRoots(ordered) };
}
