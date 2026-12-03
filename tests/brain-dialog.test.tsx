// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { requestBrainDialog } from "../components/brain-dialog";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const state = {
  rules: [{ id: "rule1", lane: "eng", rule: "Prefer focused tests.", date: "2026-12-01", signal: 2, sourceThreadId: null, sourceMessageId: null, createdAt: 1, updatedAt: 1 }],
  botConfigs: [], cursors: [], status: { lastRunAt: 1700000000000, lastRunDateET: "2026-12-01", lastStatus: "success", lastError: null, lastAdded: 1, lastReplaced: 0, lastDropped: 0, activeThreadId: null },
  maxRules: 80, maxChars: 3500, usedChars: 100,
};

it("registers and renders the plain Brain list, filters lanes, distills and deletes directly", async () => {
  const overlay = app.appOverlays.find((entry) => entry.id === "brain-dialog");
  expect(overlay).toBeTruthy();
  const calls: unknown[] = [];
  const slot = renderSlot(overlay!, {}, { rpc: {
    brain_state: () => state,
    brain_delete_rule: (input) => { calls.push(input); return state; },
    brain_distill_now: (input) => { calls.push(input); return { status: "success", added: 0, replaced: 0, dropped: 0, scannedTurns: 0 }; },
  } });
  requestBrainDialog();
  expect(await slot.findByRole("dialog", { name: "Shared Founder Brain" })).toBeTruthy();
  expect(await slot.findByText("Prefer focused tests.")).toBeTruthy();
  expect(slot.getByText("1 / 80 rules")).toBeTruthy();
  expect(slot.getByText("100 / 3500 chars")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Distill now" }));
  fireEvent.click(await slot.findByRole("button", { name: "Delete" }));
  expect(calls).toEqual([{ force: true }, { ruleId: "rule1" }]);
  expect(slot.getByRole("button", { name: "Product" })).toBeTruthy();
});
