import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  hostContract,
  isSafeSkillName,
  WORKER_SKILL_HOME_MAX_KEEP_HASHES,
  WORKER_SKILL_HOME_MAX_SKILLS,
  type AdoptSessionsInput,
  type AdoptSessionsOutput,
  type PrepareSkillHomeInput,
  type PrepareSkillHomeOutput,
  type PrepareWorkerSkillHomeInput,
  type PrepareWorkerSkillHomeOutput,
} from "../host-contract";
import { isHiddenSkillEntry, USER_SKILL_SCOPES } from "./bot-skills";
import type { BotStore } from "./bot-store";
import { isRecord } from "./boundary";
import { DEFAULT_WORKER_CACHE_MAX_ENTRIES } from "./skill-home-fs";
import { extractPromptPreset, parsePromptSkills } from "./skills-guard-script";
import type { BotMetadata } from "../contract";

type EnvEntry = { name: string; value: string };
type ProviderView = (prepared: PrepareSkillHomeOutput) => EnvEntry[] | null;
type HostClient = {
  call(method: "prepareSkillHome", input: PrepareSkillHomeInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareSkillHomeOutput>;
  call(method: "prepareWorkerSkillHome", input: PrepareWorkerSkillHomeInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PrepareWorkerSkillHomeOutput>;
  call(method: "adoptSessions", input: AdoptSessionsInput, options: { hostId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<AdoptSessionsOutput>;
};

export type WorkerSkillSpec =
  | { kind: "skills"; skills: readonly string[] }
  | { kind: "preset"; presetName: string };

const WORKER_PIN_PREFIX = "worker_";
const WORKER_HASH_RE = /^[0-9a-f]{32}$/;
const ACTIVE_WORKER_PINS_KEY = "worker_active_skill_home_pins";
const MAX_THREAD_SPEC_CACHE = 2_000;
const MAX_ACTIVE_WORKER_PINS = 2_000;
const MAX_WORKER_ENV_CACHE_PER_HOST = DEFAULT_WORKER_CACHE_MAX_ENTRIES;
const MAX_WORKER_ENV_CACHE = 512;
// Cap unawaited SWR serving strictly below disk `DEFAULT_WORKER_CACHE_FRESH_MS` (10m) and
// `DEFAULT_WORKER_CACHE_MIN_AGE_MS` (60m) so a pruned `w_<hash>` is never handed out stale.
const DEFAULT_WORKER_MAX_SAFE_AGE_MS = 5 * 60 * 1000;
const HARD_WORKER_MAX_SAFE_AGE_MS = 30 * 60 * 1000;

const activeWorkerPinsSchema = z.record(
  z.string().min(1),
  z.object({ hostId: z.string().min(1), hash: z.string().regex(WORKER_HASH_RE) }).strict(),
);

export function isWorkerSkillHomeId(id: string): boolean {
  return id.startsWith(WORKER_PIN_PREFIX) && id.length > WORKER_PIN_PREFIX.length;
}

function workerHashFromPinId(botId: string): string | null {
  if (!botId.startsWith(WORKER_PIN_PREFIX)) return null;
  const hash = botId.slice(WORKER_PIN_PREFIX.length);
  return WORKER_HASH_RE.test(hash) ? hash : null;
}

function addBoundedSet<T>(set: Set<T>, value: T, limit: number) {
  if (set.has(value)) set.delete(value);
  else if (set.size >= limit) set.delete(set.values().next().value!);
  set.add(value);
}

function byteCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value!);
  map.set(key, value);
}

function extractVisiblePromptText(input: { blocks?: readonly unknown[]; text?: unknown }): string {
  const blocks = Array.isArray(input.blocks) ? input.blocks : [];
  let sawTextBlock = false;
  const visible: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    sawTextBlock = true;
    if (block.visibility === "agent-only") continue;
    visible.push(block.text);
  }
  if (sawTextBlock) return visible.join("\n");
  return typeof input.text === "string" ? input.text : "";
}

function parseWorkerSkillSpec(prompt: string): WorkerSkillSpec | null {
  if (!prompt.trim()) return null;
  const parsed = parsePromptSkills(prompt);
  if (parsed.skills.length > 0) return { kind: "skills", skills: parsed.skills };
  const presetName = extractPromptPreset(prompt);
  if (presetName) return { kind: "preset", presetName };
  return null;
}

function catalogSkillDirName(entry: { name: string; filePath: string }): string {
  const parts = entry.filePath.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1);
  const dir = leaf?.toLowerCase() === "skill.md" ? parts.at(-2) : undefined;
  if (dir && isSafeSkillName(dir)) return dir;
  return entry.name.includes(":") ? entry.name.split(":").at(-1) ?? entry.name : entry.name;
}

async function resolveWorkerSkillInput(
  bb: BbPluginApi,
  rawSkills: readonly string[],
  projectId: string | null,
): Promise<PrepareWorkerSkillHomeInput | null> {
  if (rawSkills.length === 0) return null;
  if (rawSkills.length > WORKER_SKILL_HOME_MAX_SKILLS) {
    bb.log.warn(`Worker brief names ${rawSkills.length} skills (max ${WORKER_SKILL_HOME_MAX_SKILLS}); falling back to normal host skill home`);
    return null;
  }
  let catalogSkills: Awaited<ReturnType<BbPluginApi["sdk"]["skills"]["list"]>>["skills"] | null = null;
  if (projectId) {
    try {
      catalogSkills = (await bb.sdk.skills.list({ projectId, environmentId: null })).skills;
    } catch {
      catalogSkills = null;
    }
  }
  const resolved = new Set<string>();
  let anyCatalogMatch = false;
  if (catalogSkills) {
    type Entry = (typeof catalogSkills)[number];
    const byFull = new Map<string, Entry[]>();
    const byShort = new Map<string, Entry[]>();
    for (const entry of catalogSkills) {
      const full = asciiLower(entry.name);
      const short = full.includes(":") ? full.split(":").at(-1)! : full;
      const fullList = byFull.get(full);
      if (fullList) fullList.push(entry);
      else byFull.set(full, [entry]);
      const shortList = byShort.get(short);
      if (shortList) shortList.push(entry);
      else byShort.set(short, [entry]);
    }
    for (const raw of rawSkills) {
      const key = asciiLower(raw);
      const matches = key.includes(":") ? byFull.get(key) : byShort.get(key);
      if (matches && matches.length > 0) {
        for (const match of matches) {
          if (isHiddenSkillEntry(match)) continue;
          anyCatalogMatch = true;
          if (!USER_SKILL_SCOPES.has(match.scope)) continue;
          const dirName = catalogSkillDirName(match);
          if (isSafeSkillName(dirName)) resolved.add(dirName);
        }
      } else if (isSafeSkillName(raw)) {
        // Unmatched names stay literal (never strip an unknown `ns:` prefix) so remote-host-only skills still link.
        resolved.add(raw);
      }
    }
  } else {
    for (const raw of rawSkills) {
      if (isSafeSkillName(raw)) resolved.add(raw);
    }
  }
  const skillNames = [...resolved].sort(byteCompare);
  if (skillNames.length > WORKER_SKILL_HOME_MAX_SKILLS) {
    bb.log.warn(`Worker skill resolution expanded to ${skillNames.length} skills (max ${WORKER_SKILL_HOME_MAX_SKILLS}); falling back to normal host skill home`);
    return null;
  }
  if (skillNames.length === 0 && !anyCatalogMatch) return null;
  return { skillNames, requireMatch: !anyCatalogMatch };
}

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
  maxSafeAgeMs,
  deadlineMs = DEADLINE_MS,
  hostClient,
}: {
  bb: BbPluginApi;
  store: BotStore;
  /** The bot whose skill view this thread runs in: its own conversation or routine run. Else null: the normal home. */
  skillBot: (threadId: string) => Promise<string | null>;
  now?: () => number;
  refreshMs?: number;
  /** Maximum age for returning a cached worker shadow home without awaiting a host refresh. */
  maxSafeAgeMs?: number;
  deadlineMs?: number;
  hostClient?: HostClient;
}) {
  const host: HostClient = hostClient ?? bb.hosts.experimental_client({ contract: hostContract });
  const safeWorkerAgeMs = Math.min(
    maxSafeAgeMs !== undefined && Number.isFinite(maxSafeAgeMs)
      ? Math.max(0, maxSafeAgeMs)
      : Math.min(refreshMs * 5, DEFAULT_WORKER_MAX_SAFE_AGE_MS),
    HARD_WORKER_MAX_SAFE_AGE_MS,
  );
  const refreshed = new Map<string, { at: number; result: PrepareSkillHomeOutput }>();
  const inflight = new Map<string, Promise<PrepareSkillHomeOutput>>();
  const workerRefreshed = new Map<string, { hostId: string; at: number; result: PrepareWorkerSkillHomeOutput }>();
  const workerInflight = new Map<string, Promise<PrepareWorkerSkillHomeOutput>>();
  const threadSpecs = new Map<string, WorkerSkillSpec | null>();
  const ambiguousThreads = new Set<string>();
  const activeWorkerPins = new Map<string, { hostId: string; hash: string }>();
  const generations = new Map<string, number>();
  const adopted = new Set<string>();

  // Hydrate persisted active worker pins from `bot_state` (no raw SQL / schema changes).
  if (typeof store.parsedState === "function") {
    try {
      const saved = store.parsedState(ACTIVE_WORKER_PINS_KEY, activeWorkerPinsSchema);
      if (saved) {
        for (const [threadId, pin] of Object.entries(saved)) {
          const storedPin = store.skillHomePin(threadId);
          if (!storedPin || !storedPin.homePath || storedPin.hostId !== pin.hostId || workerHashFromPinId(storedPin.botId) !== pin.hash) continue;
          setBounded(activeWorkerPins, threadId, pin, MAX_ACTIVE_WORKER_PINS);
        }
      }
    } catch {
      // Corrupt state falls back cleanly to live in-memory tracking.
    }
  }

  function persistActiveWorkerPins() {
    if (typeof store.setState !== "function") return;
    try {
      const snapshot: Record<string, { hostId: string; hash: string }> = {};
      for (const [threadId, pin] of activeWorkerPins) snapshot[threadId] = pin;
      store.setState(ACTIVE_WORKER_PINS_KEY, snapshot);
    } catch {
      // Non-fatal: in-memory tracking still protects active workers in this process.
    }
  }

  function trackActiveWorkerPin(threadId: string, hostId: string, hash: string) {
    if (!WORKER_HASH_RE.test(hash)) return;
    const prev = activeWorkerPins.get(threadId);
    if (prev && prev.hostId === hostId && prev.hash === hash) {
      // Keep MRU order in memory without issuing an extra SQLite write.
      activeWorkerPins.delete(threadId);
      activeWorkerPins.set(threadId, prev);
      return;
    }
    setBounded(activeWorkerPins, threadId, { hostId, hash }, MAX_ACTIVE_WORKER_PINS);
    persistActiveWorkerPins();
  }

  function untrackActiveWorkerPin(threadId: string) {
    if (!activeWorkerPins.delete(threadId)) return;
    persistActiveWorkerPins();
  }

  function activeHashesForHost(hostId: string): string[] {
    const entries = [...activeWorkerPins.values()];
    const seen = new Set<string>();
    const hashes: string[] = [];
    for (let i = entries.length - 1; i >= 0 && hashes.length < WORKER_SKILL_HOME_MAX_KEEP_HASHES; i -= 1) {
      const entry = entries[i]!;
      if (entry.hostId !== hostId || seen.has(entry.hash)) continue;
      seen.add(entry.hash);
      hashes.push(entry.hash);
    }
    return hashes;
  }

  function evictWorkerHashes(hostId: string, evictedHashes: readonly string[]) {
    if (evictedHashes.length === 0) return;
    const evicted = new Set(evictedHashes);
    for (const [key, entry] of [...workerRefreshed.entries()]) {
      if (entry.hostId === hostId && entry.result && evicted.has(entry.result.contentHash)) {
        workerRefreshed.delete(key);
      }
    }
  }

  function setWorkerCached(hostId: string, key: string, result: PrepareWorkerSkillHomeOutput) {
    workerRefreshed.delete(key);
    let hostCount = 0;
    let oldestForHost: string | undefined;
    for (const [existingKey, entry] of workerRefreshed) {
      if (entry.hostId === hostId) {
        if (oldestForHost === undefined) oldestForHost = existingKey;
        hostCount += 1;
      }
    }
    if (hostCount >= MAX_WORKER_ENV_CACHE_PER_HOST && oldestForHost !== undefined) {
      workerRefreshed.delete(oldestForHost);
    }
    if (workerRefreshed.size >= MAX_WORKER_ENV_CACHE) {
      workerRefreshed.delete(workerRefreshed.keys().next().value!);
    }
    workerRefreshed.set(key, { hostId, at: now(), result });
  }

  /**
   * Record a non-bot thread's initial brief after `message.dispatch` decides `proceed` so turn 1
   * skips `events.list`. If a second pending dispatch proceeds before status leaves `"pending"`,
   * drop the speculative entry and defer to authoritative `client/turn/requested` seq 1.
   */
  function noteDispatch(threadId: string, input: { blocks?: readonly unknown[]; text?: unknown }) {
    if (ambiguousThreads.has(threadId)) {
      threadSpecs.delete(threadId);
      return;
    }
    if (threadSpecs.has(threadId)) {
      threadSpecs.delete(threadId);
      addBoundedSet(ambiguousThreads, threadId, MAX_THREAD_SPEC_CACHE);
      return;
    }
    setBounded(threadSpecs, threadId, parseWorkerSkillSpec(extractVisiblePromptText(input)), MAX_THREAD_SPEC_CACHE);
  }

  /** Allow an archived worker thread's shadow skill home to be reclaimed once no live thread pins it. */
  function noteArchived(threadId: string) {
    untrackActiveWorkerPin(threadId);
  }

  /** Re-protect an unarchived worker thread's pinned shadow skill home from LRU/TTL pruning. */
  function noteUnarchived(threadId: string) {
    const pin = store.skillHomePin(threadId);
    const hash = pin?.homePath ? workerHashFromPinId(pin.botId) : null;
    if (pin && hash) trackActiveWorkerPin(threadId, pin.hostId, hash);
  }

  /** Drop cached worker skill-spec state and active-pin protection when a thread is deleted. */
  function forgetThread(threadId: string) {
    threadSpecs.delete(threadId);
    ambiguousThreads.delete(threadId);
    untrackActiveWorkerPin(threadId);
  }

  async function readWorkerSpec(threadId: string): Promise<WorkerSkillSpec | null> {
    if (threadSpecs.has(threadId)) return threadSpecs.get(threadId) ?? null;
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "asc",
      limit: "1",
    }).catch(() => null);
    if (!events || events.length === 0) return null;
    const first = events[0];
    const spec = first?.type === "client/turn/requested" && Array.isArray(first.data?.input)
      ? parseWorkerSkillSpec(extractVisiblePromptText({ blocks: first.data.input }))
      : null;
    ambiguousThreads.delete(threadId);
    setBounded(threadSpecs, threadId, spec, MAX_THREAD_SPEC_CACHE);
    return spec;
  }

  function workerCacheKey(hostId: string, projectId: string | null, spec: WorkerSkillSpec): string {
    if (spec.kind === "preset") return `p\0${hostId}\0${spec.presetName}`;
    const canonical = [...new Set(spec.skills.map(asciiLower))].sort(byteCompare).join("\0");
    return `w\0${hostId}\0${projectId ?? ""}\0${canonical}`;
  }

  function refreshWorker(hostId: string, projectId: string | null, spec: WorkerSkillSpec, key: string) {
    const running = workerInflight.get(key);
    if (running) return running;
    const call = (async () => {
      const baseInput: PrepareWorkerSkillHomeInput | null = spec.kind === "preset"
        ? { skillNames: [], presetName: spec.presetName }
        : await resolveWorkerSkillInput(bb, spec.skills, projectId);
      const keepHashes = baseInput ? activeHashesForHost(hostId) : [];
      const input: PrepareWorkerSkillHomeInput | null = baseInput
        ? { ...baseInput, ...(keepHashes.length > 0 ? { keepHashes } : {}) }
        : null;
      const result = input
        ? await host.call("prepareWorkerSkillHome", input, { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS })
        : null;
      if (result?.evictedHashes?.length) evictWorkerHashes(hostId, result.evictedHashes);
      setWorkerCached(hostId, key, result);
      return result;
    })();
    workerInflight.set(key, call);
    void call.finally(() => {
      if (workerInflight.get(key) === call) workerInflight.delete(key);
    }).catch(() => {});
    return call;
  }

  async function prepareWorker(hostId: string, projectId: string | null, spec: WorkerSkillSpec) {
    const key = workerCacheKey(hostId, projectId, spec);
    const cached = workerRefreshed.get(key);
    if (!cached) return refreshWorker(hostId, projectId, spec, key);
    const ageMs = now() - cached.at;
    if (ageMs >= safeWorkerAgeMs) return refreshWorker(hostId, projectId, spec, key);
    // Maintain true LRU order for active cache entries on the host.
    workerRefreshed.delete(key);
    workerRefreshed.set(key, cached);
    if (ageMs >= refreshMs) {
      refreshWorker(hostId, projectId, spec, key).catch((error: unknown) => {
        bb.log.warn(`Worker skill-home refresh on host ${hostId} failed; keeping its last view: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return cached.result;
  }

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

  function entries(view: readonly EnvEntry[], reason: string): ExperimentalPluginProviderEnvEntry[] {
    return view.map((entry) => ({ ...entry, reason }));
  }

  async function isolatedAncestorPin(thread: { parentThreadId: string | null; sourceThreadId: string | null }) {
    const pending = [thread.parentThreadId, thread.sourceThreadId].filter((threadId): threadId is string => Boolean(threadId));
    const seen = new Set<string>();
    for (let current = pending.shift(); current && seen.size < 64; current = pending.shift()) {
      if (seen.has(current)) continue;
      seen.add(current);
      const pin = store.skillHomePin(current);
      if (pin?.homePath && !isWorkerSkillHomeId(pin.botId) && providerView(pin.providerId)) return true;
      const ancestor = await bb.sdk.threads.get({ threadId: current }).catch(() => null);
      if (ancestor?.parentThreadId && !seen.has(ancestor.parentThreadId)) pending.push(ancestor.parentThreadId);
      if (ancestor?.sourceThreadId && !seen.has(ancestor.sourceThreadId)) pending.push(ancestor.sourceThreadId);
    }
    return false;
  }

  async function resolveWorker(
    providerId: string,
    ctx: ExperimentalPluginProviderEnvContext,
    view: ProviderView,
    threadId: string,
    existing: ReturnType<BotStore["skillHomePin"]>,
    ours: boolean,
  ): Promise<readonly ExperimentalPluginProviderEnvEntry[]> {
    if (existing && !ours) return [];
    const spec = await readWorkerSpec(threadId);
    if (!spec) return [];
    const projectId = ctx.projectId ?? (await bb.sdk.threads.get({ threadId }).catch(() => null))?.projectId ?? null;
    const prepared = await prepareWorker(ctx.hostId, projectId, spec);
    if (!prepared) return [];
    const env = view(prepared);
    if (!env?.length) return [];
    const workerId = `${WORKER_PIN_PREFIX}${prepared.contentHash}`;
    const homePath = env[0]!.value;
    if (existing) {
      if (existing.botId !== workerId || existing.homePath !== homePath) store.moveSkillHome(threadId, workerId, homePath);
    } else {
      const pinned = store.pinSkillHome({ threadId, botId: workerId, hostId: ctx.hostId, providerId, homePath });
      if (pinned.hostId !== ctx.hostId || pinned.providerId !== providerId || !pinned.homePath) return [];
    }
    trackActiveWorkerPin(threadId, ctx.hostId, prepared.contentHash);
    return entries(env, `Bots Sidebar: only worker's declared skills (${workerId})`);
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

    // A bot's own threads (its conversation and routine runs) get the bot's selected-skill view.
    // Every other thread (subagents, preset workers, unparented CLI spawns) gets a cached,
    // content-hashed shadow skill home scoped to its initial brief's `Skills:` / `Preset:` line
    // (plus user-only `/` skills), or falls back to the normal host setup when none is declared.
    const botId = await skillBot(threadId);
    if (!botId) return resolveWorker(providerId, ctx, view, threadId, existing, Boolean(ours));
    untrackActiveWorkerPin(threadId);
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
    return entries(env, `Bots Sidebar: only bot ${botId}'s selected skills`);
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

  return { providerIds, resolve, invalidateBot, noteDispatch, noteArchived, noteUnarchived, forgetThread };
}
