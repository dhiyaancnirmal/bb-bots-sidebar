// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, waitFor } from "@testing-library/react";
import type { ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "./sidebar-host";

// BB's ThreadChat renders a segment's transcript and, inside it, this plugin's slot again for
// that segment's own first message. The double does the same so nesting is exercised.
const nestedSlot = vi.hoisted(() => ({ component: null as null | ((props: { message: unknown }) => unknown) }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, ThreadChat: ({ threadId }: { threadId: string }) => createElement("div", { "data-chat": threadId },
    nestedSlot.component ? createElement(nestedSlot.component as never, { message: { id: `${threadId}-first`, threadId, role: "user", messageSeq: 1, createdAt: 1, turnId: null } }) : null) };
});
const { EarlierSegmentsAboveMessage } = await import("../components/earlier-segments");
nestedSlot.component = EarlierSegmentsAboveMessage as never;
afterEach(cleanup);

const segments = {
  botId: "bot", anchorMessageId: "anchor", anchorMessageIds: ["anchor", "reply"], anchorFinal: true, newestThreadId: "c",
  earlier: [
    { threadId: "a", title: "First part", divider: { kind: "switch" as const, label: "Claude Code → Codex · handoff", reason: "manual" as const, at: 1 } },
    { threadId: "b", title: "Second part", divider: { kind: "switch" as const, label: "Codex → Claude Code · usage limit", reason: "usage-limit" as const, at: 2 } },
  ],
};
const message = (id: string, role: "user" | "assistant" = "user") => ({ message: { id, threadId: "c", role, messageSeq: 1, createdAt: 1, turnId: null } }) as ExperimentalMessageMetadataProps;
const rpc = { conversation_segments: ({ threadId }: { threadId: string }) => threadId === "c" ? segments : { ...segments, earlier: [] } } as never;

it("renders every earlier segment, oldest first, each followed by its divider, above the anchor message only", async () => {
  const slot = renderSlot({ component: EarlierSegmentsAboveMessage }, message("anchor"), { rpc });
  const history = await slot.findByLabelText("Earlier in this conversation");
  const order = Array.from(history.querySelectorAll("[data-chat], [role='separator']")).map((node) => node.getAttribute("data-chat") ?? node.getAttribute("aria-label"));
  expect(order).toEqual(["a", "Claude Code → Codex · handoff", "b", "Codex → Claude Code · usage limit"]);
  // The segments' own first messages do not render the history again.
  expect(slot.container.querySelectorAll("[aria-label='Earlier in this conversation']")).toHaveLength(1);
});

it("renders nothing above messages after the first turn", async () => {
  const other = renderSlot({ component: EarlierSegmentsAboveMessage }, message("later"), { rpc });
  // The read for thread c is shared with the test above; give it a turn to land.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(other.container.querySelector("[data-chat]")).toBeNull();
});

it("sits above the first-turn message BB shows: the reply when the handoff was agent-only", async () => {
  // Agent-only handoff: BB shows no user bubble and folds the reply's opening, so only "reply" mounts.
  const reply = renderSlot({ component: EarlierSegmentsAboveMessage }, message("reply", "assistant"), { rpc });
  expect(await reply.findByLabelText("Earlier in this conversation")).toBeTruthy();
  // When an earlier first-turn message mounts too, the history moves above it and appears once.
  const anchor = renderSlot({ component: EarlierSegmentsAboveMessage }, message("anchor"), { rpc });
  expect(await anchor.findByLabelText("Earlier in this conversation")).toBeTruthy();
  await waitFor(() => expect(reply.container.querySelector("[aria-label='Earlier in this conversation']")).toBeNull());
});
