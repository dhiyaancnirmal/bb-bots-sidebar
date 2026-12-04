// BOT-55's guard repro: senderless sends that a text search missed. tests/plugin-sends.test.ts must flag every one.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const input = [{ type: "text" as const, text: "Reminder", mentions: [] }];

export const destructured = (bb: BbPluginApi, threadId: string) => { const { send } = bb.sdk.threads; return send({ threadId, mode: "queue-if-active", input }); };
export const renamed = (bb: BbPluginApi, threadId: string) => { const { send: deliver } = bb.sdk.threads; return deliver({ threadId, mode: "queue-if-active", input }); };
export const element = (bb: BbPluginApi, threadId: string) => bb.sdk.threads["send"]({ threadId, mode: "queue-if-active", input });
export const alias = (bb: BbPluginApi, threadId: string) => { const area = bb.sdk.threads; const go = area.send; return go({ threadId, mode: "queue-if-active", input }); };
