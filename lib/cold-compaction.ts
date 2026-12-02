import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * Cold-cache policy for a bot's conversation, decided before each new turn:
 * - the provider's prompt cache is still warm: resume. BB reports when it expires
 *   (`usage.compactionOfferAt`, from the provider's own cache lifetime) when it can;
 *   otherwise the cache counts as warm for WARM_MS after the last turn;
 * - cold, and the context is at most COLD_COMPACT_TOKENS: resume;
 * - cold and larger: compact in place with BB's own compaction, then send.
 * The fallback window and the threshold are a first guess; tune them with real usage.
 */
export const WARM_MS = 60 * 60 * 1000;
export const COLD_COMPACT_TOKENS = 120_000;
/** How long a turn waits for its compaction before it goes ahead anyway. */
export const COMPACT_WAIT_MS = 10 * 60 * 1000;
/** A thread is not compacted again for this long after an attempt, whatever it returned. */
export const COMPACT_RETRY_MS = 60 * 60 * 1000;
const RECHECK_MS = 5_000;
const READ_TIMEOUT_MS = 2_000;

export function shouldCompact(input: { lastTurnAt: number | null; cacheExpiresAt?: number | null; usedTokens: number | null; now: number }): boolean {
  if (input.usedTokens === null || input.usedTokens <= COLD_COMPACT_TOKENS) return false;
  if (input.cacheExpiresAt != null) return input.now >= input.cacheExpiresAt;
  return input.lastTurnAt !== null && input.now - input.lastTurnAt > WARM_MS;
}


/**
 * BB's own compaction (and a user's `/compact`) dispatches as a user turn whose input is
 * the builtin compact command. It must never wait on the compaction it is.
 */
export function isCompactCommand(input: { text: string } | null | undefined): boolean {
  return input?.text.trim() === "/compact";
}
type Decision = { action: "proceed" } | { action: "wait"; reason: string; sendAt: number };
type DispatchThread = { id: string; status: string; latestAttentionAt: number };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/**
 * Answers the dispatch hook for a bot's conversation. Fail-open: any read that fails
 * or is slow means "proceed", and one dispatch waits at most COMPACT_WAIT_MS.
 */
export function createColdCompaction(bb: Pick<BbPluginApi, "sdk" | "log">, now: () => number = () => Date.now()) {
  /** threadId → when compaction started, while the next turn waits for it. */
  const compacting = new Map<string, number>();
  /** threadId → last attempt, so a thread that does not shrink is not compacted on every turn. */
  const attempted = new Map<string, number>();

  async function usage(threadId: string) {
    const context = await withTimeout(bb.sdk.threads.context({ threadId }), READ_TIMEOUT_MS);
    const used = context?.usage?.usedTokens;
    const captured = context?.usage?.snapshot?.capturedAt;
    const offer = context?.usage?.compactionOfferAt;
    return { usedTokens: typeof used === "number" ? used : null, capturedAt: captured ? Date.parse(captured) : null, cacheExpiresAt: offer ? Date.parse(offer) : null };
  }

  return {
    /**
     * For the plugin's own sends to an idle thread: BB's `compactFirst` compacts, then sends. The
     * hook lets that send through, since this records the attempt. Fails closed to a plain send.
     */
    async compactFirst(thread: DispatchThread): Promise<boolean> {
      const at = now();
      if (thread.status === "active" || compacting.has(thread.id)) return false;
      const last = attempted.get(thread.id);
      if (last !== undefined && at - last < COMPACT_RETRY_MS) return false;
      try {
        const { usedTokens, capturedAt, cacheExpiresAt } = await usage(thread.id);
        if (!shouldCompact({ lastTurnAt: capturedAt ?? (thread.latestAttentionAt || null), cacheExpiresAt, usedTokens, now: at })) return false;
      } catch { return false; }
      attempted.set(thread.id, at);
      return true;
    },
    async decide(thread: DispatchThread): Promise<Decision> {
      const at = now();
      const started = compacting.get(thread.id);
      if (started !== undefined) {
        const { usedTokens } = await usage(thread.id);
        // Done once the thread is idle again and either the context shrank or a turn (the compaction) finished since.
        const done = thread.status !== "active" && (usedTokens === null || usedTokens <= COLD_COMPACT_TOKENS || thread.latestAttentionAt > started);
        if (done || at - started > COMPACT_WAIT_MS) { compacting.delete(thread.id); return { action: "proceed" }; }
        return { action: "wait", reason: "Compacting this conversation before the next turn.", sendAt: at + RECHECK_MS };
      }
      const last = attempted.get(thread.id);
      if (last !== undefined && at - last < COMPACT_RETRY_MS) return { action: "proceed" };
      const { usedTokens, capturedAt, cacheExpiresAt } = await usage(thread.id);
      const lastTurnAt = capturedAt ?? (thread.latestAttentionAt || null);
      if (!shouldCompact({ lastTurnAt, cacheExpiresAt, usedTokens, now: at })) return { action: "proceed" };
      attempted.set(thread.id, at);
      compacting.set(thread.id, at);
      // Not awaited: the hook must answer in milliseconds, and compaction is a turn of its own.
      void bb.sdk.threads.compact({ threadId: thread.id }).catch((error: unknown) => {
        compacting.delete(thread.id);
        bb.log.warn(`Could not compact ${thread.id} before its turn: ${error instanceof Error ? error.message : String(error)}`);
      });
      const thousands = Math.round((usedTokens ?? 0) / 1000);
      return { action: "wait", reason: `Compacting this conversation first: it holds about ${thousands}k tokens and its cache has gone cold.`, sendAt: at + RECHECK_MS };
    },
  };
}
