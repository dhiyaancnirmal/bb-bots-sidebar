import { afterEach, describe, expect, it } from "vitest";
import { backend } from "./backend-fixture";
import { frameWorkerBoardMessage } from "../lib/worker-board-server";
import { frameBotMessageParts } from "../lib/bots-cli";

// BOT-39: a message this plugin sent without a sender is labelled so it does not read as
// Dhiyaan's. The label comes from the turn request event behind BB's message id.
const instances: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((host) => host.harness.lifecycle.dispose())); });

type Input = { type: "text"; text: string; mentions: never[]; visibility?: "agent-only" }[];
const botParts = (sender: Parameters<typeof frameBotMessageParts>[0]) => {
  const parts = frameBotMessageParts(sender, "Can you review PR 12?");
  return [{ type: "text", text: parts.visible, mentions: [] }, { type: "text", text: parts.agentOnly, mentions: [], visibility: "agent-only" }] as Input;
};
const turn = (seq: number, input: Input, extra: Record<string, unknown> = {}) => ({
  type: "client/turn/requested", seq, data: { originPluginId: "bots-sidebar", initiator: "user", senderThreadId: null, input, ...extra },
});

async function labels(events: unknown[], keys: string[]) {
  const host = await backend(); instances.push(host);
  host.turnEvents.set("thr_lead", events);
  return host.harness.behavior.callRpc("plugin_message_labels" as never, { keys } as never) as Promise<Record<string, unknown>>;
}

describe("labels for messages the plugin sent", () => {
  it("labels the worker board and a sender-less bot message, read from the real frames", async () => {
    const result = await labels([
      turn(3, frameWorkerBoardMessage("Done: BOT-36 #43") as Input),
      { type: "turn/started", seq: 4, data: {} },
      turn(9, botParts(null)),
    ], ["thr_lead:user-seed:3", "thr_lead:user-seed:9"]);
    expect(result).toEqual({
      "thr_lead:user-seed:3": { kind: "worker-board", label: "Worker board · automatic" },
      "thr_lead:user-seed:9": { kind: "bot-message", label: "Sent with bb bots message" },
    });
  });

  it("never labels Dhiyaan's words, another plugin's send, a send BB already attributes, or an unknown id", async () => {
    const own = [{ type: "text", text: "Fix the login bug", mentions: [] }, { type: "text", text: "[bb-bot-start:abc]\nThis conversation belongs to bot Atlas.", mentions: [], visibility: "agent-only" }] as Input;
    const visibleMarker = [{ type: "text", text: "[worker board] typed by hand", mentions: [] }] as Input;
    const result = await labels([
      turn(1, own), // a bot start or failover resend: our origin, his words
      turn(2, visibleMarker), // the marker in a visible part
      turn(3, frameWorkerBoardMessage("Done") as Input, { originPluginId: "other-plugin" }),
      turn(4, botParts({ threadId: "thr_sender", bot: null }), { initiator: "agent", senderThreadId: "thr_sender" }), // BB draws "Message from …"
      turn(6, frameWorkerBoardMessage("Done") as Input, { originPluginId: null }), // Dhiyaan's composer
    ], ["thr_lead:user-seed:1", "thr_lead:user-seed:2", "thr_lead:user-seed:3", "thr_lead:user-seed:4", "thr_lead:user-seed:5", "thr_lead:user-seed:6", "thr_lead:assistant:6", "garbage"]);
    expect(Object.values(result)).toEqual(Array(8).fill(null));
  });
});
