import os from "node:os";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./host-contract";
import { prepareSkillHomeFs } from "./lib/skill-home-fs";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    prepareSkillHome: (input, context) => prepareSkillHomeFs({
      baseDir: path.join(context.experimental_paths.dataDir, "skill-homes"),
      realHome: os.homedir(),
      botId: input.botId,
      skillNames: input.skillNames,
    }),
  },
});
