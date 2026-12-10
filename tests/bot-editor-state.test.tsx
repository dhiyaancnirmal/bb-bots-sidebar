// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import type { z } from "zod";
import { rpcContract, type BotMetadata } from "../contract";
import { bot, personalProjectId, thread } from "./fixtures";
import { MEMORY_MAX_CHARS } from "../lib/memory-limit";
import { selectOption } from "./select-helper";

const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const hash = "a".repeat(64);
const hashes = { "SOUL.md": hash, "AGENTS.md": hash, "MEMORY.md": hash, "settings.json": hash };
type Update = z.infer<typeof rpcContract.bot_update.input>;
async function mount({ update, prepareFailures = 0, expectFailure = false, editorData = false }: { update?: (input: Update) => BotMetadata | Promise<BotMetadata>; prepareFailures?: number; expectFailure?: boolean; editorData?: boolean } = {}) {
  let current: BotMetadata = { ...bot, id: "remote-bot", name: "Remote bot", hostId: "remote", stateReady: false, soul: "Stale cached identity" };
  const onNavigate = vi.fn();
  const slot = renderSlot(app.threadLists[0]!, { activeThreadId: "main", activeProjectId: "project", isCompactViewport: false, onNavigate, experimental_scrollElement: document.body }, {
    sidebarThreads: { projects: [{ id: "project", name: "Unrelated checkout", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }], threads: [thread("main", 100)] },
    rpc: {
      bots_list: () => ({ bots: [{ ...current }], hosts: editorData ? [{ id: "remote", name: "Remote machine", connected: true }, { id: "other-host", name: "Other machine", connected: true }] : [], sections: editorData ? [{ id: "section-extra", name: "Extra section", order: 0 }] : [], projects: editorData ? [{ id: "project", name: "Linked project" }, { id: "extra-project", name: "Extra project" }] : [], warnings: [], personalProjectId, threadBindings: [{ botId: current.id, threadId: "main" }] }),
      bot_prepare: () => {
        if (prepareFailures-- > 0) throw new Error("Private state unavailable");
        if (!current.stateReady) current = { ...current, stateReady: true, soul: "Fresh private identity", agents: "Private instructions", memory: "- A private fact.\n", settings: { style: "concise" }, updatedAt: 10, stateHashes: hashes };
        return current;
      },
      bot_skill_catalog: () => [
        { id: "skill-review", name: "Review", description: "Review changes carefully", provider: "user" },
        { id: "skill-plan", name: "Plan", description: null, provider: null },
      ],
      bot_update: async (raw) => {
        const input = rpcContract.bot_update.input.parse(raw);
        if (update) return await update(input);
        current = { ...current, name: input.name, role: input.role, avatar: input.avatar, soul: input.soul, memory: input.memory ?? current.memory, settings: input.settings ?? current.settings, updatedAt: 11 };
        return current;
      },
    },
  });
  async function open() { fireEvent.contextMenu(await slot.findByText(current.name)); expect(slot.queryByRole("menuitem", { name: "View bot state…" })).toBeNull(); fireEvent.click(await slot.findByRole("menuitem", { name: "Edit bot…" })); }
  await open();
  const dialog = expectFailure ? null : await slot.findByRole("dialog", { name: "Edit bot" });
  return { slot, dialog: dialog!, onNavigate, open, getCurrent: () => current, changeCurrent: (patch: Partial<BotMetadata>) => { current = { ...current, ...patch }; } };
}
function file(dialog: HTMLElement, name: "SOUL.md" | "MEMORY.md" | "settings.json") {
  fireEvent.click(within(dialog).getByRole("tab", { name: "Context" }));
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Context document" }), { target: { value: name } });
  return within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name });
}


it("keeps the editor Save/Cancel footer pinned and bordered through the editor-scoped selector", () => {
  const css = readFileSync(join(process.cwd(), "openbot-forms.css"), "utf8");
  const rule = css.match(/\.obf-editor \.obf-editor-footer\s*\{([^}]*)\}/);
  expect(rule).toBeTruthy();
  expect(rule![1]).toContain("flex: none");
  expect(rule![1]).toContain("border-top: 1px solid var(--obf-dialog-ring)");
});

it("puts the three active logical files in Edit bot with one Save and no separate state action", async () => {
  const { slot, dialog, onNavigate } = await mount();
  expect(within(dialog).getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Bot", "Skills", "Context", "Projects · 1", "Approvals", "Routines"]);
  expect(file(dialog, "SOUL.md").value).toBe("Fresh private identity");
  expect(file(dialog, "MEMORY.md").value).toBe("- A private fact.\n");
  expect(JSON.parse(file(dialog, "settings.json").value)).toEqual({ style: "concise" });
  expect(dialog.querySelectorAll("textarea")).toHaveLength(1);
  expect(within(dialog).queryByRole("button", { name: "Save file" })).toBeNull();
  expect(within(dialog).getByRole("button", { name: "Save bot" }).closest('[role="tabpanel"]')).toBeNull();
  expect(slot.inspection.rpcCalls.every(call => ["bots_list", "bot_prepare", "workflow_runs", "thread_last_messages"].includes(call.method))).toBe(true);
  expect(onNavigate).not.toHaveBeenCalled(); expect(slot.inspection.navigateCalls).toEqual([]);
  expect(dialog.textContent).not.toMatch(/\/home\/|Home folder|Unrelated checkout/);
});

it("retains every draft across tabs and atomically submits all files with original hashes", async () => {
  const { slot, dialog } = await mount();
  fireEvent.change(file(dialog, "SOUL.md"), { target: { value: "New soul\nSecond line" } });
  const memory = file(dialog, "MEMORY.md"); expect(fireEvent.keyDown(memory, { key: "Enter" })).toBe(true);
  fireEvent.change(memory, { target: { value: "- New memory.\n" } });
  fireEvent.change(file(dialog, "settings.json"), { target: { value: '{"style":"detailed","nested":{"enabled":true}}' } });
  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  expect(file(dialog, "MEMORY.md").value).toBe("- New memory.\n");
  expect(file(dialog, "SOUL.md").value).toBe("New soul\nSecond line");
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls.filter(call => call.method === "bot_update")).toEqual([{ method: "bot_update", input: expect.objectContaining({ botId: "remote-bot", soul: "New soul\nSecond line", memory: "- New memory.\n", settings: { style: "detailed", nested: { enabled: true } }, expectedUpdatedAt: 10, expectedStateHashes: hashes }) }]);
  expect(slot.inspection.rpcCalls.some(call => call.method === "state_update")).toBe(false);
});

it("edits per-bot skills in the Skills tab and saves them atomically", async () => {
  const { slot, dialog } = await mount();
  fireEvent.click(within(dialog).getByRole("tab", { name: "Skills" }));
  const review = await within(dialog).findByRole("checkbox", { name: "Use Review" });
  expect(within(dialog).getByText("0/50")).toBeTruthy();
  expect(within(dialog).getByText("Review changes carefully")).toBeTruthy();
  fireEvent.click(review);
  expect(within(dialog).getByText("1/50")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("tab", { name: "Context" }));
  fireEvent.click(within(dialog).getByRole("tab", { name: "Skills" }));
  expect(within(dialog).getByRole("checkbox", { name: "Use Review" })).toHaveProperty("checked", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls.find(call => call.method === "bot_update")?.input).toMatchObject({ skillIds: ["skill-review"] });
});

it("validates and saves a fallback harness with the same atomic bot update", async () => {
  const { slot, dialog } = await mount();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Use a fallback harness" }));
  expect(within(dialog).getByText("Choose a fallback model in a different harness.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("Choose a fallback model");
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
  fireEvent.change(within(dialog).getByLabelText("Provider ID"), { target: { value: "fallback-harness" } });
  fireEvent.change(within(dialog).getByLabelText("Model"), { target: { value: "fallback-model" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Apply execution selection" }));
  expect(dialog.querySelector(".obf-row-note")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls.find(call => call.method === "bot_update")?.input).toMatchObject({ fallback: { providerId: "fallback-harness", model: "fallback-model", reasoningLevel: "medium" } });
});


it("asks before discarding identity, skills, or fallback drafts", async () => {
  const { dialog } = await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Bot name" }), { target: { value: "Renamed draft" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Bot name" }), { target: { value: "Remote bot" } });
  fireEvent.click(within(dialog).getByRole("tab", { name: "Skills" }));
  fireEvent.click(await within(dialog).findByRole("checkbox", { name: "Use Review" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(confirm).toHaveBeenCalledTimes(2);
  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Use a fallback harness" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(confirm).toHaveBeenCalledTimes(3);
});


it("asks before discarding context, launch preset, machine, section, project, and avatar drafts", async () => {
  const { dialog } = await mount({ editorData: true });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  let calls = 0;
  const cancel = () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalledTimes(++calls);
    expect(dialog.isConnected).toBe(true);
  };

  fireEvent.change(within(dialog).getByRole("textbox", { name: "Role" }), { target: { value: "Changed role" } });
  cancel();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Role" }), { target: { value: "Assistant" } });

  fireEvent.change(file(dialog, "SOUL.md"), { target: { value: "Changed soul" } });
  cancel();
  fireEvent.change(file(dialog, "SOUL.md"), { target: { value: "Fresh private identity" } });

  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "- Changed memory.\n" } });
  cancel();
  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "- A private fact.\n" } });

  fireEvent.change(file(dialog, "settings.json"), { target: { value: '{"style":"detailed"}' } });
  cancel();
  fireEvent.change(file(dialog, "settings.json"), { target: { value: `${JSON.stringify({ style: "concise" }, null, 2)}\n` } });

  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  const preferred = within(dialog).getByRole("checkbox", { name: "Use a preferred model" });
  fireEvent.click(preferred);
  cancel();
  fireEvent.click(preferred);

  fireEvent.change(within(dialog).getByRole("combobox", { name: "Section" }), { target: { value: "section-extra" } });
  cancel();
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Section" }), { target: { value: "" } });

  selectOption(within(dialog).getByLabelText("Machine"), "Other machine");
  cancel();
  selectOption(within(dialog).getByLabelText("Machine"), "Remote machine");

  fireEvent.click(within(dialog).getByRole("tab", { name: /Projects/ }));
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Linked project role" }), { target: { value: "owner" } });
  cancel();
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Linked project role" }), { target: { value: "member" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Add existing…" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Link Extra project" }));
  cancel();
  fireEvent.click(within(dialog).getByRole("button", { name: "Unlink Extra project" }));

  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Customize avatar" }));
  fireEvent.click(await within(document.body).findByRole("button", { name: "Color" }));
  fireEvent.change(within(document.body).getByLabelText("Custom color"), { target: { value: "#123456" } });
  cancel();
  expect(confirm).toHaveBeenLastCalledWith("Discard unsaved bot state changes?");
});

it("does not treat formatting-only settings edits as unsaved changes", async () => {
  const { dialog } = await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  fireEvent.change(file(dialog, "settings.json"), { target: { value: '{"style":"concise"}' } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(confirm).not.toHaveBeenCalled();
});

it("keeps state drafts and their original revisions on conflicts and realtime refresh", async () => {
  const { slot, dialog, changeCurrent } = await mount({ update: () => { throw new Error("MEMORY.md changed while editing"); } });
  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "Keep my memory draft" } });
  fireEvent.change(file(dialog, "settings.json"), { target: { value: '{"keep":"settings draft"}' } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("MEMORY.md changed");
  changeCurrent({ memory: "Changed elsewhere", updatedAt: 20 }); await slot.behavior.emitRealtime("project-bots-changed", {});
  expect(file(dialog, "MEMORY.md").value).toBe("Keep my memory draft");
  expect(file(dialog, "settings.json").value).toBe('{"keep":"settings draft"}');
  expect(slot.inspection.rpcCalls.filter(call => call.method === "bot_update")).toHaveLength(1);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false); fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(confirm).toHaveBeenCalledWith("Discard unsaved bot state changes?"); expect(slot.getByRole("dialog")).toBe(dialog);
});

it.each(["{", "[]", "null", "4", '{"limit":1e400}'])("retains invalid settings %s without partially saving other fields", async (invalid) => {
  const { slot, dialog } = await mount();
  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "Unsaved memory" } });
  fireEvent.change(file(dialog, "settings.json"), { target: { value: invalid } });
  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await within(dialog).findByRole("alert");
  expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "settings.json" }).value).toBe(invalid);
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
  fireEvent.change(file(dialog, "settings.json"), { target: { value: '{"fixed":true}' } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls).toContainEqual({ method: "bot_update", input: expect.objectContaining({ memory: "Unsaved memory", settings: { fixed: true } }) });
});

it("rejects oversized canonical settings before any mutation", async () => {
  const { slot, dialog } = await mount(); const value = Object.fromEntries(Array.from({ length: 1500 }, (_, index) => [`k${index}`, 0]));
  expect(JSON.stringify(value).length).toBeLessThan(16384); expect(JSON.stringify(value, null, 2).length).toBeGreaterThan(16384);
  fireEvent.change(file(dialog, "settings.json"), { target: { value: JSON.stringify(value) } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("too large");
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
});

it("does not expose stale cached state when preparation fails and allows reopening", async () => {
  const { slot, open } = await mount({ prepareFailures: 1, expectFailure: true });
  expect((await slot.findByRole("alert")).textContent).toContain("Private state unavailable"); expect(slot.queryByRole("dialog")).toBeNull();
  await open(); const dialog = await slot.findByRole("dialog", { name: "Edit bot" });
  expect(file(dialog, "SOUL.md").value).toBe("Fresh private identity");
});

it("blocks duplicate writes and closing while a unified save is pending", async () => {
  let resolve!: (value: BotMetadata) => void; const response = new Promise<BotMetadata>(done => { resolve = done; });
  const { slot, dialog, getCurrent } = await mount({ update: () => response });
  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "Save once" } });
  const save = within(dialog).getByRole("button", { name: "Save bot" }); fireEvent.click(save); fireEvent.click(save);
  expect(slot.inspection.rpcCalls.filter(call => call.method === "bot_update")).toHaveLength(1);
  fireEvent.keyDown(dialog, { key: "Escape" }); expect(slot.getByRole("dialog")).toBe(dialog);
  expect(file(dialog, "settings.json").disabled).toBe(true);
  await act(async () => { resolve({ ...getCurrent(), memory: "Save once" }); });
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
});

it("removes bot AGENTS controls and retains an oversized memory draft without partial submission", async () => {
  const { slot, dialog } = await mount();
  file(dialog, "SOUL.md");
  expect(within(dialog).queryByText("AGENTS.md")).toBeNull();
  const memory = file(dialog, "MEMORY.md");
  fireEvent.change(memory, { target: { value: "x".repeat(MEMORY_MAX_CHARS + 1) } });
  expect(memory.value).toHaveLength(MEMORY_MAX_CHARS + 1);
  expect(within(dialog).getByText(`${MEMORY_MAX_CHARS + 1}/${MEMORY_MAX_CHARS}`)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain(`${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters`);
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
  expect(file(dialog, "MEMORY.md").value).toHaveLength(MEMORY_MAX_CHARS + 1);
  fireEvent.change(file(dialog, "MEMORY.md"), { target: { value: "x".repeat(MEMORY_MAX_CHARS) } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.inspection.rpcCalls.find(call => call.method === "bot_update")?.input).toMatchObject({ memory: "x".repeat(MEMORY_MAX_CHARS) });
  expect(slot.inspection.rpcCalls.find(call => call.method === "bot_update")?.input).not.toHaveProperty("agents");
});

it("reads legacy oversized memory and saves unrelated edits without rewriting it", async () => {
  const { slot, dialog, open, changeCurrent } = await mount();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  changeCurrent({ memory: "L".repeat(8000) });
  await open();
  const reopened = await slot.findByRole("dialog", { name: "Edit bot" });
  expect(file(reopened, "MEMORY.md").value).toHaveLength(8000);
  fireEvent.change(within(reopened).getByRole("textbox", { name: "Bot name" }), { target: { value: "Renamed safely" } });
  fireEvent.click(within(reopened).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  const saved = slot.inspection.rpcCalls.find(call => call.method === "bot_update")!.input;
  expect(saved).toMatchObject({ name: "Renamed safely" });
  expect(saved).not.toHaveProperty("memory");
});
