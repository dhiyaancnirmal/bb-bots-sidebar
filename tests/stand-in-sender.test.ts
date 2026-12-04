// BOT-55 review of BOT-50: the bare `bb bots message` stand-in sender. The reviewer's tests, minus their debug logging.
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, request } from "./backend-fixture";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

async function setup(environmentId: string | null) {
  const host = await backend();
  hosts.push(host);
  const bot = await host.create("Atlas");
  const recipient = makeThreadResponse({ id: "recipient", projectId: "project", environmentId, status: environmentId ? "idle" : "pending" });
  host.threads.set(recipient.id, recipient);
  host.store.bind(recipient.id, bot.id);
  const send = vi.fn(async () => ({ ok: true, delivery: "sent" }));
  host.harness.inspection.sdk.stub("threads.send", send);
  const message = () => host.harness.behavior.runCli(["message", bot.id, "Review"]);
  return { host, message, send };
}

it("can message a pending bound bot conversation on the first bare CLI use", async () => {
  const host = await backend();
  hosts.push(host);
  const bot = await host.create("Scheduled");
  const { threadId } = await host.harness.behavior.callRpc("conversation_create", {
    botId: bot.id, request: { ...request(), sendAt: Date.now() + 60_000 },
  }) as { threadId: string };
  expect(host.threads.get(threadId)?.environmentId).toBeNull();
  expect(host.queuedMessages.get(threadId)).toHaveLength(1);
  host.harness.inspection.sdk.stub("threads.send", async () => ({ ok: true, delivery: "sent" }));
  const result = await host.harness.behavior.runCli(["message", bot.id, "Review"]);
  expect(result.exitCode).toBe(0);
});

it("reuses the single existing stand-in after a temporary BB lookup error", async () => {
  const { host, message, send } = await setup("workspace-1");
  await message();
  const existing = host.store.standInSender.get()!;
  let failOnce = true;
  host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === existing && failOnce) {
      failOnce = false;
      throw new Error("HTTP 503: temporarily unavailable");
    }
    return host.threads.get(threadId);
  });
  await message();
  expect(send).toHaveBeenCalledTimes(2);
  const standIns = [...host.threads.values()].filter((thread) => thread.title === "bb bots message");
  expect(standIns.map((thread) => thread.id)).toEqual([existing]);
});

it("coalesces concurrent first sends and cleans up the stand-in before delivery", async () => {
  const { host, message } = await setup("workspace-1");
  const results = await Promise.all([message(), message()]);
  expect(results.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
  const standIns = [...host.threads.values()].filter((thread) => thread.title === "bb bots message");
  expect(standIns).toHaveLength(1);
  const [standIn] = standIns;
  expect(standIn!.visibility).toBe("hidden");
  expect(standIn!.archivedAt).not.toBeNull();
  expect(host.queuedMessages.get(standIn!.id)).toEqual([]);
  expect(host.spawnInputs.some(({ threadId }) => threadId === standIn!.id)).toBe(false);
  expect(host.store.owner(standIn!.id)).toBeNull();
});
