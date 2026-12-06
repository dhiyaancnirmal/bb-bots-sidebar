import type { BbPluginApi, ExperimentalPluginProviderEnvContext, ExperimentalPluginProviderEnvEntry } from "@get-bb/plugin-sdk";
import { hostContract, type PrepareSkillHomeOutput } from "../host-contract";
import type { BotStore } from "./bot-store";
import type { BotMetadata } from "../contract";
import { errorText } from "./kernel";

// Per-bot skill isolation applies to Devin only: a shadow HOME. Claude Code and
// Codex keep their default CLAUDE_CONFIG_DIR / CODEX_HOME, because their sign-in
// lives there and a per-bot directory cannot carry it without linking or copying
// credentials (a link forks Claude's rotating OAuth token; on macOS the login is
// in the Keychain, keyed by config dir). No env-only way to hide their skills
// exists: the plugin can contribute env, not CLI flags or settings.
const ISOLATED_PROVIDER = "acp-devin";
// Earlier versions pinned these providers to per-bot homes. The pins stay in the
// database but are ignored; the resolver contributes nothing for them and copies
// the pinned home's session transcripts into the real store once, so a thread
// that already ran under a per-bot home can still resume.
const LEGACY_SESSION_PROVIDERS = ["claude-code", "codex"] as const;
type LegacyProvider = (typeof LEGACY_SESSION_PROVIDERS)[number];
const REFRESH_MS = 10_000;
const HOST_CALL_TIMEOUT_MS = 4_000;

function fallbackSkillName(skillId: string) {
  const segments = skillId.replace(/[?#][\s\S]*$/, "").replaceAll("\\", "/").split("/").filter((segment) => segment !== "");
  let name = segments.at(-1) ?? skillId;
  if (name === "SKILL.md" && segments.length > 1) name = segments.at(-2) ?? name;
  if (name.includes(":")) name = name.split(":").at(-1) ?? name;
  return name;
}

async function selectedSkillNames(bb: BbPluginApi, bot: BotMetadata, projectId: string) {
  const catalog = await bb.sdk.skills.list({ projectId, environmentId: null });
  const byId = new Map(catalog.skills.map((skill) => [skill.id, skill.name]));
  return [...new Set((bot.skillIds ?? []).map((skillId) => byId.get(skillId) ?? fallbackSkillName(skillId)))];
}

const hasSkills = (bot: BotMetadata) => (bot.skillIds?.length ?? 0) > 0;

const entry = (homePath: string, botId: string): ExperimentalPluginProviderEnvEntry =>
  ({ name: "HOME", value: homePath, reason: `Bots Sidebar: isolated skill home for bot ${botId}` });

/**
 * Contributes each bot's skill home to its threads' provider environment. `skillBot` names the bot
 * whose skills a thread has: its own conversation or an agent below it. Else null: the normal home.
 */
export function createProviderSkillHomes(bb: BbPluginApi, store: BotStore, skillBot: (threadId: string) => Promise<string | null>) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const refreshed = new Map<string, { at: number; result: PrepareSkillHomeOutput }>();
  const inflight = new Map<string, Promise<PrepareSkillHomeOutput>>();
  const generations = new Map<string, number>();
  const adopted = new Set<string>();

  async function prepare(hostId: string, botId: string, skillNames: readonly string[]) {
    const generation = generations.get(botId) ?? 0;
    const key = `${hostId}\0${botId}\0${generation}`;
    const cached = refreshed.get(key);
    if (cached && Date.now() - cached.at < REFRESH_MS) return cached.result;
    const running = inflight.get(key);
    if (running) return running;
    const call = (async () => {
      const result = await host.call("prepareSkillHome", { botId, skillNames: [...skillNames] }, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      if ((generations.get(botId) ?? 0) === generation) refreshed.set(key, { at: Date.now(), result });
      return result;
    })();
    inflight.set(key, call);
    try {
      return await call;
    } finally {
      if (inflight.get(key) === call) inflight.delete(key);
    }
  }

  async function adoptLegacySessions(providerId: LegacyProvider, threadId: string, hostId: string) {
    const pin = store.skillHomePin(threadId);
    if (!pin || pin.homePath === "" || pin.providerId !== providerId || pin.hostId !== hostId) return;
    const key = `${threadId}\0${pin.hostId}\0${providerId}\0${pin.homePath}`;
    if (adopted.has(key)) return;
    try {
      await host.call("adoptSessions", { providerId, homePath: pin.homePath }, { hostId: pin.hostId, timeoutMs: HOST_CALL_TIMEOUT_MS });
      adopted.add(key);
    } catch (error) {
      // Not fatal: the thread starts in the default home either way. Retry next turn.
      bb.log.warn(`Could not carry ${providerId} sessions from ${pin.homePath} for thread ${threadId}: ${errorText(error)}`);
    }
  }

  async function isolatedAncestorPin(thread: { parentThreadId: string | null; sourceThreadId: string | null }) {
    const pending = [thread.parentThreadId, thread.sourceThreadId];
    const seen = new Set<string>();
    for (let current = pending.shift(); current !== undefined; current = pending.shift()) {
      if (current === null || current === "" || seen.has(current)) continue;
      seen.add(current);
      const pin = store.skillHomePin(current);
      if (pin && pin.homePath !== "" && pin.providerId === ISOLATED_PROVIDER) return true;
      const ancestor = await bb.sdk.threads.get({ threadId: current }).catch(() => null);
      if (ancestor) pending.push(ancestor.parentThreadId, ancestor.sourceThreadId);
    }
    return false;
  }

  async function isolatedHome(threadId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    // The bot's conversation and the agents below it share its skill home (BOT-52). A thread bound only
    // by project ownership runs with the normal home, even one pinned to the bot's home before; Devin's
    // sessions live outside the shadow home's skills, so it resumes either way.
    const botId = await skillBot(threadId);
    if (botId === null || botId === "") return [];
    const bot = store.get(botId);
    const existing = store.skillHomePin(threadId);
    if (existing) {
      if (existing.homePath === "" || existing.hostId !== ctx.hostId || existing.providerId !== ISOLATED_PROVIDER) return [];
      // Like its new threads, a bot with no selected skills runs a thread moved to it in the normal home.
      if (!bot || (existing.botId !== botId && !hasSkills(bot))) return [];
      const projectId = ctx.projectId ?? (await bb.sdk.threads.get({ threadId })).projectId;
      if (projectId === "") return [];
      const prepared = await prepare(ctx.hostId, botId, await selectedSkillNames(bb, bot, projectId));
      if (existing.botId === botId) return [entry(existing.homePath, botId)];
      // A thread moved to another bot takes that bot's skills, so it moves to its home.
      store.moveSkillHome(threadId, botId, prepared.home);
      return [entry(prepared.home, botId)];
    }
    if (!bot || !hasSkills(bot)) return [];
    const thread = await bb.sdk.threads.get({ threadId });
    // Threads that existed before this migration already have provider session
    // state in their unrestricted homes. Pin that decision explicitly; a later
    // skill-list edit must never move a live session underneath it.
    if (thread.createdAt < store.skillHomesEnabledAt() && !await isolatedAncestorPin(thread)) {
      store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId: ISOLATED_PROVIDER, homePath: "" });
      return [];
    }
    const prepared = await prepare(ctx.hostId, botId, await selectedSkillNames(bb, bot, ctx.projectId ?? thread.projectId));
    const pinned = store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId: ISOLATED_PROVIDER, homePath: prepared.home });
    return pinned.hostId === ctx.hostId && pinned.providerId === ISOLATED_PROVIDER && pinned.homePath !== "" ? [entry(pinned.homePath, botId)] : [];
  }

  const contribute = (providerId: string, resolve: (threadId: string, ctx: ExperimentalPluginProviderEnvContext) => Promise<readonly ExperimentalPluginProviderEnvEntry[]>) => {
    bb.providers.experimental_contributeEnv(providerId, async (ctx) => {
      if (ctx.threadId === null || ctx.threadId === "") return [];
      try {
        return await resolve(ctx.threadId, ctx);
      } catch (error) {
        bb.log.warn(`Skill-home environment for ${providerId} thread ${ctx.threadId} unavailable: ${errorText(error)}`);
        return [];
      }
    });
  };
  contribute(ISOLATED_PROVIDER, isolatedHome);
  for (const providerId of LEGACY_SESSION_PROVIDERS) {
    contribute(providerId, async (threadId, ctx) => { await adoptLegacySessions(providerId, threadId, ctx.hostId); return []; });
  }

  return {
    invalidateBot(botId: string) {
      generations.set(botId, (generations.get(botId) ?? 0) + 1);
      for (const key of [...refreshed.keys(), ...inflight.keys()]) {
        if (key.split("\0")[1] === botId) {
          refreshed.delete(key);
          inflight.delete(key);
        }
      }
    },
  };
}
