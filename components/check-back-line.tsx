// The line under a bot's reply that scheduled a check_back: "Will check back Fri 9:00 AM · Cancel",
// then "Checked back Fri 9:00 AM". One read per thread is shared by every message in it, and the
// plugin's realtime event refreshes it when a check-back is scheduled, fires or is cancelled.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useRealtime, useRpc, type ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import type { CheckBackView, rpcContract } from "../contract";
import "../openbot.css";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Entry = { rows: CheckBackView[]; loading: Promise<void> | null; listeners: Set<() => void>; stale: boolean };
const threads = new Map<string, Entry>();
const EMPTY: CheckBackView[] = [];

function entry(threadId: string): Entry {
  let found = threads.get(threadId);
  if (!found) { found = { rows: EMPTY, loading: null, listeners: new Set(), stale: true }; threads.set(threadId, found); }
  return found;
}
function load(rpc: Rpc, threadId: string) {
  const current = entry(threadId);
  if (current.loading) { current.stale = true; return current.loading; }
  current.stale = false;
  current.loading = rpc.call("check_backs_list", { threadId }).then(
    (result) => { current.rows = result.checkBacks.length ? result.checkBacks : EMPTY; },
    () => {},
  ).finally(() => {
    current.loading = null;
    current.listeners.forEach((listener) => listener());
    if (current.stale) void load(rpc, threadId);
  });
  return current.loading;
}

const when = (at: number) => {
  const sameWeek = at - Date.now() < 6 * 86_400_000 && at - Date.now() > -86_400_000;
  return new Intl.DateTimeFormat(undefined, { ...(sameWeek ? { weekday: "short" } : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" }).format(at);
};

export function CheckBackLine({ message }: ExperimentalMessageMetadataProps) {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = message.threadId;
  const subscribe = useCallback((listener: () => void) => { const current = entry(threadId); current.listeners.add(listener); return () => { current.listeners.delete(listener); }; }, [threadId]);
  const rows = useSyncExternalStore(subscribe, () => entry(threadId).rows, () => EMPTY);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (entry(threadId).stale) void load(rpc, threadId); }, [rpc, threadId]);
  // Every mounted line marks its thread stale; only one read per thread is in flight at a time.
  useRealtime("project-bots-changed", () => { void load(rpc, threadId); });
  if (message.role !== "assistant") return null;
  const mine = rows.filter((row) => row.messageId === message.id);
  if (!mine.length) return null;
  return <div className="cb-lines">
    {mine.map((row) => {
      const time = <time dateTime={new Date(row.dueAt).toISOString()}>{when(row.dueAt)}</time>;
      return <p key={row.id} className="cb-line" data-status={row.status} title={row.note}>
        <ClockGlyph />
        <span className="cb-body">
          {row.status === "pending" ? <>
            <span>Will check back {time}</span>
            <span aria-hidden="true">·</span>
            <button type="button" className="cb-cancel" disabled={cancelling === row.id} aria-label={`Cancel the check-back at ${when(row.dueAt)}: ${row.note}`}
              onClick={() => {
                setCancelling(row.id); setError(null);
                rpc.call("check_back_cancel", { id: row.id }).then(() => load(rpc, threadId), (cause) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => setCancelling(null));
              }}>{cancelling === row.id ? "Cancelling…" : "Cancel"}</button>
          </> : row.status === "firing" ? <span>Checking back now</span>
            : row.status === "done" ? <span>Checked back {time}</span>
            : row.status === "cancelled" ? <span>Check-back for {time} cancelled</span>
            : <span>Check-back at {time} failed</span>}
          {error && cancelling === null ? <span role="alert" className="cb-error">{error}</span> : null}
        </span>
      </p>;
    })}
  </div>;
}

function ClockGlyph() {
  return <svg aria-hidden="true" className="cb-glyph" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
}
