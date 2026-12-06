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
export const isSwitchEnvName = (name: string) => name.startsWith("BB_SWITCH_");

/**
 * Names the bridge never maps into a child, whatever arrives under a prefix: a per-bot
 * CLAUDE_CONFIG_DIR or CODEX_HOME would move the harness off its own sign-in (AGENTS.md).
 */
const FORBIDDEN_CHILD_ENV = new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A bare name that is itself switch-prefixed would leak through a second hop. */
const mappable = (name: string) => ENV_NAME.test(name) && !isSwitchEnvName(name) && !FORBIDDEN_CHILD_ENV.has(name);

/** Removes every entry whose name `take` selects; returns the removed string values it keeps. */
function takeEnv(env: Record<string, string | undefined>, take: (name: string) => boolean, keep: (name: string) => boolean = () => true) {
  const taken: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!take(name)) continue;
    if (value !== undefined && keep(name)) taken[name] = value;
    Reflect.deleteProperty(env, name);
  }
  return taken;
}

/** Removes every BB_SWITCH_* entry. Returns the removed entries. */
export const takeSwitchEnv = (env: Record<string, string | undefined>) => takeEnv(env, isSwitchEnvName);

/** `harness`'s own vars from a prefixed set, unprefixed, minus the forbidden names. */
export function harnessEnv(harness: Harness, prefixed: Readonly<Record<string, string>>): Record<string, string> {
  const prefix = SWITCH_ENV_PREFIX[harness];
  return Object.fromEntries(Object.entries(prefixed)
    .filter(([name]) => name.startsWith(prefix) && mappable(name.slice(prefix.length)))
    .map(([name, value]) => [name.slice(prefix.length), value]));
}

/**
 * Unprefixed names that steer one harness's sign-in or routing. A child never sees a sibling's,
 * from any source: the bridge's own environment, the request, or the launch spec.
 */
const HARNESS_ROUTING: Readonly<Record<Harness, RegExp>> = {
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
  return HARNESSES.find((harness) => HARNESS_ROUTING[harness].test(name)) ?? null;
}

/** May `harness`'s child see this unprefixed name from an inherited, request or launch source? */
function allowedFor(harness: Harness, name: string): boolean {
  const owner = routingOwner(name);
  return mappable(name) && (owner === null || owner === harness);
}

/**
 * Removes every harness-routing and pool-routing entry (and the forbidden names) from the bridge's
 * own environment, so no child inherits them. Returns what was removed; childLaunch hands each
 * child back only its own harness's entries.
 */
export const takeRoutingEnv = (env: Record<string, string | undefined>) =>
  takeEnv(env, (name) => routingOwner(name) !== null || FORBIDDEN_CHILD_ENV.has(name), (name) => !FORBIDDEN_CHILD_ENV.has(name));

/**
 * The launch a child of `harness` gets. `fromRequest` is the request's `envVars` (BB's
 * contributed env); `fromProcess` holds any BB_SWITCH_* the bridge process itself inherited and
 * `processRouting` its harness and pool routing (both taken out of process.env at start so no
 * child inherits them). The child's environment is process.env, then the launch env, then
 * envVars, so every source is fenced the same way and the harness's own mapped vars win.
 * `envVars` is the request's envVars fenced to this harness (no BB_SWITCH_*, no sibling or pool
 * routing); the launch spec carries this harness's inherited sign-in and pooled vars in `env`.
 */
export function childLaunch(
  harness: Harness,
  launch: AcpLaunch,
  fromRequest: Readonly<Record<string, string>> | undefined,
  fromProcess: Readonly<Record<string, string>> = {},
  processRouting: Readonly<Record<string, string>> = {},
) {
  const request = Object.entries(fromRequest ?? {});
  const own = harnessEnv(harness, { ...fromProcess, ...Object.fromEntries(request.filter(([name]) => isSwitchEnvName(name))) });
  // A mapped var must not be overridden by an unprefixed one the request carries.
  const envVars = Object.fromEntries(request.filter(([name]) => allowedFor(harness, name) && !(name in own)));
  const { pooled: launcher, acpLaunchSpec } = HARNESS_SPECS[harness];
  const pooled = launcher !== undefined && (own[launcher.marker] ?? "") !== "";
  // The launcher swap applies only to the default command; an explicit override is the user's call.
  const command = launcher && pooled && launch.command === acpLaunchSpec.command ? launcher.command : launch.command;
  const env = Object.fromEntries([...Object.entries(processRouting), ...Object.entries(launch.env)].filter(([name]) => allowedFor(harness, name)));
  return {
    envVars: fromRequest === undefined ? undefined : envVars,
    acpLaunchSpec: { ...launch, command, args: [...launch.args], env: { ...env, ...own } },
    pooled,
  };
}
