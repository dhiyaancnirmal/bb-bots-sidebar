import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import {
  hostContract,
  isSafeSkillName,
  type AdoptSessionsInput,
  type AdoptSessionsOutput,
  type PrepareSkillHomeInput,
  type PrepareSkillHomeOutput,
} from "../host-contract";
import { isHiddenSkillEntry, USER_SKILL_SCOPES } from "./bot-skills";
import type { BotStore } from "./bot-store";
import type { BotMetadata } from "../contract";

type EnvEntry = { name: string; value: string };
type ProviderView = (prepared: PrepareSkillHomeOutput) => EnvEntry[] | null;
type HostClient = {
  call(method: "prepareSkillHome", input: PrepareSkillHomeInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareSkillHomeOutput>;
  call(method: "adoptSessions", input: AdoptSessionsInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<AdoptSessionsOutput>;
};

// How each harness sees only its bot's skills, from the one folder prepared per bot
// and host (see lib/skill-home-fs.ts). The first entry's value is what a thread pins.
// No view moves a sign-in or a session store: they are all links to the real ones.
// - Devin and Antigravity read ~/.agents/skills (and the harness skills folders) under
//   HOME, so they get the shadow HOME. It links ~/Library, so on macOS the login
//   Keychain is the same one.
// - Codex reads ~/.agents/skills under HOME too; CODEX_HOME stays the real one, so
//   auth.json, config.toml and sessions/ never move.
// - Claude Code reads $CLAUDE_CONFIG_DIR/skills, so it gets the bot's config view;
//   CLAUDE_SECURESTORAGE_CONFIG_DIR keeps its sign-in in the default store (on macOS,
//   the same Keychain entry), with or without the Account Pooler's env token.
const PROVIDERS: Record<string, ProviderView> = {
  "acp-devin": (prepared) => [{ name: "HOME", value: prepared.home }],
  "acp-antigravity": (prepared) => [{ name: "HOME", value: prepared.home }],
  codex: (prepared) => [{ name: "HOME", value: prepared.home }, { name: "CODEX_HOME", value: prepared.codexHome }],
  "claude-code": (prepared) => prepared.claude && [
    { name: "CLAUDE_CONFIG_DIR", value: prepared.claude.configDir },
    { name: "CLAUDE_SECURESTORAGE_CONFIG_DIR", value: prepared.claude.secureStorageDir },
  ],
};
// Versions before these views pinned Claude Code and Codex threads to per-bot
// folders with their own session stores (…/<bot>/claude, …/<bot>/codex). Such a
// thread's transcripts are copied into the real store before it moves to its view.
const LEGACY_LEAF: Record<string, string> = { "claude-code": "claude", codex: "codex" };
const REFRESH_MS = 60_000;
const HOST_CALL_TIMEOUT_MS = 4_000;
// BB drops a plugin's whole provider environment after 5s, so degrade cleanly well under 2s.
// A late prepare call still populates the cache for the next turn.
const DEADLINE_MS = 1_500;

function testSkillEnvProvider(): string | null {
  const configured = process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER?.trim();
  return configured && !(configured in PROVIDERS) ? configured : null;
}

function providerView(providerId: string): ProviderView | null {
  const builtin = PROVIDERS[providerId];
  if (builtin) return builtin;
  const testProvider = testSkillEnvProvider();
  if (testProvider && providerId === testProvider) return (prepared) => [{ name: "BB_BOT_SKILL_HOME", value: prepared.home }];
  return null;
}

function isLegacyPin(providerId: string, homePath: string) {
  const leaf = LEGACY_LEAF[providerId];
  return leaf !== undefined && homePath.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) === leaf;
}

function fallbackSkillName(skillId: string) {
  const clean = skillId.split(/[?#]/, 1)[0]!.replaceAll("\\", "/");
  const segments = clean.split("/").filter(Boolean);
  let name = segments.at(-1) ?? skillId;
  if (name === "SKILL.md" && segments.length > 1) name = segments.at(-2)!;
  if (name.includes(":")) name = name.split(":").at(-1) ?? name;
  return name;
}

async function selectedSkillNames(bb: BbPluginApi, bot: BotMetadata, projectId: string) {
  const selected = bot.skillIds ?? [];
  const catalog = await bb.sdk.skills.list({ projectId, environmentId: null });
  const byId = new Map<string, string>();
  const excludedIds = new Set<string>();
  for (const skill of catalog.skills) {
    if (USER_SKILL_SCOPES.has(skill.scope) && !isHiddenSkillEntry(skill)) byId.set(skill.id, skill.name);
    else excludedIds.add(skill.id);
  }
  const names: string[] = [];
  for (const skillId of selected) {
    if (excludedIds.has(skillId)) continue;
    const name = byId.get(skillId) ?? fallbackSkillName(skillId);
    if (!isSafeSkillName(name)) {
      bb.log.warn(`Ignoring unsafe selected skill name for ${bot.id}: ${JSON.stringify(skillId)}`);
      continue;
    }
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export function createProviderSkillHomes({
  bb,
  store,
  skillBot,
  now = () => Date.now(),
  refreshMs = REFRESH_MS,
  deadlineMs = DEADLINE_MS,
  hostClient,
}: {
  bb: BbPluginApi;
  store: BotStore;
  /** The bot whose skill view this thread runs in: its own conversation or routine run. Else null: the normal home. */
  skillBot: (threadId: string) => Promise<string | null>;
  now?: () => number;
  refreshMs?: number;
  deadlineMs?: number;
  hostClient?: HostClient;
}) {
  const host: HostClient = hostClient ?? bb.hosts.experimental_client({ contract: hostContract });
  const refreshed = new Map<string, { at: number; result: PrepareSkillHomeOutput }>();
  const inflight = new Map<string, Promise<PrepareSkillHomeOutput>>();
  const generations = new Map<string, number>();
  const adopted = new Set<string>();

  function invalidateBot(botId: string) {
    generations.set(botId, (generations.get(botId) ?? 0) + 1);
    for (const key of [...refreshed.keys(), ...inflight.keys()]) {
      if (key.split("\0")[1] === botId) {
        refreshed.delete(key);
        inflight.delete(key);
      }
    }
  }

  function refresh(hostId: string, bot: BotMetadata, projectId: string, generation: number, key: string) {
    const running = inflight.get(key);
    if (running) return running;
    const call = (async () => {
      const skillNames = await selectedSkillNames(bb, bot, projectId);
      const result = await host.call("prepareSkillHome", { botId: bot.id, skillNames }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      if ((generations.get(bot.id) ?? 0) === generation) refreshed.set(key, { at: now(), result });
      return result;
    })();
    inflight.set(key, call);
    void call.finally(() => {
      if (inflight.get(key) === call) inflight.delete(key);
    }).catch(() => {});
    return call;
  }

  /**
   * Serve a warm (host, bot, generation) skill home immediately without calling skills.list on the
   * hot path; when stale, refresh in the background so a slow host never stalls or drops a turn's env.
   * Only the first call (or after bot_update edits skillIds) waits.
   */
  async function prepare(hostId: string, bot: BotMetadata, projectId: string) {
    const generation = generations.get(bot.id) ?? 0;
    const key = `${hostId}\0${bot.id}\0${generation}`;
    const cached = refreshed.get(key);
    if (!cached) return refresh(hostId, bot, projectId, generation, key);
    if (now() - cached.at >= refreshMs) {
      refresh(hostId, bot, projectId, generation, key).catch((error: unknown) => {
        bb.log.warn(`Skill-home refresh for ${bot.id} on host ${hostId} failed; keeping its last view: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return cached.result;
  }

  /** Copy a legacy pin's transcripts into the real store. False: not yet, keep the thread in its normal home. */
  async function adoptLegacySessions(providerId: string, threadId: string, hostId: string, homePath: string) {
    if (providerId !== "claude-code" && providerId !== "codex") return false;
    const key = `${threadId}\0${hostId}\0${providerId}\0${homePath}`;
    if (adopted.has(key)) return true;
    try {
      await host.call("adoptSessions", { providerId, homePath }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      adopted.add(key);
      return true;
    } catch (error) {
      // Not fatal: the thread starts in its normal home this turn. Retry next turn.
      bb.log.warn(`Could not carry ${providerId} sessions from ${homePath} for thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  function entries(view: readonly EnvEntry[], botId: string): ExperimentalPluginProviderEnvEntry[] {
    return view.map((entry) => ({ ...entry, reason: `Bots Sidebar: only bot ${botId}'s selected skills` }));
  }

  async function isolatedAncestorPin(thread: { parentThreadId: string | null; sourceThreadId: string | null }) {
    const pending = [thread.parentThreadId, thread.sourceThreadId].filter((threadId): threadId is string => Boolean(threadId));
    const seen = new Set<string>();
    for (let current = pending.shift(); current && seen.size < 64; current = pending.shift()) {
      if (seen.has(current)) continue;
      seen.add(current);
      const pin = store.skillHomePin(current);
      if (pin?.homePath && providerView(pin.providerId)) return true;
      const ancestor = await bb.sdk.threads.get({ threadId: current }).catch(() => null);
      if (ancestor?.parentThreadId && !seen.has(ancestor.parentThreadId)) pending.push(ancestor.parentThreadId);
      if (ancestor?.sourceThreadId && !seen.has(ancestor.sourceThreadId)) pending.push(ancestor.sourceThreadId);
    }
    return false;
  }

  async function resolveUnsafe(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    if (!ctx.threadId) return [];
    const view = providerView(providerId);
    if (!view) return [];
    const threadId = ctx.threadId;
    const existing = store.skillHomePin(threadId);
    const ours = existing && existing.homePath && existing.hostId === ctx.hostId && existing.providerId === providerId;
    // A legacy pin's folder holds transcripts the real store lacks. Copy them first, whatever
    // the thread is now, so it resumes in any setup.
    if (ours && isLegacyPin(providerId, existing.homePath) && !await adoptLegacySessions(providerId, threadId, ctx.hostId, existing.homePath)) return [];

    // Only the bot's own threads (its conversation and routine runs) get its view. Its agents, and a thread
    // bound only by project ownership, run with the normal setup, even one pinned to the bot's view before;
    // every view shares the real session stores, so it resumes either way.
    const botId = await skillBot(threadId);
    if (!botId) return [];
    const bot = store.get(botId);
    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>> | null = null;
    if (existing) {
      if (!ours) return [];
      // Like its new threads, a bot with no selected skills runs in the normal setup: an empty
      // selection means every installed skill, never an empty view (2026-12-07: clearing Kyber's
      // and Matcha's selections left their pinned conversations a view with no skills).
      if (!bot?.skillIds?.length) return [];
    } else {
      if (!bot?.skillIds?.length) return [];
      thread = await bb.sdk.threads.get({ threadId });
      // Threads that existed before skill homes keep the normal setup for good; a later
      // skill-list edit must never change it underneath them.
      if (thread.createdAt < store.skillHomesEnabledAt() && !await isolatedAncestorPin(thread)) {
        store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId, homePath: "" });
        return [];
      }
    }

    const projectId = ctx.projectId ?? (thread ?? await bb.sdk.threads.get({ threadId })).projectId;
    if (!projectId) return [];
    const prepared = await prepare(ctx.hostId, bot, projectId);
    const env = view(prepared);
    if (!env?.length) return [];
    const homePath = env[0]!.value;
    if (existing) {
      // A thread moved to another bot takes that bot's skills; a legacy pin moves to its view.
      if (existing.botId !== botId || existing.homePath !== homePath) store.moveSkillHome(threadId, botId, homePath);
    } else {
      const pinned = store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId, homePath });
      if (pinned.hostId !== ctx.hostId || pinned.providerId !== providerId || !pinned.homePath) return [];
    }
    return entries(env, botId);
  }

  async function resolve(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${deadlineMs}ms`)), deadlineMs);
      });
      return await Promise.race([resolveUnsafe(providerId, ctx), deadline]);
    } catch (error) {
      bb.log.warn(`Skill-home environment for ${providerId} thread ${ctx.threadId ?? "model-listing"} unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** The providers that get a skill view; registered with lib/provider-env.ts. */
  function providerIds() {
    const ids = new Set(Object.keys(PROVIDERS));
    const testProvider = testSkillEnvProvider();
    if (testProvider) ids.add(testProvider);
    return [...ids];
  }

  return { providerIds, resolve, invalidateBot };
}
