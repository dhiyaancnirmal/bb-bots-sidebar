import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** BOT-IA is frontend-only: every row is synthetic. The server exists because bb plugins need an entry. */
export default async function plugin(bb: BbPluginApi) {
  bb.log.info("botia prototype loaded");
}
