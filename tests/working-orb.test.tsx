// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { orbState, WorkingOrb } from "../components/ob/working-orb";
import { StatusBadge } from "../components/ob/thread-status";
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

it("draws the working conversation as an orb inside the status badge", () => {
  const view = render(<StatusBadge status="working" unread={0} thread={thread("test", 1, { indicator: "runtime" })} />);
  const badge = view.container.querySelector(".agent-row-agent-status-working");
  expect(badge?.querySelector("svg.ob-working-orb")).not.toBeNull();
});

it("removes its svg when unmounted", () => {
  const view = render(<WorkingOrb />);
  view.unmount();
  expect(document.querySelector("svg.ob-working-orb")).toBeNull();
});
