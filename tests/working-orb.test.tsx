// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { orbState, WorkingOrb } from "../components/ob/working-orb";
import { ConversationStatusIcon } from "../components/conversation-status-icon";
import { thread } from "./fixtures";

afterEach(cleanup);

it.each([
  [{ indicator: "runtime" }, "working"],
  [{ indicator: "background-agent" }, "background"],
  [{ indicator: "background-command" }, "background"],
  [{ indicator: "runtime", runtimeStatus: "compacting" }, "compacting"],
  [{ indicator: "runtime", runtimeStatus: "retrying" }, "retrying"],
] as const)("maps %j to the %s orb", (fields, expected) => {
  expect(orbState(fields as never)).toBe(expected);
});

it("draws the working conversation as an orb, with a label on the wrapper", () => {
  const view = render(<ConversationStatusIcon thread={thread("test", 1, { indicator: "runtime" })} />);
  const icon = view.getByRole("img", { name: "Working" });
  expect(icon.querySelector("svg.ob-working-orb")).not.toBeNull();
});

it("removes its svg when unmounted", () => {
  const view = render(<WorkingOrb />);
  view.unmount();
  expect(document.querySelector("svg.ob-working-orb")).toBeNull();
});
