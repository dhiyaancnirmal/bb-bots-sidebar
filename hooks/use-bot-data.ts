import { useCallback, useMemo } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, rpcContract } from "../contract";
import { EMPTY_PAUSE } from "../lib/pause-view";
import { liveValue, useLive } from "./use-live";

/** One read of the plugin's bot list, kept fresh by realtime events and reconnects. A failed read keeps the last list. */
export function useBotData() {
  const rpc = useRpc<typeof rpcContract>();
  const { live, refresh } = useLive(useCallback(() => rpc.call("bots_list"), [rpc]));
  const list = liveValue(live);
  return useMemo(() => ({
    rpc, refresh, live,
    bots: list?.bots ?? [],
    hosts: list?.hosts ?? [],
    sections: list?.sections ?? [],
    projects: list?.projects ?? [],
    threadBindings: list?.threadBindings ?? [],
    warnings: list?.warnings ?? [],
    personalProjectId: list?.personalProjectId ?? null,
    projectOwners: list?.projectOwners ?? [],
    completions: new Map((list?.completions ?? []).map(({ threadId, completedAt }) => [threadId, completedAt])),
    detachedThreadIds: new Set(list?.detachedThreadIds ?? []),
    visibleSubagentIds: new Set(list?.visibleSubagentIds ?? []),
    harnessLinks: list?.harnessLinks ?? [],
    segmentsSince: list?.segmentsSince,
    lateBoundThreadIds: list?.lateBoundThreadIds ?? [],
    raiseCounts: new Map((list?.raiseCounts ?? []).map((entry) => [entry.botId, entry])),
    agentLeads: new Map((list?.agentLeads ?? []).map(({ threadId, botId }) => [threadId, botId])),
    pause: list?.pause ?? EMPTY_PAUSE,
    pinnedBotIds: list?.pinnedBotIds ?? [],
  }), [rpc, refresh, live, list]);
}
export type BotData = ReturnType<typeof useBotData>;

/**
 * A bot read fresh before a dialog seeds from it: `bot_prepare` (private state and hashes), then the list
 * (project roles), keeping whichever copy is newer. `check` vets the prepared copy before the list is read.
 */
export async function freshBot({ rpc, refresh }: Pick<BotData, "rpc" | "refresh">, botId: string, check: (prepared: BotMetadata) => void = () => undefined) {
  const prepared = await rpc.call("bot_prepare", { botId });
  check(prepared);
  const snapshot = await refresh();
  if (!snapshot) throw new Error("Could not read current project roles. Try again.");
  const current = snapshot.bots.find((entry) => entry.id === botId);
  if (!current) throw new Error("Bot no longer exists.");
  return { bot: current.updatedAt >= prepared.updatedAt ? current : prepared, snapshot };
}
