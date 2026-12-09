import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import { hostContract, type PrepareSpawnGuardInput, type PrepareSpawnGuardOutput } from "../host-contract";
import { BOT_AGENT_ENV, DELEGATE_WORKERS_ENV, REAL_CLI_ENV } from "./spawn-guard-script";
import { SWITCHABLE_PROVIDER_ID } from "./switchable/harnesses";

// Threads a bot starts sit under it. Every bot conversation, and every agent below a bot, runs with
// BB_CLI pointing at a wrapper on its host (lib/spawn-guard-script.ts) that adds --parent-self to
// `bb thread spawn` when the agent named no parent. BB applies a plugin's provider environment after
// its own, so this BB_CLI is the one the harness and its shell tools see.
//
// Any failure leaves the thread with BB's own BB_CLI: a bot always starts, guarded or not.

type HostClient = {
  call(method: "prepareSpawnGuard", input: PrepareSpawnGuardInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareSpawnGuardOutput>;
};

/**
 * Every provider BB 0.51.0 bundles, plus bots-switchable: a bot's worker may run on any of them. An id
 * no host enables costs nothing, and only a bot's threads ever get the guard.
 */
export const SPAWN_GUARD_PROVIDERS: readonly string[] = [
  "claude-code", "codex", "acp-antigravity", "acp-devin", SWITCHABLE_PROVIDER_ID,
  "pi", "acp-grok", "acp-opencode", "acp-fx", "acp-hermes-agent", "acp-omp",
];
/** The names the guard contributes. */
export const SPAWN_GUARD_ENV_NAMES: ReadonlySet<string> = new Set(["BB_CLI", REAL_CLI_ENV, DELEGATE_WORKERS_ENV, BOT_AGENT_ENV]);
const REFRESH_MS = 60_000;
const HOST_CALL_TIMEOUT_MS = 4_000;
// BB drops a plugin's whole provider environment (the bot's skill view too) when its resolver takes
// over 5s, so the guard gives up well before that. A late answer still fills the cache for next turn.
const DEADLINE_MS = 2_500;
const REASON = "Bots Sidebar: threads a bot starts sit under it";
const AGENT_REASON = "Bots Sidebar: a bot's workers change plugins only on the bb-sandbox server (BOT-124)";

export function createSpawnGuard({
  bb,
  isBotThread,
  delegateForThread,
  botForThread,
  delegateForBot,
  now = () => Date.now(),
  refreshMs = REFRESH_MS,
  deadlineMs = DEADLINE_MS,
  hostClient,
}: {
  bb: BbPluginApi;
  /** A bot's own conversation, a routine run, or an agent below a bot. */
  isBotThread?: (threadId: string) => Promise<boolean>;
  delegateForThread?: (threadId: string) => Promise<string | null>;
  /**
   * Single lookup returning the thread's bot and whether it is the bot itself (conversation, routine)
   * or an agent below it (or null), avoiding redundant ancestor walks.
   */
  botForThread?: (threadId: string) => Promise<{ botId: string; kind: "conversation" | "routine" | "agent" } | null>;
  delegateForBot?: (botId: string) => string | null;
  now?: () => number;
  refreshMs?: number;
  deadlineMs?: number;
  hostClient?: HostClient;
}) {
  const host: HostClient = hostClient ?? bb.hosts.experimental_client({ contract: hostContract });
  const prepared = new Map<string, { at: number; result: PrepareSpawnGuardOutput }>();
  const inflight = new Map<string, Promise<PrepareSpawnGuardOutput>>();

  /** Ask the host to write (or refresh) its wrapper. One call per host at a time. */
  function refresh(hostId: string) {
    const running = inflight.get(hostId);
    if (running) return running;
    const call = host.call("prepareSpawnGuard", {}, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS }).then((result) => {
      prepared.set(hostId, { at: now(), result });
      return result;
    });
    inflight.set(hostId, call);
    void call.finally(() => {
      if (inflight.get(hostId) === call) inflight.delete(hostId);
    }).catch(() => {});
    return call;
  }

  /**
   * The host's wrapper. A host that answered before gets its last answer at once (the wrapper is still
   * on its disk) and is refreshed in the background, so a slow or failing refresh never takes the guard
   * off a turn. Only a host's first call waits, and a failure there means no guard until it answers.
   */
  async function prepare(hostId: string) {
    const cached = prepared.get(hostId);
    if (!cached) return refresh(hostId);
    if (now() - cached.at >= refreshMs) {
      refresh(hostId).catch((error: unknown) => {
        bb.log.warn(`Spawn guard refresh on host ${hostId} failed; keeping its last wrapper: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return cached.result;
  }

  async function resolveUnsafe(threadId: string, hostId: string): Promise<ExperimentalPluginProviderEnvEntry[]> {
    let botId: string | null = null;
    let agent = false;
    if (botForThread) {
      const role = await botForThread(threadId);
      if (!role) return [];
      botId = role.botId;
      agent = role.kind === "agent";
    } else if (!await isBotThread?.(threadId)) {
      return [];
    }
    const guard = await prepare(hostId);
    if (!guard) return [];
    const entries: ExperimentalPluginProviderEnvEntry[] = [{ name: "BB_CLI", value: guard.wrapper, reason: REASON }];
    if (guard.realCli) entries.push({ name: REAL_CLI_ENV, value: guard.realCli, reason: REASON });
    const delegate = botId && delegateForBot ? delegateForBot(botId) : await delegateForThread?.(threadId);
    if (delegate) entries.push({ name: DELEGATE_WORKERS_ENV, value: delegate, reason: "Bots Sidebar: worker delegation" });
    if (agent) entries.push({ name: BOT_AGENT_ENV, value: "1", reason: AGENT_REASON });
    return entries;
  }

  async function resolve(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    if (!ctx.threadId) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${deadlineMs}ms`)), deadlineMs);
      });
      return await Promise.race([resolveUnsafe(ctx.threadId, ctx.hostId), deadline]);
    } catch (error) {
      bb.log.warn(`Spawn guard for ${providerId} thread ${ctx.threadId} unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  function providerIds() {
    const ids = new Set(SPAWN_GUARD_PROVIDERS);
    const testProvider = process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER?.trim();
    if (testProvider) ids.add(testProvider);
    return [...ids];
  }

  return { resolve, providerIds };
}
