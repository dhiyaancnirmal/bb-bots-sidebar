import { useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import { BOTS_CHANGED } from "./harness-switch";

export type ConversationSegmentsResult = z.infer<typeof rpcContract.conversation_segments.output>;


// One read per thread, shared by every caller of that thread, until the plugin publishes a change.
const cache = new Map<string, Promise<ConversationSegmentsResult>>();

/**
 * The conversation `threadId` belongs to, as segments. The live segment shows no
 * scrollback of earlier segments (Dhiyaan, 2026-12-02): a handoff starts clean, and
 * only an older segment links forward to the live one.
 */
export function useConversationSegments(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [generation, setGeneration] = useState(0);
  const [value, setValue] = useState<ConversationSegmentsResult | null>(null);
  useRealtime(BOTS_CHANGED, () => { cache.clear(); setGeneration((current) => current + 1); });
  useEffect(() => {
    let live = true;
    let pending = cache.get(threadId);
    if (!pending) {
      pending = rpc.call("conversation_segments", { threadId });
      cache.set(threadId, pending);
      pending.then((result) => { if (!result.anchorFinal) cache.delete(threadId); }, () => cache.delete(threadId));
    }
    pending.then((result) => { if (live) setValue(result); }, () => undefined);
    return () => { live = false; };
  }, [rpc, threadId, generation]);
  return value;
}
