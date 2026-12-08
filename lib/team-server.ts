// Wave 5 Team panel backend handlers (team board hydration and conflict-checked team files).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import type { BotStore } from "./bot-store";
import { redactSecretsInText } from "./memory/redact";
import type { Raise } from "./raises";
import { teamBoard } from "./team-board";
import { createTeamFiles, TeamFilesError } from "./team-files";
import type { WorkerStageRow } from "./worker-board-schemas";

const TEAM_CHANGED = "team-files-changed";

export interface TeamServerDeps {
  store: BotStore;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  storedWorkers: () => WorkerStageRow[];
  allRaises: () => Raise[];
}

export function createTeamServer(bb: BbPluginApi, deps: TeamServerDeps) {
  const { store, serial, storedWorkers, allRaises } = deps;
  const teamFiles = createTeamFiles(store.databasePath);

  /** A team-files operation; a stale hash returns the file as it is now (or null when it is gone) instead of failing. */
  function teamSave(path: string, write: () => z.infer<typeof rpcContract.team_files_read.output>) {
    try {
      const file = write();
      bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() });
      return { status: "saved" as const, file };
    } catch (error) {
      if (!(error instanceof TeamFilesError) || error.code !== "conflict") throw error;
      let file: z.infer<typeof rpcContract.team_files_read.output> | null = null;
      try { file = teamFiles.read(path); } catch { /* gone */ }
      return { status: "conflict" as const, file };
    }
  }

  return {
    team_board: async () => {
      const leadOwners = new Map<string, string | null>();
      const leadBot = (threadId: string) => {
        if (!leadOwners.has(threadId)) leadOwners.set(threadId, store.owner(threadId));
        return leadOwners.get(threadId)!;
      };
      const board = teamBoard({ workers: storedWorkers(), raises: allRaises(), leadBot, now: Date.now() });
      // A deleted thread leaves the board; one BB cannot read just now stays, but not as a link.
      const uniqueIds = [...new Set(board.items.map((item) => item.threadId))];
      type ThreadEntry = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number] | "gone" | null;
      const threads = new Map<string, ThreadEntry>();
      for (let offset = 0; offset < uniqueIds.length; offset += 200) {
        const batch = uniqueIds.slice(offset, offset + 200);
        try {
          const [live, archived] = await Promise.all([
            bb.sdk.threads.list({ threadIds: batch, archived: false, includeHidden: true, limit: 200 }),
            bb.sdk.threads.list({ threadIds: batch, archived: true, includeHidden: true, limit: 200 }),
          ]);
          for (const thread of [...live, ...archived]) threads.set(thread.id, thread);
          for (const threadId of batch) if (!threads.has(threadId)) threads.set(threadId, "gone");
        } catch {
          for (const threadId of batch) if (!threads.has(threadId)) threads.set(threadId, null);
        }
      }
      const botNames = new Map(store.list().map((bot) => [bot.id, bot.name]));
      const items = board.items.flatMap((item) => {
        const thread = threads.get(item.threadId);
        if (thread === "gone" || (thread && thread.deletedAt !== null)) return [];
        return [{ ...item, botName: item.botId ? botNames.get(item.botId) ?? null : null, title: thread ? thread.title || thread.titleFallback || null : null, available: thread !== null && thread !== undefined }];
      });
      // Rows of a deleted thread leave after the cap was applied; a group left empty has nothing more to show.
      const hidden = Object.fromEntries(Object.entries(board.hidden).filter(([status]) => items.some((item) => item.status === status)));
      return { items, hidden };
    },
    team_files_list: async ({ path }: { path: string }) => teamFiles.list(path),
    team_files_read: async ({ path }: { path: string }) => teamFiles.read(path),
    team_files_write: ({ path, text, expectedHash }: { path: string; text: string; expectedHash: string | null }) =>
      serial("team-files", async () => teamSave(path, () => teamFiles.write(path, redactSecretsInText(text), expectedHash))),
    team_files_mkdir: ({ path }: { path: string }) =>
      serial("team-files", async () => { const made = teamFiles.mkdir(path); bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() }); return made; }),
    team_files_delete: ({ path, expectedKind, expectedHash }: { path: string; expectedKind: "file" | "folder"; expectedHash: string | null }) =>
      serial("team-files", async () => { const result = teamFiles.remove(path, expectedKind, expectedHash); if (result.removed) bb.realtime.publish(TEAM_CHANGED, { updatedAt: Date.now() }); return result; }),
  };
}
