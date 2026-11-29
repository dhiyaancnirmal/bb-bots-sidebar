import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import { hostContract, type PrepareSkillHomeInput, type PrepareSkillHomeOutput } from "../host-contract";
import type { BotStore } from "./bot-store";
import type { BotMetadata } from "../contract";

type HomeKey = "claude" | "codex" | "home";
type ProviderSpec = { envName: string; homeKey: HomeKey };
type HostClient = {
  call(method: "prepareSkillHome", input: PrepareSkillHomeInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareSkillHomeOutput>;
};

const PROVIDERS: Record<string, ProviderSpec> = {
  "claude-code": { envName: "CLAUDE_CONFIG_DIR", homeKey: "claude" },
  codex: { envName: "CODEX_HOME", homeKey: "codex" },
  "acp-devin": { envName: "HOME", homeKey: "home" },
};
const REFRESH_MS = 10_000;
const HOST_CALL_TIMEOUT_MS = 4_000;

function providerSpec(providerId: string): ProviderSpec | null {
  if (providerId === process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) return { envName: "BB_BOT_SKILL_HOME", homeKey: "home" };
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
  resolveOwner,
  now = () => Date.now(),
  refreshMs = REFRESH_MS,
  hostClient,
}: {
  bb: BbPluginApi;
  store: BotStore;
  resolveOwner: (threadId: string) => Promise<string | null>;
  now?: () => number;
  refreshMs?: number;
  hostClient?: HostClient;
}) {
  const host = hostClient ?? bb.hosts.experimental_client({ contract: hostContract }) as HostClient;
  const refreshed = new Map<string, { at: number; result: PrepareSkillHomeOutput }>();
  const inflight = new Map<string, Promise<PrepareSkillHomeOutput>>();
  const generations = new Map<string, number>();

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

  function entry(spec: ProviderSpec, homePath: string, botId: string): ExperimentalPluginProviderEnvEntry {
    return { name: spec.envName, value: homePath, reason: `Bots Sidebar: isolated skill home for bot ${botId}` };
  }

  async function isolatedAncestorPin(thread: { parentThreadId: string | null; sourceThreadId: string | null }) {
    const pending = [thread.parentThreadId, thread.sourceThreadId].filter((threadId): threadId is string => Boolean(threadId));
    const seen = new Set<string>();
    for (let current = pending.shift(); current; current = pending.shift()) {
      if (seen.has(current)) continue;
      seen.add(current);
      if (store.skillHomePin(current)?.homePath) return true;
      const ancestor = await bb.sdk.threads.get({ threadId: current }).catch(() => null);
      if (ancestor?.parentThreadId && !seen.has(ancestor.parentThreadId)) pending.push(ancestor.parentThreadId);
      if (ancestor?.sourceThreadId && !seen.has(ancestor.sourceThreadId)) pending.push(ancestor.sourceThreadId);
    }
    return false;
  }

  async function resolveUnsafe(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    if (!ctx.threadId) return [];
    const spec = providerSpec(providerId);
    if (!spec) return [];
    const threadId = ctx.threadId;

    const existing = store.skillHomePin(threadId);
    if (existing) {
      if (!existing.homePath || existing.hostId !== ctx.hostId || existing.providerId !== providerId) return [];
      const bot = store.get(existing.botId);
      if (!bot) return [];
      const thread = ctx.projectId ? null : await bb.sdk.threads.get({ threadId });
      const projectId = ctx.projectId ?? thread?.projectId;
      if (!projectId) return [];
      await prepare(ctx.hostId, existing.botId, await selectedSkillNames(bb, bot, projectId));
      return [entry(spec, existing.homePath, existing.botId)];
    }

    const botId = await resolveOwner(threadId);
    if (!botId) return [];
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
    const pinned = store.pinSkillHome({ threadId, botId, hostId: ctx.hostId, providerId, homePath: prepared[spec.homeKey] });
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
    const providerIds = new Set(Object.keys(PROVIDERS));
    if (process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER) providerIds.add(process.env.BB_BOTS_TEST_SKILL_ENV_PROVIDER);
    for (const providerId of providerIds) {
      bb.providers.experimental_contributeEnv(providerId, (ctx) => resolve(providerId, ctx));
    }
  }

  return { register, resolve, invalidateBot };
}
