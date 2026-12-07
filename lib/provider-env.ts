import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";

export type ProviderEnvContributor = {
  providerIds(): readonly string[];
  resolve(providerId: string, ctx: ExperimentalPluginProviderEnvContext): Promise<readonly ExperimentalPluginProviderEnvEntry[]>;
};

/**
 * BB takes one environment resolver per plugin and provider, so the plugin's contributors (the bot's
 * skill view, the spawn guard) share one. They run side by side; the first to name a variable keeps it.
 */
export function registerProviderEnv(bb: BbPluginApi, contributors: readonly ProviderEnvContributor[]) {
  const byProvider = new Map<string, ProviderEnvContributor[]>();
  for (const contributor of contributors) {
    for (const providerId of contributor.providerIds()) {
      byProvider.set(providerId, [...byProvider.get(providerId) ?? [], contributor]);
    }
  }
  for (const [providerId, mine] of byProvider) {
    bb.providers.experimental_contributeEnv(providerId, async (ctx) => {
      const results = await Promise.allSettled(mine.map((contributor) => contributor.resolve(providerId, ctx)));
      const names = new Set<string>();
      const entries: ExperimentalPluginProviderEnvEntry[] = [];
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        for (const entry of result.value) {
          if (names.has(entry.name)) continue;
          names.add(entry.name);
          entries.push(entry);
        }
      }
      return entries;
    });
  }
}
