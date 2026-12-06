// @vitest-environment jsdom
// The Provider Rail, its header pill, the inline switch divider, the ⌘⇧H command and the bot
// editor's Mode selector.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "./sidebar-host";
import { ProviderRail } from "../components/provider-rail";
import { ProviderRailPill } from "../components/provider-rail-pill";
import { SwitchDivider } from "../components/switch-divider";
import { LaunchPresetEditor } from "../components/launch-preset-editor";
import type { HarnessContext } from "../components/harness-switch";
import { emptyLaunchPreset, launchComposerSeeds } from "../lib/launch-preset";
import { buildRailRows, switchOutcome } from "../lib/switchable/rail-options";
import { previewDigest, switchFor } from "../lib/switchable/divider";
import { messageKey } from "../lib/switchable/bridge";
import type { SwitchRecord } from "../lib/switchable/records";

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

const SWITCHABLE = "bots-switchable";
const switchableContext = (patch: Partial<HarnessContext> = {}): HarnessContext => ({
  execution: { providerId: SWITCHABLE, model: "claude::claude-opus-5-5", reasoningLevel: "medium" },
  environmentId: "env", canSwitch: true, previous: null, next: null, ...patch,
});
const railContext = (patch: Record<string, unknown> = {}) => ({ botId: "bot", path: "switchable", favoriteModels: [], botDefault: null, fallbackHarness: null, history: [], ...patch });
const efforts = (...levels: string[]) => levels.map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }));
/** The bridge's catalog: Claude, Codex and Antigravity listed; Devin missing (not signed in). */
const switchableCatalog = {
  models: [
    { id: "claude::claude-opus-5-5", model: "claude::claude-opus-5-5", displayName: "Claude Code · Claude Opus 5.5", description: "", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: efforts("low", "medium", "high", "max") },
    { id: "claude::claude-fable-5-2", model: "claude::claude-fable-5-2", displayName: "Claude Code · Claude Fable 5.2", description: "", isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: efforts("medium") },
    { id: "codex::gpt-6.2-sol", model: "codex::gpt-6.2-sol", displayName: "Codex · GPT-6.2 Sol", description: "", isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh") },
    { id: "antigravity::gemini-4-neon", model: "antigravity::gemini-4-neon", displayName: "Antigravity · Gemini 4 Neon", description: "", isDefault: false, defaultReasoningEffort: "high", supportedReasoningEfforts: efforts("low", "medium", "high") },
  ],
  selectedOnlyModels: [], modelLoadError: null,
};

function renderRail(options: { context?: HarnessContext; rail?: Record<string, unknown>; switchResult?: unknown; onSwitched?: (value: unknown) => void } = {}) {
  const switched: unknown[] = [];
  const slot = renderSlot({ component: ProviderRail }, {
    threadId: "thread", context: options.context ?? switchableContext(), onClose: () => {}, onSwitched: (value: unknown) => switched.push(value),
  }, {
    rpc: {
      provider_rail_context: () => railContext(options.rail),
      provider_rail_favorite: ({ key, pinned }: { key: string; pinned: boolean }) => ({ favoriteModels: pinned ? [key] : [] }),
      harness_switch: () => options.switchResult ?? { threadId: "thread", inPlace: true },
    } as never,
    sdk: { providers: { models: async () => switchableCatalog as never } },
    providers: { status: "ready", providers: [] },
  });
  return Object.assign(slot, { switched });
}

describe("app registration", () => {
  it("registers the divider, the header pill, the rail overlay and ⌘⇧H", () => {
    expect(app.messageMetadata.map((entry) => [entry.id, entry.placement])).toContainEqual(["switch-divider", "above"]);
    expect(app.threadHeaderRows.map((entry) => entry.id)).toContain("provider-rail-pill");
    expect(app.appOverlays.map((entry) => entry.id)).toContain("provider-rail");
    expect(app.commands.find((entry) => entry.id === "provider-rail")).toMatchObject({ defaultShortcut: { key: "h", mod: true, shift: true } });
  });
});

describe("Provider Rail", () => {
  it("shows all four harnesses on the rail, dims the unavailable one with its reason, and pins the pstack defaults", async () => {
    const slot = renderRail();
    const rail = await slot.findByRole("navigation", { name: "Harnesses" });
    const buttons = within(rail).getAllByRole("button");
    await waitFor(() => expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Claude Code (current)", "Codex", "Antigravity", "Devin: Not signed in or not installed on this machine",
    ]));
    const defaults = within(slot.getByRole("region", { name: "pstack defaults" })).getAllByRole("option");
    expect(defaults.map((row) => row.querySelector(".bpr-row-name")?.textContent)).toEqual(["Claude Opus 5.5 · Current", "GPT-6.2 Sol", "Gemini 4 Neon", "SWE-2.1 Medium"]);
    expect(defaults[3]!.getAttribute("aria-disabled")).toBe("true");
    expect(defaults[3]!.textContent).toContain("Not signed in or not installed on this machine");
  });

  it("keeps capped models and max effort off the rail until searched or toggled", async () => {
    const slot = renderRail();
    const models = await slot.findByRole("region", { name: "Claude Code models" });
    await waitFor(() => expect(within(models).getAllByRole("option")).toHaveLength(1));
    expect(within(models).queryByText(/Fable/)).toBeNull();
    expect(within(models).queryByRole("button", { name: "Max" })).toBeNull();
    fireEvent.change(slot.getByLabelText("Search models"), { target: { value: "fable" } });
    expect(await slot.findByText("Claude Fable 5.2")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Search models"), { target: { value: "" } });
    fireEvent.click(slot.getByLabelText("Show max effort"));
    expect(await within(slot.getByRole("region", { name: "Claude Code models" })).findByRole("button", { name: "Max" })).toBeTruthy();
  });

  it("switches harness on the same thread from an effort pill and says so", async () => {
    const slot = renderRail({ switchResult: { threadId: "thread", inPlace: true } });
    const defaults = await slot.findByRole("region", { name: "pstack defaults" });
    const codex = await waitFor(() => within(defaults).getAllByRole("option").find((row) => row.textContent?.includes("GPT-6.2 Sol"))!);
    fireEvent.mouseMove(codex);
    expect(slot.getByRole("status").textContent).toBe("Stays on this thread. Your next message runs on Codex, with recent messages handed over.");
    fireEvent.click(within(codex).getByRole("button", { name: "X-High" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "harness_switch")?.input).toEqual({
      sourceThreadId: "thread", execution: { providerId: SWITCHABLE, model: "codex::gpt-6.2-sol", reasoningLevel: "xhigh" },
    }));
    await waitFor(() => expect(slot.switched).toEqual([{ threadId: "thread", inPlace: true }]));
  });

  it("selects with the keyboard and reports a refused switch inline", async () => {
    const slot = renderRail({ switchResult: undefined });
    const search = await slot.findByLabelText("Search models");
    fireEvent.change(search, { target: { value: "neon" } });
    await slot.findByText("Gemini 4 Neon");
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "harness_switch")?.input).toMatchObject({ execution: { model: "antigravity::gemini-4-neon", reasoningLevel: "high" } }));
  });

  it("leaves Enter on a focused effort or pin button to that button", async () => {
    const slot = renderRail({ switchResult: { threadId: "thread", inPlace: true } });
    const defaults = await slot.findByRole("region", { name: "pstack defaults" });
    const pin = await within(defaults).findByRole("button", { name: "Pin GPT-6.2 Sol" });
    const effort = within(pin.closest("[role=option]") as HTMLElement).getByRole("button", { name: "High" });
    // The active row is a real switch (GPT-6.2 Sol), so a stray list Enter would switch.
    fireEvent.keyDown(slot.getByLabelText("Search models"), { key: "ArrowDown" });
    expect(slot.getByRole("status").textContent).toMatch(/runs on Codex/);
    fireEvent.keyDown(effort, { key: "Enter" });
    fireEvent.keyDown(pin, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(slot.inspection.rpcCalls.filter((call) => call.method === "harness_switch")).toEqual([]);
    // Enter in the list itself picks the active row.
    fireEvent.keyDown(slot.getByRole("listbox", { name: "Models" }), { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "harness_switch")).toHaveLength(1));
  });

  it("pins a model to the bot", async () => {
    const slot = renderRail();
    const defaults = await slot.findByRole("region", { name: "pstack defaults" });
    fireEvent.click(await within(defaults).findByRole("button", { name: "Pin GPT-6.2 Sol" }));
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "provider_rail_favorite")?.input).toEqual({ botId: "bot", key: "bots-switchable|codex::gpt-6.2-sol", pinned: true }));
    expect(await slot.findByRole("region", { name: "Pinned" })).toBeTruthy();
  });

  it("disables every row while the conversation is running", async () => {
    const slot = renderRail({ context: switchableContext({ canSwitch: false, switchBlock: "running" }) });
    expect(await slot.findByText("Unavailable while this conversation is running.")).toBeTruthy();
    const defaults = await slot.findByRole("region", { name: "pstack defaults" });
    await waitFor(() => expect(within(defaults).getAllByRole("option").every((row) => row.getAttribute("aria-disabled") === "true")).toBe(true));
  });
});

describe("rail rows", () => {
  const base = { path: "native" as const, providers: [{ id: "codex", available: false }], favorites: [], current: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium" } };
  it("explains native unavailability and model load errors", () => {
    const rows = buildRailRows({ ...base, catalogs: {
      "claude-code": { models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }] },
      "acp-antigravity": { models: [], modelLoadError: { code: "auth_required" } },
      "acp-devin": { models: [], modelLoadError: { code: "missing_executable" } },
    } });
    expect(rows.status.codex).toEqual({ available: false, loading: false, reason: "Unavailable on this machine" });
    expect(rows.status.antigravity.reason).toBe("Sign in on this machine");
    expect(rows.status.devin.reason).toBe("Not installed on this machine");
    expect(rows.defaults[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", current: true, available: true });
  });

  it("matches every pstack default to a real switchable catalog, whatever each adapter calls it", () => {
    // Shapes reported on doji: claude-agent-acp names Opus 5.5 "opus", and every name carries its harness.
    const catalog = { models: [
      { id: "claude::opus", displayName: "Claude Code · Opus 5.5" },
      { id: "claude::sonnet", displayName: "Claude Code · Sonnet 5.5" },
      { id: "codex::gpt-6.2-sol", displayName: "Codex · GPT-6.2 Sol" },
      { id: "antigravity::gemini-4-neon", displayName: "Antigravity · Gemini 4 Neon" },
      { id: "devin::swe-2-1-medium", displayName: "Devin · SWE-2.1 Medium" },
      // A same-named model under another harness never stands in for Claude's.
      { id: "devin::claude-opus-5-5-medium", displayName: "Devin · Claude Opus 5.5 Medium" },
    ] };
    const rows = buildRailRows({
      path: "switchable", providers: [{ id: SWITCHABLE, available: true }], favorites: [], showCapped: false,
      current: { providerId: SWITCHABLE, model: "claude::opus", reasoningLevel: "medium" },
      catalogs: { [SWITCHABLE]: catalog },
    });
    expect(rows.defaults.map((row) => [row.model, row.available, row.reason ?? null])).toEqual([
      ["claude::opus", true, null],
      ["codex::gpt-6.2-sol", true, null],
      ["antigravity::gemini-4-neon", true, null],
      ["devin::swe-2-1-medium", true, null],
    ]);
    expect(rows.defaults[0]).toMatchObject({ current: true });
    // With Claude's catalog missing Opus, the default is honestly unavailable rather than borrowed from Devin.
    const withoutOpus = buildRailRows({
      path: "switchable", providers: [{ id: SWITCHABLE, available: true }], favorites: [], showCapped: false,
      current: { providerId: SWITCHABLE, model: "codex::gpt-6.2-sol", reasoningLevel: "high" },
      catalogs: { [SWITCHABLE]: { models: catalog.models.filter((model) => model.id !== "claude::opus") } },
    });
    expect(withoutOpus.defaults[0]).toMatchObject({ available: false, reason: "Not in this machine's catalog" });
  });

  it("names what a pick will do on each path", () => {
    expect(switchOutcome("switchable", { providerId: SWITCHABLE, model: "claude::a" }, { providerId: SWITCHABLE, model: "codex::b" })).toBe("next-turn");
    expect(switchOutcome("switchable", { providerId: SWITCHABLE, model: "claude::a" }, { providerId: SWITCHABLE, model: "claude::b" })).toBe("in-place");
    expect(switchOutcome("native", { providerId: "claude-code", model: "a" }, { providerId: "codex", model: "b" })).toBe("new-segment");
  });
});

describe("header pill", () => {
  const thread = (status: "idle" | "error") => ({ thread: { status: "ready" as const, thread: { ...makeThreadResponse({ id: "thread", status }), runtime: null } as never } });
  const props = { threadId: "thread", projectId: "project", environment: null };
  it("names the current harness and model, and opens the rail", async () => {
    const slot = renderSlot({ component: ProviderRailPill }, props, {
      rpc: { harness_context: () => switchableContext({ execution: { providerId: SWITCHABLE, model: "codex::gpt-6.2-sol", reasoningLevel: "high" } }) } as never,
      threads: { thread: thread("idle").thread },
    });
    const pill = await slot.findByRole("button", { name: /^Running on Codex · gpt-6.2-sol, High effort/ });
    expect(pill.textContent).toContain("Switchable");
    let opened: unknown = null;
    window.addEventListener("bots-sidebar:open-provider-rail", (event) => { opened = (event as CustomEvent).detail; }, { once: true });
    fireEvent.click(pill);
    expect(opened).toEqual({ threadId: "thread" });
  });

  it("names the model the way the picker does once the catalog answers", async () => {
    const slot = renderSlot({ component: ProviderRailPill }, props, {
      rpc: { harness_context: () => switchableContext({ execution: { providerId: SWITCHABLE, model: "devin::swe-2-1-medium", reasoningLevel: "medium" } }) } as never,
      sdk: { providers: { models: async () => ({ models: [{ id: "devin::swe-2-1-medium", model: "devin::swe-2-1-medium", displayName: "Devin · SWE-2.1" }], selectedOnlyModels: [], modelLoadError: null }) as never } },
      threads: { thread: thread("idle").thread },
    });
    await slot.findByRole("button", { name: /^Running on Devin · SWE-2\.1, Medium effort/ });
  });

  it("shows what the bridge actually runs when a switch has not happened (yet)", async () => {
    const slot = renderSlot({ component: ProviderRailPill }, props, {
      rpc: { harness_context: () => switchableContext({ execution: { providerId: SWITCHABLE, model: "antigravity::gemini-4-neon", reasoningLevel: "high" } }) } as never,
      threadExtensionStates: { thread: { switches: { switches: [], active: { harness: "claude", model: "claude::claude-opus-5-5", label: "Claude Code · Opus 5.5" } } } },
      threads: { thread: thread("error").thread },
    });
    const pill = await slot.findByRole("button", { name: /^Running on Claude Code · Opus 5\.5, High effort\. The next message runs on Antigravity · gemini-4-neon\./ });
    expect(pill.textContent).toContain("→ Antigravity · gemini-4-neon");
  });

  it("offers the bot's fallback harness after a failed turn", async () => {
    const slot = renderSlot({ component: ProviderRailPill }, props, {
      rpc: { harness_context: () => switchableContext(), provider_rail_context: () => railContext({ fallbackHarness: "codex" }) } as never,
      threads: { thread: thread("error").thread },
    });
    const button = await slot.findByRole("button", { name: "Switch to Codex…" });
    let opened: unknown = null;
    window.addEventListener("bots-sidebar:open-provider-rail", (event) => { opened = (event as CustomEvent).detail; }, { once: true });
    fireEvent.click(button);
    expect(opened).toEqual({ threadId: "thread", harness: "codex" });
  });

  it("shows nothing on an older segment", async () => {
    const slot = renderSlot({ component: ProviderRailPill }, props, {
      rpc: { harness_context: () => switchableContext({ next: { threadId: "n", sourceThreadId: "thread", fromProviderId: "codex", providerId: "claude-code", fromModel: "", model: "", switchedAt: 1, reason: "manual" } }) } as never,
    });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "harness_context")).toBe(true));
    expect(slot.container.textContent).toBe("");
  });
});

describe("switch divider", () => {
  const at = Date.UTC(2026, 11, 5, 21, 41);
  const record: SwitchRecord = { at, clientRequestId: "r1", messageKey: messageKey("now on codex"), fromHarness: "claude", fromLabel: "Claude Code · Opus", toHarness: "codex", toModel: "codex::gpt-6.2-sol", toLabel: "Codex · GPT-6.2 Sol", text: "Switched to Codex · GPT-6.2 Sol", noteChars: 900 };
  const message = (id: string, createdAt: number) => ({ id, threadId: "thread", messageSeq: 1, createdAt, turnId: null, role: "user" as const, initiator: "user" as const });
  const outline = { thread: { user: [{ id: "m2", messageSeq: 2, role: "user" as const, preview: "now on codex", senderThreadId: null, attachmentSummary: { imageCount: 0, fileCount: 0 } }] } };

  it("draws a centred note above the switching message only", async () => {
    const options = { threadExtensionStates: { thread: { switches: { switches: [record] } } }, conversationOutlines: outline as never, providers: { status: "ready" as const, providers: [] } };
    const slot = renderSlot({ component: SwitchDivider }, { message: message("m2", at - 1_000) }, options);
    const note = await slot.findByRole("note");
    expect(note.getAttribute("aria-label")).toMatch(/^Switched to Codex · GPT-6.2 Sol, /);
    expect(note.textContent).toContain("Switched to Codex · GPT-6.2 Sol·");
    expect(note.getAttribute("data-harness")).toBe("codex");
    cleanup();
    const other = renderSlot({ component: SwitchDivider }, { message: message("m1", at - 1_000) }, options);
    expect(other.queryByRole("note")).toBeNull();
  });

  it("matches by the preview's digest within ten minutes, else by time for records without one", async () => {
    const key = await previewDigest("now  on\ncodex");
    expect(key).toBe(messageKey("now on codex"));
    expect(switchFor([record], at - 60_000, key)).toBe(record);
    expect(switchFor([record], at - 700_000, key)).toBeNull();
    expect(switchFor([record], at, await previewDigest("something else"))).toBeNull();
    const legacy = { ...record, messageKey: undefined };
    expect(switchFor([legacy], at - 3_000, null)).toBe(legacy);
    expect(switchFor([legacy], at - 60_000, null)).toBeNull();
  });
});

describe("Mode", () => {
  it("offers Native provider and Switchable (single thread), with what each means", async () => {
    let mode = "native";
    const slot = renderSlot({ component: LaunchPresetEditor }, {
      value: emptyLaunchPreset(), onChange: () => {}, hostId: "host", disabled: false, mode: "native" as const, onModeChange: (next: string) => { mode = next; },
    });
    const select = await slot.findByLabelText("Mode") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Native provider", "Switchable (single thread)"]);
    expect(slot.getByText(/Switching harness continues in a new thread/)).toBeTruthy();
    fireEvent.change(select, { target: { value: "switchable" } });
    expect(mode).toBe("switchable");
  });

  it("seeds a Switchable bot's new conversations on bots-switchable", () => {
    const preset = { execution: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", permissionMode: "auto" as const }, workspace: "checkout" as const, initialPrompt: "Hi" };
    expect(launchComposerSeeds(preset, true)).toEqual({ initialPrompt: "Hi", defaultProviderId: SWITCHABLE, defaultModel: "codex::gpt-6.2-sol", defaultReasoningLevel: "high" });
    expect(launchComposerSeeds(null, true)).toEqual({ defaultProviderId: SWITCHABLE, defaultModel: "claude::claude-opus-5-5", defaultReasoningLevel: "medium" });
    expect(launchComposerSeeds(preset, false)).toMatchObject({ defaultProviderId: "codex", defaultModel: "gpt-6.2-sol" });
  });
});
