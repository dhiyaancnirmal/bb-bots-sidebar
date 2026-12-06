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

export type ChildLaunch = {
  /** The request's envVars with every BB_SWITCH_* entry removed. */
  envVars: Record<string, string> | undefined;
  /** The launch spec with this harness's unprefixed pooled vars merged into `env`. */
  acpLaunchSpec: AcpLaunch;
  pooled: boolean;
};

/**
 * The launch a child of `harness` gets. `fromRequest` is the request's `envVars` (BB's
 * contributed env); `fromProcess` holds any BB_SWITCH_* the bridge process itself inherited
 * (taken out of process.env at start so no child inherits them).
 */
export function childLaunch(
  harness: Harness,
  launch: AcpLaunch,
  fromRequest: Readonly<Record<string, string>> | undefined,
  fromProcess: Readonly<Record<string, string>> = {},
): ChildLaunch {
  const envVars: Record<string, string> = {};
  const prefixed: Record<string, string> = { ...fromProcess };
  for (const [name, value] of Object.entries(fromRequest ?? {})) {
    if (isSwitchEnvName(name)) prefixed[name] = value;
    else envVars[name] = value;
  }
  const own = harnessEnv(harness, prefixed);
  const spec = HARNESS_SPECS[harness];
  const pooled = Boolean(spec.pooledMarker && own[spec.pooledMarker]);
  // The launcher swap applies only to the default command; an explicit override is the user's call.
  const command = pooled && spec.pooledCommand && launch.command === spec.acpLaunchSpec.command ? spec.pooledCommand : launch.command;
  const baseEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(launch.env)) {
    if (!isSwitchEnvName(name) && !FORBIDDEN_CHILD_ENV.has(name)) baseEnv[name] = value;
  }
  return {
    envVars: fromRequest === undefined ? undefined : envVars,
    acpLaunchSpec: { ...launch, command, args: [...launch.args], env: { ...baseEnv, ...own } },
    pooled,
  };
}

/** Every prefix the bridge recognises, for tests and diagnostics. */
export const SWITCH_PREFIXES = HARNESSES.map((harness) => SWITCH_ENV_PREFIX[harness]);
