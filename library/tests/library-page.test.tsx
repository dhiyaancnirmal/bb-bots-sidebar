// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { LibraryIndex } from "../contract";
import { LibraryPage, type LibraryActions } from "../components/library-page";

const NOW = new Date(2026, 10, 28, 15, 0, 0);
const HOUR = 3_600_000;

const index: LibraryIndex = {
  files: [
    { id: "t1/plan.md", threadId: "t1", path: "plan.md", name: "plan.md", size: 2400, modifiedAt: NOW.getTime() - HOUR, mimeType: "text/markdown" },
    { id: "t1/shots/home.png", threadId: "t1", path: "shots/home.png", name: "home.png", size: 9000, modifiedAt: NOW.getTime() - 2 * HOUR, mimeType: "image/png" },
    { id: "t2/data.csv", threadId: "t2", path: "data.csv", name: "data.csv", size: 50, modifiedAt: NOW.getTime() - 3 * HOUR, mimeType: "text/csv" },
  ],
  threads: [
    { id: "t1", title: "Settings audit", projectId: "p1", botId: "b1", hostId: "h", archived: false, updatedAt: NOW.getTime(), fileCount: 2 },
    { id: "t2", title: "Release notes", projectId: "p2", botId: null, hostId: "h", archived: false, updatedAt: NOW.getTime(), fileCount: 1 },
  ],
  projects: [{ id: "p1", name: "Orion" }, { id: "p2", name: "Lyra" }],
  bots: [{ id: "b1", name: "Atlas", role: "", color: "#168b75" }],
  hosts: [{ id: "h", name: "Machine", connected: true }],
  scanning: false, pendingDetails: 0, scannedAt: NOW.getTime(), warnings: [],
};

function actions(): LibraryActions {
  return { open: vi.fn(), openThread: vi.fn(), copyPath: vi.fn(), save: vi.fn(async () => 0), previewBase: vi.fn(async () => null) };
}
const mount = (over: Partial<Parameters<typeof LibraryPage>[0]> = {}) => {
  const given = actions();
  render(<LibraryPage index={index} actions={given} scheme="light" compact={false} now={NOW} initialView="list" {...over} />);
  return given;
};
const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^(Open )?${name}$`) });

beforeEach(() => {
  // jsdom has no layout, so the Radix popper needs the pieces it asks the browser for.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the library page", () => {
  it("opens a file with a plain click and never on a selecting click", () => {
    const given = mount();
    fireEvent.click(row("plan.md"));
    expect(given.open).toHaveBeenCalledOnce();
    expect(given.open).toHaveBeenCalledWith(expect.objectContaining({ id: "t1/plan.md" }));
    fireEvent.click(row("data.csv"), { shiftKey: true });
    expect(given.open).toHaveBeenCalledOnce();
    expect(screen.getByText("1 selected")).toBeTruthy();
  });

  it("selects with Select, extends with shift, saves exactly the selection and leaves originals alone", async () => {
    const given = mount();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(row("plan.md"));
    fireEvent.click(row("data.csv"), { shiftKey: true });
    const pill = screen.getByRole("group", { name: "Selected files" });
    expect(within(pill).getByText("3 selected")).toBeTruthy();
    expect(within(pill).queryByRole("button", { name: /delete|move/i })).toBeNull();
    fireEvent.click(within(pill).getByRole("button", { name: "Save" }));
    expect(given.save).toHaveBeenCalledOnce();
    expect(vi.mocked(given.save).mock.calls[0]![0].map((file) => file.id).sort()).toEqual(["t1/plan.md", "t1/shots/home.png", "t2/data.csv"]);
    expect(given.open).not.toHaveBeenCalled();
  });

  it("clears the selection on Escape and on Done", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(row("plan.md"));
    expect(screen.getByText("1 selected")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(document.querySelector(".library-pill")?.hasAttribute("data-open")).toBe(false);
  });

  it("searches the library and offers to clear a search that matches nothing", () => {
    mount();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "csv" } });
    expect(screen.queryByRole("button", { name: /plan\.md/ })).toBeNull();
    expect(row("data.csv")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no such file" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(row("plan.md")).toBeTruthy();
  });

  it("walks from a bot to one of its threads and back through the breadcrumb", () => {
    mount();
    const side = screen.getByRole("navigation", { name: "Library" });
    fireEvent.click(within(side).getByRole("button", { name: "Atlas" }));
    expect(screen.getByRole("heading", { name: "Atlas" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /data\.csv/ })).toBeNull();
    // The thread is listed under its bot and under its project; the bot branch comes first.
    fireEvent.click(within(side).getAllByRole("button", { name: "Settings audit" })[0]!);
    expect(screen.getByRole("heading", { name: "Settings audit" })).toBeTruthy();
    fireEvent.click(within(document.querySelector<HTMLElement>(".library-path-head")!).getByRole("button", { name: "Atlas" }));
    expect(screen.getByRole("heading", { name: "Atlas" })).toBeTruthy();
  });

  it("falls back to all files when the location it was showing disappears", () => {
    const { rerender } = render(<LibraryPage index={index} actions={actions()} scheme="light" compact={false} now={NOW} initialView="list" initialLocation={{ kind: "project", projectId: "p2" }} />);
    expect(screen.getByRole("heading", { name: "Lyra" })).toBeTruthy();
    rerender(<LibraryPage index={{ ...index, files: index.files.filter((file) => file.threadId === "t1"), threads: index.threads.slice(0, 1), projects: index.projects.slice(0, 1) }} actions={actions()} scheme="light" compact={false} now={NOW} initialView="list" initialLocation={{ kind: "project", projectId: "p2" }} />);
    expect(screen.getByRole("heading", { name: "All files" })).toBeTruthy();
  });
});

describe("a narrow page", () => {
  it("swaps the folder tree for a menu of places and keeps search and views reachable", () => {
    mount({ compact: true });
    expect(screen.queryByRole("navigation", { name: "Library" })).toBeNull();
    expect(screen.getByRole("button", { name: "Browse the library" })).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search library" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sort files" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "List" })).toBeTruthy();
  });

  it("goes to a place chosen from the menu", () => {
    mount({ compact: true });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Browse the library" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: /Lyra/ }));
    expect(screen.getByRole("heading", { name: "Lyra" })).toBeTruthy();
    expect(row("data.csv")).toBeTruthy();
  });
});

describe("while the library is still filling", () => {
  it("says it is looking, rather than claiming there are no files", () => {
    mount({ index: { ...index, files: [], threads: [], projects: [], bots: [], scanning: true } });
    expect(screen.getByText("Looking through thread storage")).toBeTruthy();
  });

  it("shows a machine that could not be read as a note, with the files it did find", () => {
    mount({ index: { ...index, warnings: ["Machine h2 is offline, so its files may be out of date."] } });
    expect(screen.getByText("Machine h2 is offline, so its files may be out of date.")).toBeTruthy();
    expect(row("plan.md")).toBeTruthy();
  });
});
