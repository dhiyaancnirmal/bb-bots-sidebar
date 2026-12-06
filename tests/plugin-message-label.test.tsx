// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { PluginMessageLabelLine } from "../components/plugin-message-label";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const user = (id: string, initiator: "user" | "agent" = "user") => ({ id, threadId: "thr_lead", role: "user" as const, initiator, messageSeq: 1, createdAt: 1, turnId: null });
const rpc = { plugin_message_labels: ({ keys }: { keys: string[] }) => Object.fromEntries(keys.map((key) => [key, key.endsWith(":3") ? { kind: "worker-board", label: "Worker board · automatic" } : null])) } as never;

it("is registered above messages", () => {
  expect(app.messageMetadata.map((entry) => [entry.id, entry.placement])).toContainEqual(["plugin-message-label", "above"]);
});

it("labels only the message the server names, and never carries a label to another message in the same slot", async () => {
  const slot = renderSlot({ component: PluginMessageLabelLine }, { message: user("thr_lead:user-seed:3") }, { rpc });
  await screen.findByText("Worker board · automatic");
  slot.lifecycle.rerender(<PluginMessageLabelLine message={user("thr_lead:user-seed:7")} />);
  expect(screen.queryByText("Worker board · automatic")).toBeNull();
  await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "plugin_message_labels")).toHaveLength(2));
  expect(screen.queryByText("Worker board · automatic")).toBeNull();
});

it("never asks about a message BB already attributes", async () => {
  const slot = renderSlot({ component: PluginMessageLabelLine }, { message: user("thr_lead:user-seed:9", "agent") }, { rpc });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.inspection.rpcCalls).toHaveLength(0);
});
