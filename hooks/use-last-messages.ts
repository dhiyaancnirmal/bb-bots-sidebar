import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";

/** The last assistant message of each thread, read again whenever a thread's updatedAt moves. */
export function useLastMessages(threads: readonly { id: string; updatedAt: number }[]): ReadonlyMap<string, string> {
  const rpc = useRpc<typeof rpcContract>();
  const [messages, setMessages] = useState<ReadonlyMap<string, string>>(() => new Map());
  const key = threads.map((thread) => `${thread.id}:${thread.updatedAt}`).sort().join(",");
  useEffect(() => {
    if (key === "") { setMessages(new Map()); return; }
    let live = true;
    const request = key.split(",").slice(0, 200).map((entry) => {
      const at = entry.lastIndexOf(":");
      return { threadId: entry.slice(0, at), updatedAt: Number(entry.slice(at + 1)) };
    });
    rpc.call("thread_last_messages", { threads: request }).then(
      (rows) => { if (live) setMessages(new Map(rows.map((row) => [row.threadId, row.text]))); },
      () => undefined,
    );
    return () => { live = false; };
  }, [rpc, key]);
  return messages;
}
