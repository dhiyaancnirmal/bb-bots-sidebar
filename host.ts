import os from "node:os";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./host-contract";
import { adoptProviderSessionsFs, prepareSkillHomeFs, prepareWorkerSkillHomeFs } from "./lib/skill-home-fs";
import { prepareSpawnGuardFs } from "./lib/spawn-guard-fs";
import { switchableProviderBridge } from "./lib/switchable/host-bridge";

/** The bots-switchable provider (one thread, four harnesses). BB loads it by this export name. */
export const experimental_providerBridge = switchableProviderBridge;

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    prepareSkillHome: (input, context) => prepareSkillHomeFs({
      baseDir: path.join(context.experimental_paths.dataDir, "skill-homes"),
      realHome: os.homedir(),
      botId: input.botId,
      skillNames: input.skillNames,
      env: process.env,
    }),
    prepareWorkerSkillHome: (input, context) => prepareWorkerSkillHomeFs({
      baseDir: path.join(context.experimental_paths.dataDir, "skill-homes"),
      realHome: os.homedir(),
      skillNames: input.skillNames,
      ...(input.presetName !== undefined ? { presetName: input.presetName } : {}),
      ...(input.requireMatch !== undefined ? { requireMatch: input.requireMatch } : {}),
      ...(input.keepHashes !== undefined ? { keepHashes: input.keepHashes } : {}),
      env: process.env,
    }),
    adoptSessions: (input, context) => adoptProviderSessionsFs({
      baseDir: path.join(context.experimental_paths.dataDir, "skill-homes"),
      realHome: os.homedir(),
      providerId: input.providerId,
      homePath: input.homePath,
    }),
    // The host worker's BB_CLI is the daemon's own `bb`, the one the wrapper hands commands to.
    prepareSpawnGuard: (_input, context) => prepareSpawnGuardFs({
      baseDir: context.experimental_paths.dataDir,
      env: process.env,
    }),
  },
});
