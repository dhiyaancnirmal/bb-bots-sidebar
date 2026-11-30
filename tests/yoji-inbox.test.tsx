// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderSlot } from "./sidebar-host";
import { bot, personalProjectId, thread } from "./fixtures";
import { rpcContract, type BotMetadata } from "../contract";
import type { BoardChannel, BoardDecision } from "../lib/swarm-board-schema";
import { buildInboxItems, inboxCounts, visibleInboxItems } from "../lib/inbox-view";
import { DecisionCard, decisionResolutionNote, isImageAttachment } from "../components/inbox/decision-card";
import { InboxPage, InboxView } from "../components/inbox/inbox-page";
import { DecisionCardThreadBanner } from "../components/inbox/decision-card-banner";

afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const orion: BotMetadata = { ...bot, id: "orion", name: "Orion", role: "Product captain", mainThreadId: null };
const channel: BoardChannel = {
  id: "channel-decisions", slug: "decisions", name: "Decisions", projectId: "project", description: "", createdAt: 1, archivedAt: null,
};

function decision(patch: Partial<BoardDecision> = {}): BoardDecision {
  return {
    id: "decision-1", channelId: channel.id, messageId: "message-1", botId: "orion", threadId: "waiting-thread",
    title: "Choose the launch path", summary: "The crew can either ship the quiet inbox first or finish the board topology pass.",
    options: [
      { id: "inbox", label: "Ship inbox first", description: "Keeps the morning review focused" },
      { id: "board", label: "Finish board topology", description: "Delays inbox polish" },
    ],
    attachments: [
      { type: "url", label: "Inbox mockup", url: "https://example.com/inbox-mockup.png" },
      { type: "file", label: "Launch notes", path: "docs/launch-notes.md" },
    ],
    status: "pending", resolutionNote: null, resolvedAt: null, createdAt: 500,
    ...patch,
  };
}

function botsListOutput(bindings = [{ botId: "orion", threadId: "waiting-thread" }]) {
  return rpcContract.bots_list.output.parse({
    bots: [orion], hosts: [{ id: "host", name: "Local", connected: true }], sections: [], projects: [{ id: "project", name: "Grailstreet" }],
    threadBindings: bindings, warnings: [], personalProjectId, projectOwners: [], completions: [], detachedThreadIds: [], harnessLinks: [],
  });
}

function boardRpc(decisions: BoardDecision[], resolve?: (input: Record<string, unknown>) => unknown) {
  return {
    bots_list: () => botsListOutput(),
    board_channel_list: () => ({ channels: [channel] }),
    board_read: () => ({ channel, messages: [], claims: [], decisions: decisions.filter((entry) => entry.status === "pending"), hasMore: false }),
    board_resolve_decision: resolve ?? ((input: { decisionId: string; status: string; resolutionNote?: string }) => ({
      decision: { ...decisions.find((entry) => entry.id === input.decisionId)!, status: input.status, resolutionNote: input.resolutionNote ?? null, resolvedAt: 900 },
      task: null,
    })),
  } as never;
}

describe("inbox view-model", () => {
  it("merges owned waiting/error threads with board decisions and excludes unrelated threads", () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input", isUnread: true });
    const error = thread("error-thread", 700, { title: "Failed migration", indicator: "unread-error", isUnread: true });
    const working = thread("working-thread", 800, { title: "Still running", indicator: "runtime" });
    const unownedWaiting = thread("unowned", 900, { title: "Unowned question", hasPendingInteraction: true, indicator: "waiting-for-input" });
    const items = buildInboxItems({
      threads: [waiting, error, working, unownedWaiting],
      decisions: [decision(), decision({ id: "snoozed", threadId: null, status: "snoozed", resolvedAt: 650 }), decision({ id: "approved", threadId: null, status: "approved", resolvedAt: 800 })],
      bots: [orion], projects: [{ id: "project", name: "Grailstreet" }], channels: [channel],
      threadBindings: [{ threadId: "waiting-thread", botId: "orion" }, { threadId: "error-thread", botId: "orion" }],
    });

    expect(items.map((item) => item.id)).toEqual(expect.arrayContaining(["thread:waiting-thread", "thread:error-thread", "decision:decision-1", "decision:snoozed", "decision:approved"]));
    expect(items.some((item) => item.id === "thread:working-thread" || item.id === "thread:unowned")).toBe(false);
    expect(items.find((item) => item.id === "decision:decision-1")).toMatchObject({ tab: "primary", projectName: "Grailstreet", botId: "orion", unread: true });
    expect(items.find((item) => item.id === "decision:snoozed")?.tab).toBe("later");
    expect(items.find((item) => item.id === "decision:approved")?.tab).toBe("archived");
    expect(inboxCounts(items)).toMatchObject({ primary: 3, later: 1, archived: 1, unread: 3 });
    expect(visibleInboxItems(items, "primary", true).every((item) => item.unread)).toBe(true);
  });

  it("derives the archived tab for archived attention threads", () => {
    const archivedWaiting = thread("old-thread", 100, { title: "Old question", hasPendingInteraction: true, indicator: "waiting-for-input", isArchived: true, archivedAt: 120 });
    const items = buildInboxItems({
      threads: [archivedWaiting], decisions: [], bots: [orion], threadBindings: [{ threadId: "old-thread", botId: "orion" }],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ tab: "archived", archived: true });
  });
});

describe("InboxView", () => {
  function inboxItems() {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input", isUnread: true });
    return buildInboxItems({
      threads: [waiting],
      decisions: [
        decision({ createdAt: 900, threadId: null }),
        decision({ id: "snoozed", title: "Pick a rollout owner", status: "snoozed", resolvedAt: 700 }),
        decision({ id: "approved", title: "Approve the copy pass", status: "approved", resolutionNote: "Looks right", resolvedAt: 800 }),
      ],
      bots: [], projects: [{ id: "project", name: "Grailstreet" }], channels: [channel],
      threadBindings: [{ threadId: "waiting-thread", botId: "orion" }],
    });
  }

  it("switches tabs, filters unread rows, and keeps a live count badge", async () => {
    render(<InboxView items={inboxItems()} />);
    expect(screen.getByRole("tab", { name: /Primary/ }).textContent).toContain("2");
    expect(screen.getByLabelText("2 primary items").textContent).toBe("2");
    const list = screen.getByRole("list", { name: "Inbox items" });
    expect(within(list).getByText("Choose the launch path")).toBeTruthy();
    expect(within(list).getByText("Launch review")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Later/ }));
    expect(within(list).getByText("Pick a rollout owner")).toBeTruthy();
    expect(within(list).queryByText("Choose the launch path")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Archived/ }));
    expect(within(list).getByText("Approve the copy pass")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Primary/ }));
    fireEvent.click(screen.getByRole("button", { name: /Unread only/ }));
    expect(within(list).queryByText("Choose the launch path")).toBeNull();
    expect(within(list).getByText("Launch review")).toBeTruthy();
  });

  it("selects rows and renders thread context with an open-thread action", async () => {
    const openThread = vi.fn();
    render(<InboxView items={inboxItems()} onOpenThread={openThread} />);
    const list = screen.getByRole("list", { name: "Inbox items" });
    fireEvent.click(within(list).getByText("Launch review"));
    expect(await screen.findByRole("heading", { name: "Launch review" })).toBeTruthy();
    expect(screen.getAllByText("Waiting for your input").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Open thread" }));
    expect(openThread).toHaveBeenCalledWith("waiting-thread");
  });
});

describe("DecisionCard", () => {
  it("renders requester, project, options, custom reply, and attachment previews", () => {
    render(<DecisionCard decision={decision()} bot={null} projectName="Grailstreet" />);
    expect(screen.getByRole("heading", { name: "Choose the launch path" })).toBeTruthy();
    expect(screen.getByText("Grailstreet")).toBeTruthy();
    expect(screen.getByText("Unknown bot")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ship inbox first/ })).toBeTruthy();
    expect(screen.getByLabelText("Custom reply")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Inbox mockup" }).getAttribute("src")).toBe("https://example.com/inbox-mockup.png");
    expect(screen.getByText("Launch notes")).toBeTruthy();
    expect(screen.getByText("docs/launch-notes.md")).toBeTruthy();
  });

  it("composes resolution notes from the selected option and custom reply", async () => {
    const onAction = vi.fn();
    render(<DecisionCard decision={decision()} bot={null} onAction={onAction} />);
    fireEvent.click(screen.getByRole("button", { name: /Ship inbox first/ }));
    fireEvent.change(screen.getByLabelText("Custom reply"), { target: { value: "Keep the crew view shallow." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(onAction.mock.calls[0]![0]).toMatchObject({
      action: "approve",
      option: expect.objectContaining({ label: "Ship inbox first" }),
      resolutionNote: "Selected option: Ship inbox first\n\nKeep the crew view shallow.",
    });
  });

  it.each([
    ["Reject", "reject"],
    ["Snooze", "snooze"],
    ["Turn into Task", "convert"],
  ] as const)("sends the %s action", async (label, action) => {
    const onAction = vi.fn();
    render(<DecisionCard decision={decision()} bot={null} onAction={onAction} />);
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ action })));
  });

  it("sends a custom reply without resolving the decision", async () => {
    const onReply = vi.fn();
    render(<DecisionCard decision={decision()} bot={null} onReply={onReply} />);
    fireEvent.change(screen.getByLabelText("Custom reply"), { target: { value: "Use the quieter rollout." } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: "decision-1" }), "Use the quieter rollout."));
    await waitFor(() => expect((screen.getByLabelText("Custom reply") as HTMLTextAreaElement).value).toBe(""));
  });

  it("shows the settled state instead of actions for resolved decisions", () => {
    render(<DecisionCard decision={decision({ status: "approved", resolutionNote: "Ship it", resolvedAt: 900 })} bot={null} />);
    expect(screen.getByText("Ship it")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByLabelText("Custom reply")).toBeNull();
  });

  it("keeps snoozed decisions actionable without offering another snooze", () => {
    render(<DecisionCard decision={decision({ status: "snoozed", resolvedAt: 700 })} bot={null} />);
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn into Task" })).toBeTruthy();
    expect(screen.getByLabelText("Custom reply")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
  });

  it("recognizes image attachments without treating artifact paths as remote images", () => {
    expect(isImageAttachment({ type: "url", url: "https://example.com/a.webp" })).toBe(true);
    expect(isImageAttachment({ type: "file", path: "images/a.png" })).toBe(false);
    expect(isImageAttachment({ type: "url", url: "javascript:alert(1)" })).toBe(false);
    expect(decisionResolutionNote(null, "")).toBeUndefined();
  });
});

describe("connected InboxPage", () => {
  it("loads channels, merges pending decisions with live bot threads, and resolves actions through the board RPC", async () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input", isUnread: true });
    const slot = renderSlot({ component: InboxPage }, {}, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([decision({ createdAt: 900 })]),
    });

    const approve = await slot.findByRole("button", { name: "Approve" });
    expect(slot.getByText("Launch review")).toBeTruthy();
    fireEvent.click(approve);
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "board_resolve_decision")).toBe(true));
    const call = slot.inspection.rpcCalls.find((entry) => entry.method === "board_resolve_decision")!;
    expect(call.input).toMatchObject({ decisionId: "decision-1", status: "approved" });
    await waitFor(() => expect(slot.getByLabelText("1 primary items").textContent).toBe("1"));
    fireEvent.click(slot.getByRole("tab", { name: /Archived/ }));
    expect((await slot.findAllByText("Approved")).length).toBeGreaterThan(0);
  });

  it("converts a decision into a task with provenance fields", async () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input" });
    const slot = renderSlot({ component: InboxPage }, {}, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([decision({ createdAt: 900 })]),
    });

    fireEvent.click(await slot.findByRole("button", { name: "Turn into Task" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "board_resolve_decision")).toBe(true));
    expect(slot.inspection.rpcCalls.find((entry) => entry.method === "board_resolve_decision")!.input).toMatchObject({
      decisionId: "decision-1",
      status: "converted",
      task: { title: "Choose the launch path", projectId: "project", botId: "orion", linkedThreadId: "waiting-thread" },
    });
  });

  it("sends a reply to the linked bot thread with BB's queued send semantics", async () => {
    const send = vi.fn(async () => ({ ok: true as const, delivery: "queued" as const, queuedMessage: { id: "queued" } }));
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input" });
    const slot = renderSlot({ component: InboxPage }, {}, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([decision({ createdAt: 900 })]),
      sdk: { threads: { send: send as never } },
    });

    fireEvent.change(await slot.findByLabelText("Custom reply"), { target: { value: "Ship the quiet inbox first." } });
    fireEvent.click(slot.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "waiting-thread",
      mode: "queue-if-active",
      input: [{ type: "text", text: "Ship the quiet inbox first.", mentions: [] }],
    })));
  });
});

describe("DecisionCardThreadBanner", () => {
  const props = { threadId: "waiting-thread", projectId: "project", environment: null };

  it("renders only while the open thread has a pending decision and resolves it inline", async () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input" });
    const slot = renderSlot({ component: DecisionCardThreadBanner }, props, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([decision()]),
    });

    expect(await slot.findByText("Choose the launch path")).toBeTruthy();
    fireEvent.click(await slot.findByRole("button", { name: "Snooze" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "board_resolve_decision")).toBe(true));
    expect(slot.inspection.rpcCalls.find((entry) => entry.method === "board_resolve_decision")!.input).toMatchObject({ decisionId: "decision-1", status: "snoozed" });
    await waitFor(() => expect(slot.queryByText("Choose the launch path")).toBeNull());
  });

  it("expands from the compact banner into the full inline decision card", async () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review", hasPendingInteraction: true, indicator: "waiting-for-input" });
    const slot = renderSlot({ component: DecisionCardThreadBanner }, props, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([decision()]),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Review" }));
    expect(await slot.findByRole("button", { name: "Hide decision" })).toBeTruthy();
    expect(slot.getByLabelText("Custom reply")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Turn into Task" })).toBeTruthy();
  });

  it("returns null for a thread without a pending decision", async () => {
    const waiting = thread("waiting-thread", 600, { title: "Launch review" });
    const slot = renderSlot({ component: DecisionCardThreadBanner }, props, {
      sidebarThreads: { projects: [{ id: "project", name: "Grailstreet", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [waiting] },
      rpc: boardRpc([]),
    });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "board_channel_list")).toBe(true));
    expect(slot.queryByText("Decision needed")).toBeNull();
  });
});
