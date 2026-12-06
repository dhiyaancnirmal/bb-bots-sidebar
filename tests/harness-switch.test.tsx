// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { HarnessSwitch, type HarnessContext } from "../components/harness-switch";
import { HarnessSwitchMarker } from "../components/harness-switch-marker";
import type { HarnessLink } from "../contract";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const switchedAt = Date.UTC(2025, 0, 2, 3, 4);
const link = (patch: Partial<HarnessLink> = {}): HarnessLink => ({
  threadId: "next-thread", sourceThreadId: "thread", fromProviderId: "codex", providerId: "claude-code",
  fromModel: "GPT-5", model: "Claude Sonnet", switchedAt, reason: "manual", ...patch,
});
const context = (patch: Partial<HarnessContext> = {}): HarnessContext => ({
  execution: { providerId: "codex", model: "GPT-5", reasoningLevel: "medium" },
  environmentId: "env", canSwitch: true, previous: null, next: null, ...patch,
});
const props = { threadId: "thread", compact: false };
const markerProps = { threadId: "thread", projectId: "project", environment: null };
const rpcFor = (value: HarnessContext | null, extra: Record<string, unknown> = {}) => ({
  harness_context: () => value,
  provider_rail_context: () => ({ botId: "bot", path: "native", favoriteModels: [], botDefault: null, fallbackHarness: null, history: [] }),
  ...extra,
}) as never;
/** The Info row's Switch harness opens the Provider Rail; "More options…" there is BB's full picker. */
async function openFullPicker(slot: ReturnType<typeof renderSlot>) {
  fireEvent.click(await slot.findByRole("button", { name: "Switch harness" }));
  fireEvent.click(await slot.findByRole("button", { name: "More options…" }));
}

describe("harness switch registration", () => {
  it("registers the header-row marker, menu action, and app dialog overlay", () => {
    expect(app.threadHeaderRows.map((entry) => [entry.id, entry.order])).toEqual([["harness-switch-marker", 0], ["provider-rail-pill", 1]]);
    expect(app.threadActions.some((entry) => entry.id === "harness-switch" && entry.placement !== "header")).toBe(true);
    expect(app.appOverlays.map((entry) => entry.id)).toContain("harness-switch-dialog");
  });
});

describe("HarnessSwitchMarker", () => {
  it("shows nothing on the live segment: no route label, no Previous button", async () => {
    const slot = renderSlot({ component: HarnessSwitchMarker }, markerProps, { rpc: rpcFor(context({ previous: link({ threadId: "thread", sourceThreadId: "previous-thread" }) })) });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "harness_context")).toBe(true));
    expect(slot.container.querySelector(".ob-switch-marker")).toBeNull();
    expect(slot.queryByText("Codex to Claude Code")).toBeNull();
    expect(slot.queryByRole("button", { name: /previous/i })).toBeNull();
  });

  it("returns null for an ordinary unswitched thread", async () => {
    const slot = renderSlot({ component: HarnessSwitchMarker }, markerProps, { rpc: rpcFor(context()) });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((entry) => entry.method === "harness_context")).toBe(true));
    expect(slot.container.querySelector(".ob-switch-marker")).toBeNull();
  });

  it("links an older harness segment forward to the live thread only", async () => {
    const value = context({
      previous: link({ threadId: "thread", sourceThreadId: "previous-thread" }),
      next: link({ threadId: "next-thread", sourceThreadId: "thread" }),
    });
    const slot = renderSlot({ component: HarnessSwitchMarker }, markerProps, { rpc: rpcFor(value) });
    const continued = await slot.findByRole("button", { name: /continued in a newer thread/i });
    expect(continued.textContent).toBe("Continued →");
    expect(slot.queryByRole("button", { name: /previous/i })).toBeNull();
    fireEvent.click(continued);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "next-thread" });
  });

  it("links an older native-handoff segment to the newest thread", async () => {
    const segments = { conversation_segments: () => ({ newestThreadId: "newest-thread", earlier: [], anchorMessageIds: [], anchorFinal: true }) };
    const slot = renderSlot({ component: HarnessSwitchMarker }, markerProps, { rpc: rpcFor(context(), segments) });
    fireEvent.click(await slot.findByRole("button", { name: /continued in a newer thread/i }));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "newest-thread" });
  });
});

describe("HarnessSwitch dialog", () => {
  it("validates the harness choice, submits it, and reports server errors", async () => {
    let reject = false;
    const slot = renderSlot({ component: HarnessSwitch }, props, { rpc: rpcFor(context(), {
      harness_switch: () => {
        if (reject) throw new Error("Choose a model in a different harness.");
        return { threadId: "next-thread" };
      },
    }) });
    await openFullPicker(slot);
    const submit = await slot.findByRole("button", { name: "Change model" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(slot.getByText("Choose another model, reasoning level or harness.")).toBeTruthy();

    fireEvent.change(slot.getByLabelText("Provider ID"), { target: { value: "claude-code" } });
    fireEvent.change(slot.getByLabelText("Model"), { target: { value: "Claude Sonnet" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply execution selection" }));
    await waitFor(() => expect((slot.getByRole("button", { name: "Continue in new harness" }) as HTMLButtonElement).disabled).toBe(false));

    reject = true;
    fireEvent.click(slot.getByRole("button", { name: "Continue in new harness" }));
    expect((await slot.findByRole("alert")).textContent).toContain("Choose a model in a different harness.");

    reject = false;
    fireEvent.click(slot.getByRole("button", { name: "Continue in new harness" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((entry) => entry.method === "harness_switch").at(-1)?.input).toEqual({
      sourceThreadId: "thread",
      execution: { providerId: "claude-code", model: "Claude Sonnet", reasoningLevel: "medium" },
    }));
    await waitFor(() => expect(slot.inspection.navigateCalls.some((entry) => entry.method === "toThread" && entry.threadId === "next-thread")).toBe(true));
  });


  it.each([
    { label: "Model", value: "GPT-5.1", input: { model: "GPT-5.1", reasoningLevel: "medium" } },
    { label: "Reasoning level", value: "high", input: { model: "GPT-5", reasoningLevel: "high" } },
  ])("changes the $label in place in the same harness, with no new thread", async ({ label, value, input }) => {
    const slot = renderSlot({ component: HarnessSwitch }, props, { rpc: rpcFor(context(), { harness_switch: () => ({ threadId: "thread", inPlace: true }) }) });
    await openFullPicker(slot);
    expect((await slot.findByRole("button", { name: "Change model" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(slot.getByLabelText(label), { target: { value } });
    fireEvent.click(slot.getByRole("button", { name: "Apply execution selection" }));
    await waitFor(() => expect((slot.getByRole("button", { name: "Change model" }) as HTMLButtonElement).disabled).toBe(false));
    expect(slot.getByText("Nothing new is created; the next turn uses the new model.")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Change model" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.find((entry) => entry.method === "harness_switch")?.input).toMatchObject({ sourceThreadId: "thread", execution: { providerId: "codex", ...input } }));
    expect(slot.inspection.navigateCalls.some((entry) => entry.method === "toThread" && entry.threadId !== "thread")).toBe(false);
    cleanup();
  });

  it("leaves a same-harness service tier change to the composer", async () => {
    const slot = renderSlot({ component: HarnessSwitch }, props, { rpc: rpcFor(context()) });
    await openFullPicker(slot);
    fireEvent.change(await slot.findByLabelText("Service tier"), { target: { value: "fast" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply execution selection" }));
    await waitFor(() => expect(slot.getByText(/Change the service tier from the composer/)).toBeTruthy());
    expect((slot.getByRole("button", { name: "Change model" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables submission while the conversation is not switchable", async () => {
    const slot = renderSlot({ component: HarnessSwitch }, props, { rpc: rpcFor(context({ canSwitch: false })) });
    await openFullPicker(slot);
    expect((await slot.findByRole("button", { name: "Change model" }) as HTMLButtonElement).disabled).toBe(true);
    expect(slot.getByText(/Unavailable while this conversation is running/)).toBeTruthy();
  });
});
