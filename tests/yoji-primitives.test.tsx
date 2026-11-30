// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  YojiBadge,
  YojiCardShell,
  YojiDecisionCard,
  YojiDenseRow,
  YojiEmptyState,
  YojiMachinePill,
  YojiProjectPill,
  YojiSectionHeading,
  YojiSkeletonRows,
  YojiStatusDot,
  YojiStatusPill,
} from "../components/yoji";

afterEach(cleanup);

describe("yoji token contract", () => {
  it("scopes the adaptation tokens without replacing BB/OpenBot global accents", () => {
    const css = readFileSync(join(process.cwd(), "yoji-tokens.css"), "utf8");
    expect(css).toContain(".yoji,\n.yoji-scope");
    expect(css).toContain("--yoji-panel:");
    expect(css).toContain("--yoji-bg: var(--background");
    expect(css).toContain("--yoji-card:");
    expect(css).toContain("--yoji-popover:");
    expect(css).toContain("--yoji-b1:");
    expect(css).toContain("--yoji-row-h: 30px");
    expect(css).toContain("--yoji-focus-ring-gap:");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("--yoji-duration-fast: 150ms");
    expect(css).toContain("--yoji-decision-morph-duration: 400ms");
    expect(css).toContain("--yoji-decision-accent:");
    expect(css).toContain("light-dark(");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).not.toMatch(/^\s*--accent\s*:/m);
    expect(css).not.toMatch(/^\s*--ob-accent\s*:/m);
    expect(css).not.toMatch(/^:root\b/m);
  });
});

describe("YojiDenseRow", () => {
  it("composes an interactive child with row states and a keyboard-focus hook", () => {
    render(
      <YojiDenseRow asChild selected trailing={<span>3</span>}>
        <a href="/inbox"><span>Inbox</span><span>3</span></a>
      </YojiDenseRow>,
    );
    const row = screen.getByRole("link", { name: /Inbox/ });
    expect(row.classList.contains("yoji-row")).toBe(true);
    expect(row.getAttribute("data-selected")).toBe("true");
    expect(row.getAttribute("data-yoji-focus-ring")).toBe("inset");
    expect(row.getAttribute("href")).toBe("/inbox");
  });

  it("renders leading, content, trailing, density, and disabled state in shell mode", () => {
    render(
      <YojiDenseRow density="task" disabled leading={<svg data-testid="leading" />} trailing={<span>Now</span>}>
        Review swarm claims
      </YojiDenseRow>,
    );
    const row = screen.getByText("Review swarm claims").closest(".yoji-row")!;
    expect(row.getAttribute("data-density")).toBe("task");
    expect(row.getAttribute("data-disabled")).toBe("true");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.querySelector(".yoji-row-leading")).toBeTruthy();
    expect(row.querySelector(".yoji-row-trailing")?.textContent).toBe("Now");
  });
});

describe("status and metadata primitives", () => {
  it("gives standalone dots an accessible state name and keeps pills visibly textual", () => {
    render(
      <div>
        <YojiStatusDot status="waiting" label="Waiting for input" />
        <YojiStatusPill status="working">Working</YojiStatusPill>
        <YojiBadge>12</YojiBadge>
      </div>,
    );
    expect(screen.getByRole("img", { name: "Waiting for input" }).getAttribute("data-status")).toBe("waiting");
    expect(screen.getByText("Working").closest(".yoji-status-pill")?.getAttribute("data-status")).toBe("working");
    expect(screen.getByText("12").classList.contains("yoji-badge")).toBe(true);
  });

  it("renders project and machine pills as compact named metadata", () => {
    render(
      <div>
        <YojiProjectPill name="Bots" color="#38bdf8" />
        <YojiMachinePill name="Dahj" status="working" />
      </div>,
    );
    const project = screen.getByText("Bots").closest(".yoji-project-pill")!;
    expect(project.querySelector(".yoji-project-color")).toBeTruthy();
    expect((project as HTMLElement).style.getPropertyValue("--yoji-project-color")).toBe("#38bdf8");
    const machine = screen.getByText("Dahj").closest(".yoji-machine-pill")!;
    expect(machine.getAttribute("data-status")).toBe("working");
    expect(machine.querySelector(".yoji-status-dot")).toBeTruthy();
  });
});

describe("layout primitive anatomy", () => {
  it("renders a labeled empty state with one accessible action", () => {
    render(
      <YojiEmptyState
        icon={<svg />}
        title="No decisions waiting"
        description="When a bot needs you, its decision card lands here."
        action={<button type="button">Open swarm board</button>}
      />,
    );
    expect(screen.getByRole("heading", { name: "No decisions waiting" })).toBeTruthy();
    expect(screen.getByText(/decision card lands here/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open swarm board" })).toBeTruthy();
  });

  it("renders skeleton rows as one loading status with reduced-motion-safe pieces", () => {
    const { container } = render(<YojiSkeletonRows count={4} density="compact" label="Loading decisions" />);
    const status = screen.getByRole("status", { name: "Loading decisions" });
    expect(status).toBeTruthy();
    expect(container.querySelectorAll(".yoji-skeleton-row")).toHaveLength(4);
    expect(container.querySelector(".yoji-skeleton-row")?.getAttribute("data-density")).toBe("compact");
    const pieces = Array.from(container.querySelectorAll(".yoji-skeleton-piece"));
    expect(pieces.length).toBeGreaterThan(0);
    expect(pieces.every((piece) => piece.getAttribute("data-yoji-motion") === "reduced-safe")).toBe(true);
  });

  it("renders card shell and section heading contracts for operational pages", () => {
    render(
      <div>
        <YojiSectionHeading title="Active claims" count={7} action={<button type="button">New</button>} />
        <YojiCardShell interactive selected padding="compact">Card body</YojiCardShell>
      </div>,
    );
    expect(screen.getByRole("heading", { name: "Active claims" })).toBeTruthy();
    expect(screen.getByText("7").classList.contains("yoji-section-heading-count")).toBe(true);
    const card = screen.getByText("Card body");
    expect(card.classList.contains("yoji-card")).toBe(true);
    expect(card.getAttribute("data-padding")).toBe("compact");
    expect(card.getAttribute("data-selected")).toBe("true");
    expect(card.getAttribute("data-yoji-focus-ring")).toBe("round");
  });
});

describe("YojiDecisionCard", () => {
  it("renders open decision anatomy and emits only callback actions", () => {
    const onAction = vi.fn();
    const onOther = vi.fn();
    const { container } = render(
      <YojiDecisionCard
        kind="Decision"
        title="Merge the sidebar refresh?"
        summary="Two workers agree the visual pass is done."
        metadata="dec_01JXYZ · bots#14 · a1b2c3d"
        images={[{ src: "/synthetic.png", alt: "Synthetic sidebar preview", caption: "After" }]}
        actions={[{ id: "approve", label: "Approve" }, { id: "reject", label: "Reject" }]}
        onAction={onAction}
        onOther={onOther}
      />,
    );
    expect(screen.getByRole("heading", { name: "Merge the sidebar refresh?" })).toBeTruthy();
    expect(screen.getByText("Decision").closest(".yoji-decision-kind")).toBeTruthy();
    expect(screen.getByText("dec_01JXYZ · bots#14 · a1b2c3d").classList.contains("yoji-decision-metadata")).toBe(true);
    expect(screen.getByAltText("Synthetic sidebar preview").closest("figure")?.textContent).toContain("After");
    expect(screen.getByRole("group", { name: "Decision actions" })).toBeTruthy();

    const approve = screen.getByRole("button", { name: "Approve" });
    const reject = screen.getByRole("button", { name: "Reject" });
    expect(approve.getAttribute("data-emphasis")).toBe("lead");
    expect(approve.getAttribute("data-yoji-focus-ring")).toBe("gap");
    expect(reject.getAttribute("data-emphasis")).toBe("secondary");
    fireEvent.click(approve);
    expect(onAction).toHaveBeenCalledWith("approve");

    const input = screen.getByLabelText("Other decision response") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Need one more contrast pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onOther).toHaveBeenCalledWith("Need one more contrast pass");
    expect(input.value).toBe("");
    expect(container.querySelector(".yoji-decision-card")?.getAttribute("data-yoji-motion")).toBe("reduced-safe");
  });

  it("renders the settled two-line pill and expands its details from the pill button", () => {
    const onExpandedChange = vi.fn();
    const { container } = render(
      <YojiDecisionCard
        title="Merge the sidebar refresh?"
        summary="Two workers agree the visual pass is done."
        metadata="dec_01JXYZ"
        settlement={{ outcome: "approved", label: "Approved — merge now", detail: "Chosen by Dhiyaan" }}
        onExpandedChange={onExpandedChange}
      />,
    );
    const card = container.querySelector(".yoji-decision-card")!;
    expect(card.getAttribute("data-state")).toBe("settled");
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(card.classList.contains("yoji-decision-card-settled")).toBe(true);
    expect(card.querySelector(".yoji-decision-settled-mark")?.getAttribute("data-outcome")).toBe("approved");
    expect(card.querySelector(".yoji-decision-settled-lines")?.children).toHaveLength(2);
    expect(card.querySelector(".yoji-decision-settled-label")?.textContent).toBe("Approved — merge now");
    expect(card.querySelector(".yoji-decision-settled-detail")?.textContent).toBe("Chosen by Dhiyaan");

    const toggle = screen.getByRole("button", { name: /Approved — merge now/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("data-yoji-focus-ring")).toBe("round");
    const details = card.querySelector(".yoji-decision-settled-details")!;
    expect(details.getAttribute("hidden")).not.toBeNull();

    fireEvent.click(toggle);
    expect(onExpandedChange).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(details.getAttribute("hidden")).toBeNull();
    expect(screen.getByRole("heading", { name: "Merge the sidebar refresh?" })).toBeTruthy();
    expect(screen.getByText("dec_01JXYZ")).toBeTruthy();
  });
});
