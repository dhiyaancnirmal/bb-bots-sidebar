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

type ProviderSpec = { envName: string };
type HostClient = {
  call(method: "prepareSkillHome", input: PrepareSkillHomeInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareSkillHomeOutput>;
  call(method: "adoptSessions", input: AdoptSessionsInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<AdoptSessionsOutput>;
};

// Per-bot skill isolation applies to Devin only: a shadow HOME. Claude Code and
// Codex keep their default CLAUDE_CONFIG_DIR / CODEX_HOME, because their sign-in
// lives there and a per-bot directory cannot carry it without linking or copying
// credentials (a link forks Claude's rotating OAuth token; on macOS the login is
// in the Keychain, keyed by config dir). No env-only way to hide their skills
// exists: the plugin can contribute env, not CLI flags or settings.
const PROVIDERS: Record<string, ProviderSpec> = {
  "acp-devin": { envName: "HOME" },
};
// Earlier versions pinned these providers to per-bot homes. The pins stay in the
// database but are ignored; the resolver contributes nothing for them and copies
// the pinned home's session transcripts into the real store once, so a thread
// that already ran under a per-bot home can still resume.
const LEGACY_SESSION_PROVIDERS = new Set(["claude-code", "codex"]);
const REFRESH_MS = 10_000;
const HOST_CALL_TIMEOUT_MS = 4_000;

function providerSpec(providerId: string): ProviderSpec | null {
  if (providerId === process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) return { envName: "BB_BOT_SKILL_HOME" };
  return PROVIDERS[providerId] ?? null;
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
  /** The bot whose skills this thread has: its own conversation or an agent below it. Else null: the normal home. */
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

  async function adoptLegacySessions(providerId: string, ctx: ExperimentalPluginProviderEnvContext) {
    const pin = store.skillHomePin(ctx.threadId!);
    if (!pin?.homePath || pin.providerId !== providerId || pin.hostId !== ctx.hostId) return;
    const key = `${ctx.threadId}\0${pin.hostId}\0${providerId}\0${pin.homePath}`;
    if (adopted.has(key)) return;
    try {
      await host.call("adoptSessions", { providerId: providerId as AdoptSessionsInput["providerId"], homePath: pin.homePath }, { hostId: pin.hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      adopted.add(key);
    } catch (error) {
      // Not fatal: the thread starts in the default home either way. Retry next turn.
      bb.log.warn(`Could not carry ${providerId} sessions from ${pin.homePath} for thread ${ctx.threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function entry(spec: ProviderSpec, homePath: string, botId: string): ExperimentalPluginProviderEnvEntry {
    return { name: spec.envName, value: homePath, reason: `Bots Sidebar: isolated skill home for bot ${botId}` };
  }

  async function isolatedAncestorPin(thread: { parentThreadId: string | null; sourceThreadId: string | null }) {
    const pending = [thread.parentThreadId, thread.sourceThreadId].filter((threadId): threadId is string => Boolean(threadId));
    const seen = new Set<string>();
    for (let current = pending.shift(); current; current = pending.shift()) {
      if (seen.has(current)) continue;
      seen.add(current);
      const pin = store.skillHomePin(current);
      if (pin?.homePath && providerSpec(pin.providerId)) return true;
      const ancestor = await bb.sdk.threads.get({ threadId: current }).catch(() => null);
      if (ancestor?.parentThreadId && !seen.has(ancestor.parentThreadId)) pending.push(ancestor.parentThreadId);
      if (ancestor?.sourceThreadId && !seen.has(ancestor.sourceThreadId)) pending.push(ancestor.sourceThreadId);
    }
    return false;
  }

  async function resolveUnsafe(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    if (!ctx.threadId) return [];
    if (LEGACY_SESSION_PROVIDERS.has(providerId)) {
      await adoptLegacySessions(providerId, ctx);
      return [];
    }
    const spec = providerSpec(providerId);
    if (!spec) return [];
    const threadId = ctx.threadId;

    // The bot's conversation and the agents below it share its skill home (BOT-52). A thread bound only
    // by project ownership runs with the normal home, even one pinned to the bot's home before; Devin's
    // sessions live outside the shadow home's skills, so it resumes either way.
    const botId = await skillBot(threadId);
    if (!botId) return [];
    const existing = store.skillHomePin(threadId);
    if (existing) {
      if (!existing.homePath || existing.hostId !== ctx.hostId || existing.providerId !== providerId) return [];
      const bot = store.get(botId);
      // Like its new threads, a bot with no selected skills runs a thread moved to it in the normal home.
      if (!bot || (existing.botId !== botId && !bot.skillIds?.length)) return [];
      const thread = ctx.projectId ? null : await bb.sdk.threads.get({ threadId });
      const projectId = ctx.projectId ?? thread?.projectId;
      if (!projectId) return [];
      const prepared = await prepare(ctx.hostId, botId, await selectedSkillNames(bb, bot, projectId));
      // A thread moved to another bot takes that bot's skills, so it moves to its home.
      if (existing.botId !== botId) store.moveSkillHome(threadId, botId, prepared.home);
      return [entry(spec, existing.botId === botId ? existing.homePath : prepared.home, botId)];
    }

    const bot = store.get(botId);
    if (!bot?.skillIds?.length) return [];
    const thread = await bb.sdk.threads.get({ threadId });

    // Threads that existed before this migration already have provider session
    // state in their unrestricted homes. Pin that decision explicitly; a later
    // skill-list edit must never move a live session underneath it.
    if (thread.createdAt < store.skillHomesEnabledAt() && !await isolatedAncestorPin(thread)) {
      store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId, homePath: "" });
      return [];
    }

    const projectId = ctx.projectId ?? thread.projectId;
    const skillNames = await selectedSkillNames(bb, bot, projectId);
    const prepared = await prepare(ctx.hostId, botId, skillNames);
    const pinned = store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId, homePath: prepared.home });
    if (pinned.hostId !== ctx.hostId || pinned.providerId !== providerId || !pinned.homePath) return [];
    return [entry(spec, pinned.homePath, botId)];
  }

  async function resolve(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    try {
      return await resolveUnsafe(providerId, ctx);
    } catch (error) {
      bb.log.warn(`Skill-home environment for ${providerId} thread ${ctx.threadId ?? "model-listing"} unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  function register() {
    const providerIds = new Set([...Object.keys(PROVIDERS), ...LEGACY_SESSION_PROVIDERS]);
    if (process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) providerIds.add(process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER);
    for (const providerId of providerIds) {
      bb.providers.experimental_contributeEnv(providerId, (ctx) => resolve(providerId, ctx));
    }
  }

  return { register, resolve, invalidateBot };
}
