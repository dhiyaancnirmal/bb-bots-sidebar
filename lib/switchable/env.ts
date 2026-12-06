// Per-harness env isolation for the bots-switchable bridge.
//
// unified-pool contributes every servable harness's routing to `bots-switchable` at once,
// each under its own prefix (BB_SWITCH_CLAUDE_ANTHROPIC_AUTH_TOKEN, BB_SWITCH_CODEX_…).
// The bridge runs one child at a time, and that child gets only its own harness's vars with
// the prefix stripped. No child ever sees another harness's prefixed vars, so Claude never
// sees Codex's token and vice versa.
import { HARNESSES, HARNESS_SPECS, type AcpLaunch, type Harness } from "./harnesses";

export const SWITCH_ENV_PREFIX: Readonly<Record<Harness, string>> = {
  claude: "BB_SWITCH_CLAUDE_",
  codex: "BB_SWITCH_CODEX_",
  antigravity: "BB_SWITCH_ANTIGRAVITY_",
  devin: "BB_SWITCH_DEVIN_",
};
const ANY_SWITCH_PREFIX = "BB_SWITCH_";

/**
 * Names the bridge never maps into a child, whatever arrives under a prefix: a per-bot
 * CLAUDE_CONFIG_DIR or CODEX_HOME would move the harness off its own sign-in (AGENTS.md).
 */
export const FORBIDDEN_CHILD_ENV = new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isSwitchEnvName(name: string): boolean {
  return name.startsWith(ANY_SWITCH_PREFIX);
}

/** Removes every BB_SWITCH_* entry. Returns the removed entries. */
export function takeSwitchEnv(env: Record<string, string | undefined>): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    if (!isSwitchEnvName(name)) continue;
    const value = env[name];
    if (typeof value === "string") taken[name] = value;
    delete env[name];
  }
  return taken;
}

/** `harness`'s own vars from a prefixed set, unprefixed, minus the forbidden names. */
export function harnessEnv(harness: Harness, prefixed: Readonly<Record<string, string>>): Record<string, string> {
  const prefix = SWITCH_ENV_PREFIX[harness];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(prefixed)) {
    if (!name.startsWith(prefix)) continue;
    const bare = name.slice(prefix.length);
    // A sibling prefix can never match here (CLAUDE_ is not a prefix of CODEX_ and so on),
    // but a bare name that is itself switch-prefixed would leak through a second hop.
    if (!ENV_NAME.test(bare) || isSwitchEnvName(bare) || FORBIDDEN_CHILD_ENV.has(bare)) continue;
    out[bare] = value;
  }
  return out;
}

/**
 * Unprefixed names that steer one harness's sign-in or routing. A child never sees a sibling's,
 * from any source: the bridge's own environment, the request, or the launch spec.
 */
export const HARNESS_ROUTING: Readonly<Record<Harness, RegExp>> = {
  claude: /^(ANTHROPIC_|CLAUDE_)/,
  codex: /^(OPENAI_|CODEX_)/,
  antigravity: /^(ANTIGRAVITY_|AGY_|GEMINI_)/,
  devin: /^(DEVIN_|WINDSURF_)/,
};
/**
 * Pool routing that arrives unprefixed belongs to whichever provider BB launched the bridge or the
 * request for, never to a switchable child: a child gets pool routing only through its own
 * BB_SWITCH_<HARNESS>_* mapping.
 */
const POOL_ROUTING = /^(BB_UNIFIED_POOL_|BB_ACCOUNT_POOL_PARENT_)/;

/** Which harness an unprefixed name routes, "pool" for pool routing, null for anything else. */
export function routingOwner(name: string): Harness | "pool" | null {
  if (POOL_ROUTING.test(name)) return "pool";
  for (const harness of HARNESSES) if (HARNESS_ROUTING[harness].test(name)) return harness;
  return null;
}

/** May `harness`'s child see this unprefixed name from an inherited, request or launch source? */
function allowedFor(harness: Harness, name: string): boolean {
  if (!ENV_NAME.test(name) || isSwitchEnvName(name) || FORBIDDEN_CHILD_ENV.has(name)) return false;
  const owner = routingOwner(name);
  return owner === null || owner === harness;
}

/**
 * Removes every harness-routing and pool-routing entry (and the forbidden names) from the bridge's
 * own environment, so no child inherits them. Returns what was removed; childLaunch hands each
 * child back only its own harness's entries.
 */
export function takeRoutingEnv(env: Record<string, string | undefined>): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    if (routingOwner(name) === null && !FORBIDDEN_CHILD_ENV.has(name)) continue;
    const value = env[name];
    if (typeof value === "string" && !FORBIDDEN_CHILD_ENV.has(name)) taken[name] = value;
    delete env[name];
  }
  return taken;
}

export type ChildLaunch = {
  /** The request's envVars, fenced to this harness (no BB_SWITCH_*, no sibling or pool routing). */
  envVars: Record<string, string> | undefined;
  /** The launch spec with this harness's inherited sign-in and unprefixed pooled vars merged into `env`. */
  acpLaunchSpec: AcpLaunch;
  pooled: boolean;
};

/**
 * The launch a child of `harness` gets. `fromRequest` is the request's `envVars` (BB's
 * contributed env); `fromProcess` holds any BB_SWITCH_* the bridge process itself inherited and
 * `processRouting` its harness and pool routing (both taken out of process.env at start so no
 * child inherits them). The child's environment is process.env, then the launch env, then
 * envVars, so every source is fenced the same way and the harness's own mapped vars win.
 */
export function childLaunch(
  harness: Harness,
  launch: AcpLaunch,
  fromRequest: Readonly<Record<string, string>> | undefined,
  fromProcess: Readonly<Record<string, string>> = {},
  processRouting: Readonly<Record<string, string>> = {},
): ChildLaunch {
  const prefixed: Record<string, string> = { ...fromProcess };
  for (const [name, value] of Object.entries(fromRequest ?? {})) if (isSwitchEnvName(name)) prefixed[name] = value;
  const own = harnessEnv(harness, prefixed);
  const envVars: Record<string, string> = {};
  for (const [name, value] of Object.entries(fromRequest ?? {})) {
    // A mapped var must not be overridden by an unprefixed one the request carries.
    if (allowedFor(harness, name) && !(name in own)) envVars[name] = value;
  }
  const spec = HARNESS_SPECS[harness];
  const pooled = Boolean(spec.pooledMarker && own[spec.pooledMarker]);
  // The launcher swap applies only to the default command; an explicit override is the user's call.
  const command = pooled && spec.pooledCommand && launch.command === spec.acpLaunchSpec.command ? spec.pooledCommand : launch.command;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(processRouting)) if (allowedFor(harness, name)) env[name] = value;
  for (const [name, value] of Object.entries(launch.env)) if (allowedFor(harness, name)) env[name] = value;
  return {
    envVars: fromRequest === undefined ? undefined : envVars,
    acpLaunchSpec: { ...launch, command, args: [...launch.args], env: { ...env, ...own } },
    pooled,
  };
}

/** Every prefix the bridge recognises, for tests and diagnostics. */
export const SWITCH_PREFIXES = HARNESSES.map((harness) => SWITCH_ENV_PREFIX[harness]);
