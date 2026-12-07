import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import {
  hostContract,
  type AdoptSessionsInput,
  type AdoptSessionsOutput,
  type PrepareSkillHomeInput,
  type PrepareSkillHomeOutput,
} from "../host-contract";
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
const REFRESH_MS = 10_000;
const HOST_CALL_TIMEOUT_MS = 4_000;

function providerView(providerId: string): ProviderView | null {
  if (providerId === process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) return (prepared) => [{ name: "BB_BOT_SKILL_HOME", value: prepared.home }];
  return PROVIDERS[providerId] ?? null;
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
  const byId = new Map(catalog.skills.map((skill) => [skill.id, skill.name]));
  const names: string[] = [];
  for (const skillId of selected) {
    const name = byId.get(skillId) ?? fallbackSkillName(skillId);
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
  hostClient,
}: {
  bb: BbPluginApi;
  store: BotStore;
  /** The bot whose skill view this thread runs in: its own conversation or routine run. Else null: the normal home. */
  skillBot: (threadId: string) => Promise<string | null>;
  now?: () => number;
  refreshMs?: number;
  hostClient?: HostClient;
}) {
  const host = hostClient ?? bb.hosts.experimental_client({ contract: hostContract }) as HostClient;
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

  async function prepare(hostId: string, botId: string, skillNames: readonly string[]) {
    const generation = generations.get(botId) ?? 0;
    const key = `${hostId}\0${botId}\0${generation}`;
    const cached = refreshed.get(key);
    if (cached && now() - cached.at < refreshMs) return cached.result;
    const running = inflight.get(key);
    if (running) return running;
    const call = (async () => {
      const result = await host.call("prepareSkillHome", { botId, skillNames: [...skillNames] }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      if ((generations.get(botId) ?? 0) === generation) refreshed.set(key, { at: now(), result });
      return result;
    })();
    inflight.set(key, call);
    try {
      return await call;
    } finally {
      if (inflight.get(key) === call) inflight.delete(key);
    }
  }

  /** Copy a legacy pin's transcripts into the real store. False: not yet, keep the thread in its normal home. */
  async function adoptLegacySessions(providerId: string, threadId: string, hostId: string, homePath: string) {
    const key = `${threadId}\0${hostId}\0${providerId}\0${homePath}`;
    if (adopted.has(key)) return true;
    try {
      await host.call("adoptSessions", { providerId: providerId as AdoptSessionsInput["providerId"], homePath }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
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
    for (let current = pending.shift(); current; current = pending.shift()) {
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
    const prepared = await prepare(ctx.hostId, botId, await selectedSkillNames(bb, bot, projectId));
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
    try {
      return await resolveUnsafe(providerId, ctx);
    } catch (error) {
      bb.log.warn(`Skill-home environment for ${providerId} thread ${ctx.threadId ?? "model-listing"} unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /** The providers that get a skill view; registered with lib/provider-env.ts. */
  function providerIds() {
    const ids = new Set(Object.keys(PROVIDERS));
    if (process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) ids.add(process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER);
    return [...ids];
  }

  return { providerIds, resolve, invalidateBot };
}
