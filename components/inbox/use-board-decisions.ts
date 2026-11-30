import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../contract";
import type { BoardChannel, BoardDecision, BoardResolveDecisionInput, BoardTask } from "../../lib/swarm-board-schema";

const BOARD_DECISION_POLL_MS = 12000;

type ResolveResult = { decision: BoardDecision; task: BoardTask | null };

function mergeDecisions(pending: readonly BoardDecision[], overrides: ReadonlyMap<string, BoardDecision>): BoardDecision[] {
  const byId = new Map<string, BoardDecision>();
  for (const decision of pending) byId.set(decision.id, decision);
  for (const [id, decision] of overrides) if (!byId.has(id)) byId.set(id, decision);
  return [...byId.values()].sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || a.id.localeCompare(b.id));
}

export function useBoardDecisions() {
  const rpc = useRpc<typeof rpcContract>();
  const [decisions, setDecisions] = useState<BoardDecision[]>([]);
  const [channels, setChannels] = useState<BoardChannel[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const overrides = useRef(new Map<string, BoardDecision>());
  const connectionState = useRealtimeConnectionState();
  const previousConnection = useRef(connectionState);

  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    try {
      const channelResult = await rpc.call("board_channel_list", { includeArchived: false, limit: 200 });
      const liveChannels = channelResult.channels.filter((channel) => !channel.archivedAt);
      const reads = await Promise.all(liveChannels.map(async (channel) => {
        try {
          const page = await rpc.call("board_read", { channelId: channel.id, limit: 100 });
          return { decisions: page.decisions, error: null as string | null };
        } catch (cause) {
          return { decisions: [] as BoardDecision[], error: cause instanceof Error ? cause.message : String(cause) };
        }
      }));
      if (current !== sequence.current) return;
      setChannels(liveChannels);
      setDecisions(mergeDecisions(reads.flatMap((read) => read.decisions), overrides.current));
      setLoaded(true);
      setError(reads.map((read) => read.error).find(Boolean) ?? null);
    } catch (cause) {
      if (current !== sequence.current) return;
      setLoaded(true);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
    return () => { sequence.current += 1; };
  }, [refresh]);

  useEffect(() => {
    if (connectionState === "connected" && previousConnection.current !== "connected") void refresh();
    previousConnection.current = connectionState;
  }, [connectionState, refresh]);

  useRealtime("project-bots-changed", refresh);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const timer = window.setInterval(() => { void refresh(); }, BOARD_DECISION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const remember = useCallback((decision: BoardDecision) => {
    if (decision.status !== "pending") overrides.current.set(decision.id, decision);
    setDecisions((current) => {
      const rest = current.filter((entry) => entry.id !== decision.id);
      return mergeDecisions(decision.status === "pending" ? [decision, ...rest] : rest, overrides.current);
    });
  }, []);

  const resolve = useCallback(async (input: BoardResolveDecisionInput): Promise<ResolveResult> => {
    const result = await rpc.call("board_resolve_decision", input);
    remember(result.decision);
    return result;
  }, [remember, rpc]);

  return { rpc, decisions, channels, loaded, error, refresh, resolve, remember };
}
