// @vitest-environment jsdom
// Regression coverage for BOT-78 accessibility, keyboard focus, live reduced-motion,
// portaled tab-pill measurement, and truncated full-text discoverability fixes.
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderSlot as renderSdkSlot } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkingOrb } from "../components/ob/working-orb";
import { BotMemoryPanel } from "../components/bot-memory-panel";
import { TeamPanel } from "../components/team-panel";
import { BotSkillsEditor } from "../components/bot-skills-editor";
import { BotEditor } from "../components/bot-editor";
import { BotQuestionsSection } from "../components/bot-questions";
import { PluginMessageLabelLine } from "../components/plugin-message-label";
import { HarnessSwitchMarker } from "../components/harness-switch-marker";
import { SwitchDivider } from "../components/switch-divider";
import { ThreadBotInfoRow, ThreadBotPromptSection } from "../components/thread-bot-picker";
import { bot } from "./fixtures";
import type { OpenDecision, TeamItemView } from "../contract";

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

it("pauses and resumes WorkingOrb when prefers-reduced-motion changes while mounted", () => {
  const listeners = new Set<() => void>();
  let matches = false;
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    get matches() { return query === "(prefers-reduced-motion: reduce)" ? matches : false; },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => {
      if (query === "(prefers-reduced-motion: reduce)") listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

  let nextFrame = 1;
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => nextFrame++);
  const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  try {
    render(<WorkingOrb state="working" size={16} />);
    const initialCalls = raf.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);

    act(() => {
      matches = true;
      for (const listener of listeners) listener();
    });
    expect(caf).toHaveBeenCalled();

    const callsBeforeResume = raf.mock.calls.length;
    act(() => {
      matches = false;
      for (const listener of listeners) listener();
    });
    expect(raf.mock.calls.length).toBeGreaterThan(callsBeforeResume);
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});

it("moves keyboard focus across BotMemoryPanel tabs on Arrow, Home, and End keys", async () => {
  const slot = renderSdkSlot({ component: BotMemoryPanel }, { botId: "orion" }, {
    rpc: {
      memory_overview: () => ({ botId: "orion", index: { lines: 1, chars: 10, maxLines: 200, maxChars: 18_000, loadedLines: 1, loadedChars: 10, truncated: false, hash: "h" }, topics: [], logs: [], threads: [] }),
      memory_file_read: () => ({ path: "MEMORY.md", kind: "index", text: "- fact\n", hash: "h", exists: true, editable: true, maxChars: 18_000, maxLines: 200 }),
      memory_journal_list: () => ({ entries: [], liveHashes: {} }),
    },
  });
  const filesTab = await slot.findByRole("tab", { name: "Files" });
  const journalTab = slot.getByRole("tab", { name: "Journal" });

  filesTab.focus();
  fireEvent.keyDown(filesTab, { key: "ArrowRight" });
  expect(journalTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(journalTab);

  fireEvent.keyDown(journalTab, { key: "Home" });
  expect(filesTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(filesTab);

  fireEvent.keyDown(filesTab, { key: "End" });
  expect(journalTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(journalTab);
});

it("supports Home/End tab navigation and exposes full titles for truncated TeamPanel rows", async () => {
  const longTitle = "Approve_unbreakable_release_candidate_https://example.com/very/long/path";
  const longBot = "SupercalifragilisticexpialidociousCoordinatorBot_v99";
  const row: TeamItemView = {
    id: "w1", source: "worker", status: "working", taskKey: "BOT-78", threadId: "t1",
    botId: "b1", botName: longBot, title: longTitle, label: "Working",
    detail: "Running contrast checks across narrow viewports", prNumber: 101, at: Date.now() - 60_000,
  };
  const slot = renderSdkSlot({ component: TeamPanel }, { subPath: "" }, {
    rpc: {
      team_board: () => ({ items: [row] }),
      team_files_list: () => ({ path: "", entries: [], truncated: false }),
    },
  });

  const titleEl = await slot.findByText(longTitle);
  expect(titleEl.getAttribute("title")).toBe(longTitle);
  expect(slot.getByText(longBot).getAttribute("title")).toBe(longBot);
  expect(slot.getByText(/Running contrast checks/).getAttribute("title")).toContain("PR #101");

  const boardTab = slot.getByRole("tab", { name: "Work board" });
  const filesTab = slot.getByRole("tab", { name: "Team files" });
  boardTab.focus();
  fireEvent.keyDown(boardTab, { key: "End" });
  expect(filesTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(filesTab);

  fireEvent.keyDown(filesTab, { key: "Home" });
  expect(boardTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(boardTab);
});

it("gives each unavailable skill a distinct accessible Remove label and exposes provider titles", async () => {
  const onChange = vi.fn();
  const providerList = "Claude Code, Codex, Antigravity, Devin, OpenCode";
  const slot = renderSdkSlot(
    { component: BotSkillsEditor },
    { selected: ["missing-alpha", "missing-beta"], onChange, disabled: false },
    {
      rpc: {
        bot_skill_catalog: () => [{ id: "ui-smells", name: "ui-smells", provider: providerList, description: "Restraint checks" }],
      },
    },
  );

  const providerEl = await slot.findByText(providerList);
  expect(providerEl.getAttribute("title")).toBe(providerList);

  const removeBeta = slot.getByRole("button", { name: "Remove unavailable skill missing-beta" });
  expect(slot.getByRole("button", { name: "Remove unavailable skill missing-alpha" })).toBeTruthy();
  fireEvent.click(removeBeta);
  expect(onChange).toHaveBeenCalledWith(["missing-alpha"]);
});

it("measures the active BotEditor tab pill when opened directly on a portaled tab", async () => {
  const origWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const origLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get() { return this.getAttribute?.("role") === "tab" ? 54 : 300; },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
    configurable: true,
    get() { return this.textContent === "Skills" ? 48 : 3; },
  });

  try {
    renderSdkSlot(
      {
        component: () => (
          <TooltipProvider>
            <BotEditor
              target={{ kind: "edit", metadata: bot, projectOwners: [], tab: "skills" }}
              hosts={[{ id: "host", name: "Local", connected: true }]}
              sections={[]}
              projects={[]}
              bots={[bot]}
              projectOwners={[]}
              onClose={() => {}}
              onCreate={async () => {}}
              onUpdate={async () => {}}
              onCreateSection={async (name) => ({ id: "s1", name, order: 0 })}
              onCreateProject={async (input) => ({ id: "p1", name: input.name })}
              onBrowseProjects={async () => ({ directory: "/", parent: null, entries: [], truncated: false })}
            />
          </TooltipProvider>
        ),
      },
      {},
      { rpc: { bot_skill_catalog: () => [] } },
    );

    const dialog = await screen.findByRole("dialog");
    const pill = dialog.querySelector<HTMLElement>(".obf-tab-pill");
    await waitFor(() => {
      expect(pill?.style.width).toBe("54px");
      expect(pill?.style.transform).toBe("translateX(48px)");
    });
  } finally {
    if (origWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origWidth);
    else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    if (origLeft) Object.defineProperty(HTMLElement.prototype, "offsetLeft", origLeft);
    else delete (HTMLElement.prototype as { offsetLeft?: number }).offsetLeft;
  }
});

it("exposes full text titles on truncated decision chips, plugin message labels, switch markers, and dividers", async () => {
  const longKey = "SUPERLONGPROJECTKEY-998877665544332211";
  const decision: OpenDecision = {
    id: "d1", taskKey: longKey, lane: null, question: "Pick focus ring?", context: null,
    options: ["2px accent", "1px muted"], recommendation: "2px accent", createdAt: 1, answeredAt: null,
  };
  const qSlot = renderSdkSlot(
    { component: BotQuestionsSection },
    { threadId: "t1" },
    { rpc: { bot_decisions_list: () => ({ botId: "b1", decisions: [decision] }) } },
  );
  const chip = await qSlot.findByText(longKey);
  expect(chip.getAttribute("title")).toBe(longKey);

  const longLabel = "Sent via bb bots message from SupercalifragilisticexpialidociousCoordinatorBot_v99";
  const lblSlot = renderSdkSlot(
    { component: PluginMessageLabelLine },
    { message: { id: "m-long-label", threadId: "t1", role: "user", initiator: "user", createdAt: 100 } as never },
    { rpc: { plugin_message_labels: () => ({ "m-long-label": { kind: "cli", label: longLabel } }) } },
  );
  expect((await lblSlot.findByRole("note")).getAttribute("title")).toBe(longLabel);

  const markerSlot = renderSdkSlot(
    { component: HarnessSwitchMarker },
    { threadId: "t-old", projectId: "p1", environment: null },
    {
      rpc: {
        harness_context: () => ({ canSwitch: true, switchBlock: null, environmentId: null, execution: { providerId: "claude-code", model: "opus", reasoningLevel: "high" }, previous: null, next: { threadId: "t-new", providerId: "codex" } }),
        conversation_segments: () => ({ newestThreadId: "t-new", segments: [] }),
      },
    },
  );
  expect((await markerSlot.findByText("An earlier part of this conversation")).getAttribute("title")).toBe("An earlier part of this conversation");

  const longSwitch = "Switched to Codex · GPT-6.2-Sol-Extended-Preview-2026";
  const divSlot = renderSdkSlot(
    { component: SwitchDivider },
    { message: { id: "m-sw", threadId: "t-sw", messageSeq: 1, turnId: null, role: "user", initiator: "user", createdAt: 2000 } },
    {
      threadExtensionStates: {
        "t-sw": {
          switches: {
            switches: [{
              at: 2000, clientRequestId: "r1", fromHarness: "claude", fromLabel: "Claude Code",
              toHarness: "codex", toLabel: "Codex", text: longSwitch, noteChars: 40,
            }],
          },
        },
      },
      providers: { status: "ready" as const, providers: [] },
    },
  );
  expect((await divSlot.findByText(longSwitch)).getAttribute("title")).toBe(longSwitch);
});

it("keeps an explicit solid focus-visible outline on ThreadBotSelect and PromptBlock under Tailwind v4", async () => {
  const infoSlot = renderSdkSlot(
    { component: ThreadBotInfoRow },
    { threadId: "t1", projectId: "p1", environment: null },
    {
      rpc: {
        thread_bot: () => ({
          botId: bot.id,
          explicit: true,
          detached: false,
          bots: [{ id: bot.id, name: bot.name, role: bot.role, avatar: bot.avatar, hidden: false }],
        }),
        harness_context: () => ({
          canSwitch: false,
          switchBlock: null,
          environmentId: null,
          execution: { providerId: "claude-code", model: "opus", reasoningLevel: "high" },
          previous: null,
          next: null,
        }),
      },
    },
  );
  const trigger = await infoSlot.findByRole("combobox", { name: `Bot: ${bot.name}. Change bot` });
  expect(trigger.className).toContain("focus:outline-none");
  expect(trigger.className).toContain("focus-visible:outline-solid");
  expect(trigger.className).toContain("focus-visible:outline-2");
  expect(trigger.className).toContain("focus-visible:outline-offset-1");
  expect(trigger.className).toContain("focus-visible:outline-ring");

  const promptSlot = renderSdkSlot(
    { component: ThreadBotPromptSection },
    { threadId: "t1", projectId: "p1", environment: null },
    {
      rpc: {
        thread_bot_prompt: () => ({
          botId: bot.id,
          tools: [],
          skills: [],
          sections: [{ id: "bot", title: "SOUL.md", text: "Be concise." }],
        }),
      },
    },
  );
  const disclosure = await promptSlot.findByRole("button", { name: /SOUL\.md/ });
  expect(disclosure.className).toContain("focus-visible:outline-solid");
  expect(disclosure.className).toContain("focus-visible:outline-2");
  expect(disclosure.className).toContain("focus-visible:outline-offset-1");
  expect(disclosure.className).toContain("focus-visible:outline-ring");
});
