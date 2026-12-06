import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { errorText } from "../lib/utils";

/** The server's realtime event after any bot, binding or section change. */
export const BOTS_CHANGED = "project-bots-changed";

/** Calls `refresh` on every bots-changed event and, unless told not to, when the realtime connection comes back. */
export function useBotsChanged(refresh: () => void, reconnect = true) {
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (reconnect && connection === "connected" && previous.current !== "connected") refresh();
    previous.current = connection;
  }, [connection, refresh, reconnect]);
  useRealtime(BOTS_CHANGED, refresh);
}

/** A live read: nothing yet, the newest answer, or the newest failure with the last answer kept. */
export type Live<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed"; error: string; value: T | null };

export const liveValue = <T>(live: Live<T>): T | null => live.state === "loading" ? null : live.value;

/**
 * Reads now (and again whenever `read` changes, starting over from loading), on bots-changed and after a
 * reconnect. Only the newest read writes; `refresh` still hands its own caller what it read, or undefined on failure.
 */
export function useLive<T>(read: () => Promise<T>, reconnect = true) {
  const [live, setLive] = useState<Live<T>>({ state: "loading" });
  const sequence = useRef(0);
  const refresh = useCallback(async (): Promise<T | undefined> => {
    const current = ++sequence.current;
    try {
      const value = await read();
      if (current === sequence.current) setLive({ state: "ready", value });
      return value;
    } catch (cause) {
      if (current === sequence.current) setLive((previous) => ({ state: "failed", error: errorText(cause), value: liveValue(previous) }));
      return undefined;
    }
  }, [read]);
  useEffect(() => {
    setLive({ state: "loading" });
    void refresh();
    return () => { sequence.current++; };
  }, [refresh]);
  useBotsChanged(() => { void refresh(); }, reconnect);
  return { live, refresh };
}
