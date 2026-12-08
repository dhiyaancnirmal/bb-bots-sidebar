import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";

export type ProviderEnvContributor = {
  providerIds(): readonly string[];
  resolve(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]>;
};

const DEFAULT_RESOLVER_DEADLINE_MS = 1_900;

/**
 * BB takes one environment resolver per plugin and provider, so the plugin's contributors (the bot's
 * skill view, the spawn guard) share one. They run side by side; the first to name a variable keeps it.
 * An outer deadline well under BB's 5s cap keeps any stalled contributor from dropping fast entries or
 * triggering a handler timeout error.
 */
export function registerProviderEnv(
  bb: BbPluginApi,
  contributors: readonly ProviderEnvContributor[],
  options: { deadlineMs?: number } = {},
) {
  const deadlineMs = options.deadlineMs ?? DEFAULT_RESOLVER_DEADLINE_MS;
  const byProvider = new Map<string, ProviderEnvContributor[]>();
  for (const contributor of contributors) {
    for (const providerId of contributor.providerIds()) {
      byProvider.set(providerId, [...byProvider.get(providerId) ?? [], contributor]);
    }
  }
  for (const [providerId, mine] of byProvider) {
    bb.providers.experimental_contributeEnv(providerId, async (ctx) => {
      const resolved = new Array<readonly ExperimentalPluginProviderEnvEntry[] | undefined>(mine.length);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const all = Promise.all(mine.map((contributor, index) =>
          Promise.resolve(contributor.resolve(providerId, ctx)).then(
            (value) => { resolved[index] = value; },
            () => undefined,
          ),
        ));
        const budget = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, deadlineMs);
        });
        await Promise.race([all, budget]);
      } finally {
        clearTimeout(timer);
      }
      const names = new Set<string>();
      const entries: ExperimentalPluginProviderEnvEntry[] = [];
      for (const list of resolved) {
        if (!list) continue;
        for (const entry of list) {
          if (names.has(entry.name)) continue;
          names.add(entry.name);
          entries.push(entry);
        }
      }
      return entries;
    });
  }
}
