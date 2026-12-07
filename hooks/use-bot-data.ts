import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, BotSection, HarnessLink, PauseState, ProjectOwner, RaiseCount, rpcContract } from "../contract";
import { EMPTY_PAUSE } from "../lib/pause-view";

export type HostOption = { id: string; name: string; connected: boolean };
export type ProjectOption = { id: string; name: string; hostIds?: string[] };

/** One read of the plugin's bot list, kept fresh by realtime events and reconnects. */
export function useBotData() {
  const rpc = useRpc<typeof rpcContract>();
  const [bots, setBots] = useState<BotMetadata[]>([]);
  const [hosts, setHosts] = useState<HostOption[]>([]);
  const [sections, setSections] = useState<BotSection[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [threadBindings, setThreadBindings] = useState<Array<{ threadId: string; botId: string }>>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [personalProjectId, setPersonalProjectId] = useState<string | null>(null);
  const [projectOwners, setProjectOwners] = useState<ProjectOwner[]>([]);
  const [completions, setCompletions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [detachedThreadIds, setDetachedThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [visibleSubagentIds, setVisibleSubagentIds] = useState<ReadonlySet<string>>(() => new Set());
  const [harnessLinks, setHarnessLinks] = useState<HarnessLink[]>([]);
  const [segmentsSince, setSegmentsSince] = useState<number | undefined>(undefined);
  const [lateBoundThreadIds, setLateBoundThreadIds] = useState<string[]>([]);
  const [raiseCounts, setRaiseCounts] = useState<ReadonlyMap<string, RaiseCount>>(() => new Map());
  const [agentLeads, setAgentLeads] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [pause, setPause] = useState<PauseState>(EMPTY_PAUSE);
  const [pinnedBotIds, setPinnedBotIds] = useState<readonly string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshSequence = useRef(0);
  const connectionState = useRealtimeConnectionState();
  const previousConnection = useRef(connectionState);
  const refresh = useCallback(() => {
    const sequence = ++refreshSequence.current;
    return rpc.call("bots_list").then(
      (result) => {
        if (sequence !== refreshSequence.current) return result;
        setBots(result.bots);
        setHosts(result.hosts);
        setSections(result.sections);
        setProjects(result.projects);
        setThreadBindings(result.threadBindings);
        setWarnings(result.warnings);
        setPersonalProjectId(result.personalProjectId);
        setProjectOwners(result.projectOwners ?? []);
        setCompletions(new Map((result.completions ?? []).map(({ threadId, completedAt }) => [threadId, completedAt])));
        setDetachedThreadIds(new Set(result.detachedThreadIds ?? []));
        setVisibleSubagentIds(new Set(result.visibleSubagentIds ?? []));
        setHarnessLinks(result.harnessLinks ?? []);
        setSegmentsSince(result.segmentsSince);
        setLateBoundThreadIds(result.lateBoundThreadIds ?? []);
        setRaiseCounts(new Map((result.raiseCounts ?? []).map((entry) => [entry.botId, entry])));
        setAgentLeads(new Map((result.agentLeads ?? []).map(({ threadId, botId }) => [threadId, botId])));
        setPause(result.pause ?? EMPTY_PAUSE);
        setPinnedBotIds(result.pinnedBotIds ?? []);
        setLoaded(true);
        setError(null);
        return result;
      },
      (cause) => {
        if (sequence !== refreshSequence.current) return;
        setLoaded(true);
        setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [rpc]);
  useEffect(() => { void refresh(); return () => { refreshSequence.current++; }; }, [refresh]);
  useEffect(() => {
    if (connectionState === "connected" && previousConnection.current !== "connected") void refresh();
    previousConnection.current = connectionState;
  }, [connectionState, refresh]);
  useRealtime("project-bots-changed", refresh);
  return { rpc, bots, hosts, sections, projects, threadBindings, warnings, personalProjectId, projectOwners, completions, detachedThreadIds, visibleSubagentIds, harnessLinks, segmentsSince, lateBoundThreadIds, raiseCounts, pause, agentLeads, pinnedBotIds, loaded, error, refresh };
}
