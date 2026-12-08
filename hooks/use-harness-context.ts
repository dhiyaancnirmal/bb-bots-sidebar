import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";

export type HarnessContext = NonNullable<z.infer<typeof rpcContract.harness_context.output>>;
export const BOTS_CHANGED = "project-bots-changed";

/** Live harness/switch state for one thread. */
export function useHarnessContext(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [context, setContext] = useState<HarnessContext | null>(null);
  const [loaded, setLoaded] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const request = ++sequence.current;
    return rpc.call("harness_context", { threadId }).then((value) => {
      if (request === sequence.current) { setContext(value); setLoaded(true); }
    }).catch(() => {
      if (request === sequence.current) setLoaded(true);
    });
  }, [rpc, threadId]);
  useEffect(() => {
    setContext(null); setLoaded(false);
    void refresh();
    return () => { sequence.current++; };
  }, [refresh]);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previousConnection.current !== "connected") void refresh();
    previousConnection.current = connection;
  }, [connection, refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  return { context, loaded, refresh };
}
