// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import { ConversationDialog, type ConversationTarget } from "../components/conversation-dialog";
import { bot, personalEnvironment } from "./fixtures";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  return { ...sdk, experimental_NewThreadComposer: (_props: NewThreadComposerProps) => createElement("div", { "data-testid": "new-thread-composer" }) };
});

afterEach(cleanup);

function target(kind: ConversationTarget["kind"]): ConversationTarget {
  return { bot, kind, projectId: "project", environment: personalEnvironment, makeMain: false, ...(kind === "fork" ? { sourceThreadId: "source" } : {}) };
}

it("uses project-agnostic bot copy that stays true after the picker changes projects", () => {
  const view = render(<ConversationDialog target={target("bot")} onClose={() => {}} onCreate={async () => {}} />);
  expect(view.getByText(`Start a conversation with ${bot.name}. Choose the project, machine, and harness before sending.`)).toBeTruthy();
  expect(view.queryByText(/without a project/)).toBeNull();
});

it("keeps worktree, project, and fork descriptions accurate when the project picker changes", () => {
  const cases = [
    ["worktree", "Start in a fresh worktree. Choose the project, branch, machine, and harness before sending."],
    ["project", "Start in a project checkout. Choose the project, machine, and harness before sending."],
    ["fork", "Continue this conversation in the same BB environment."],
  ] as const;
  for (const [kind, copy] of cases) {
    const view = render(<ConversationDialog target={target(kind)} onClose={() => {}} onCreate={async () => {}} />);
    expect(view.getByText(copy)).toBeTruthy();
    view.unmount();
  }
});
