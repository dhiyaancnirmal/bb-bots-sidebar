// @vitest-environment jsdom
// The Questions panel: open decisions under Child threads, drafts that survive a refresh, one batch send.
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import type { OpenDecision } from "../contract";

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

const decision = (id: string, patch: Partial<OpenDecision>): OpenDecision => ({ id, taskKey: null, lane: null, question: "?", context: null, options: ["Yes", "No"], recommendation: null, createdAt: 1, answeredAt: null, ...patch });
const checkout = decision("d1", { taskKey: "GRAIL-1", question: "Which checkout?", options: ["Stripe Checkout", "Our own form"], recommendation: "Stripe Checkout: ships this week", context: "Our own form needs a PCI review, which takes a month and blocks the gifting launch. ".repeat(3) });
const discount = decision("d2", { lane: "billing", question: "Annual discount?", options: ["10%", "20%"] });
const dark = decision("d3", { lane: "design", question: "Dark mode first?" });

it("sits with bb's related sections in the context card and the Info tab, and renders nothing with no open questions", async () => {
  expect(app.threadContextItems.map((item) => [item.id, item.group])).toEqual([["bot-questions", "1_related"]]);
  const Section = app.threadInfoSections.find((entry) => entry.id === "bot-questions-info")!.component;
  const slot = renderSlot({ component: Section }, { threadId: "plain", projectId: "project", environment: null }, { rpc: { bot_decisions_list: () => ({ botId: null, decisions: [] }) } as never });
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "bot_decisions_list")).toBe(true));
  expect(slot.container.textContent).toBe("");
});

it("keeps his picks through a refresh and sends every ready answer in one call", async () => {
  let open = [checkout, discount];
  const answers: unknown[] = [];
  const Section = app.threadInfoSections.find((entry) => entry.id === "bot-questions-info")!.component;
  const slot = renderSlot({ component: Section }, { threadId: "eng", projectId: "project", environment: null }, { rpc: {
    bot_decisions_list: () => ({ botId: "eng", decisions: open }),
    bot_decisions_answer: (input: { answers: { decisionId: string }[] }) => {
      answers.push(input);
      open = open.filter((row) => !input.answers.some((answer) => answer.decisionId === row.id));
      return { sent: input.answers.length, remaining: open.length };
    },
  } as never });

  const section = await slot.findByRole("region", { name: "Questions" });
  expect(section.querySelector("h3")?.textContent).toBe("Questions2");
  expect(slot.getByText("Recommended").closest("label")?.textContent).toContain("Stripe Checkout");
  // Long context starts folded.
  expect(slot.queryByText(/PCI review/)).toBeNull();
  const send = slot.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);

  fireEvent.click(slot.getByRole("radio", { name: /Our own form/ }));
  const note = slot.getByRole("textbox", { name: /Annual discount/ });
  fireEvent.change(note, { target: { value: "15%" } });
  // Enter in a note is a newline, never a half-send.
  fireEvent.keyDown(note, { key: "Enter" });
  expect(answers).toEqual([]);

  // A third question arrives: nothing he picked is lost.
  open = [checkout, discount, dark];
  await slot.emitRealtime("project-bots-changed", { updatedAt: 2 });
  await slot.findByText("Dark mode first?");
  expect((slot.getByRole("radio", { name: /Our own form/ }) as HTMLInputElement).checked).toBe(true);
  expect((slot.getByRole("textbox", { name: /Annual discount/ }) as HTMLTextAreaElement).value).toBe("15%");
  expect(slot.getByText("2 of 3 answered")).toBeTruthy();

  fireEvent.keyDown(slot.getByRole("textbox", { name: /Annual discount/ }), { key: "Enter", metaKey: true });
  await waitFor(() => expect(answers).toHaveLength(1));
  expect(answers[0]).toEqual({ threadId: "eng", answers: [
    { decisionId: "d1", selectedOption: "Our own form", customText: null },
    { decisionId: "d2", selectedOption: null, customText: "15%" },
  ] });
  await waitFor(() => expect(slot.queryByText("Which checkout?")).toBeNull());
  expect(slot.getByText("Dark mode first?")).toBeTruthy();
  expect(slot.getByText("0 of 1 answered")).toBeTruthy();
});

it("keeps the answers and offers a retry when the send fails", async () => {
  let fail = true;
  const Section = app.threadInfoSections.find((entry) => entry.id === "bot-questions-info")!.component;
  const slot = renderSlot({ component: Section }, { threadId: "eng", projectId: "project", environment: null }, { rpc: {
    bot_decisions_list: () => ({ botId: "eng", decisions: [dark] }),
    bot_decisions_answer: () => { if (fail) throw new Error("HTTP 503"); return { sent: 1, remaining: 0 }; },
  } as never });
  fireEvent.click(await slot.findByRole("radio", { name: "Yes" }));
  fireEvent.click(slot.getByRole("button", { name: "Send 1 answer" }));
  await slot.findByRole("alert");
  expect((slot.getByRole("radio", { name: "Yes" }) as HTMLInputElement).checked).toBe(true);
  fail = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
});
