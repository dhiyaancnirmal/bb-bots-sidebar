// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { useIdleExpression } from "../hooks/use-idle-expression";
import { SidebarBotIcon } from "../components/sidebar-bot-icon";
import { BotIcon } from "../components/bot-icon";
import { BORED_AFTER_MS, SLEEPY_AFTER_MS, GLANCE_MIN_MS, GLANCE_MAX_MS, GLANCE_DURATION_MIN_MS, expressionGlance, glanceDelay, glanceDuration, idleExpression } from "../lib/idle-expression";
import { bot, thread } from "./fixtures";

const avatarProbe = vi.hoisted(() => ({
  plush: [] as Array<Record<string, unknown>>,
}));

vi.mock("@norbert_bodziony/bloub/plush", async () => {
  const actual = await vi.importActual<typeof import("@norbert_bodziony/bloub/plush")>("@norbert_bodziony/bloub/plush");
  return {
    ...actual,
    PlushBot: (props: Record<string, unknown>) => {
      avatarProbe.plush.push(props);
      return actual.PlushBot(props as never);
    },
  };
});

function lastPlushProps() {
  const props = avatarProbe.plush.at(-1);
  expect(props).toBeTruthy();
  return props!;
}

const NOW = 1_800_000_000_000;
let visible = true;
let reduced = false;
let mediaListeners = new Set<() => void>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0);
  visible = true; reduced = false; mediaListeners = new Set();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  vi.stubGlobal("matchMedia", (query: string) => ({ media: query, get matches() { return query.includes("prefers-reduced-motion") && reduced; }, onchange: null,
    addEventListener: (_event: string, listener: () => void) => { if (query.includes("prefers-reduced-motion")) mediaListeners.add(listener); },
    removeEventListener: (_event: string, listener: () => void) => { mediaListeners.delete(listener); },
  }));
});
afterEach(() => { cleanup(); avatarProbe.plush.length = 0; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const input = () => ({ botId: "bot", expression: "curieux" as const, motion: "calm" as const, awake: false, lastActivityAt: NOW as number | null });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
function visibility(next: boolean) { act(() => { visible = next; document.dispatchEvent(new Event("visibilitychange")); }); }

it("uses bored after 30 minutes and sleepy after two hours", () => {
  expect(idleExpression("heureux", BORED_AFTER_MS - 1)).toBe("heureux");
  expect(idleExpression("heureux", BORED_AFTER_MS)).toBe("blase");
  expect(idleExpression("heureux", SLEEPY_AFTER_MS)).toBe("somnolent");
  expect(glanceDelay(() => 0)).toBe(GLANCE_MIN_MS);
  expect(glanceDelay(() => 0.999)).toBeLessThan(GLANCE_MAX_MS);
  expect(glanceDuration(() => 0)).toBe(3000);
  expect(glanceDuration(() => 0.999)).toBeLessThan(5000);
  expect(expressionGlance("curieux", 0, () => 0)).not.toBe("curieux");
  expect(expressionGlance("heureux", BORED_AFTER_MS, () => 0)).toBe("somnolent");
  expect(expressionGlance("heureux", SLEEPY_AFTER_MS, () => 0)).toBe("blase");
});

it("waits minutes between short temporary looks, then returns to the saved expression", () => {
  const { result } = renderHook(() => useIdleExpression(input()));
  expect(result.current).toBe("curieux"); expect(vi.getTimerCount()).toBe(1);
  advance(GLANCE_MIN_MS - 1); expect(result.current).toBe("curieux");
  advance(1); expect(result.current).toBe("neutre");
  advance(GLANCE_DURATION_MIN_MS); expect(result.current).toBe("curieux");
  advance(GLANCE_MIN_MS - 1); expect(result.current).toBe("curieux");
  advance(1); expect(result.current).toBe("neutre");
  expect(vi.getTimerCount()).toBe(1);
});

it("does not reschedule on unrelated renders", () => {
  const { result, rerender } = renderHook(props => useIdleExpression(props), { initialProps: input() });
  advance(GLANCE_MIN_MS / 2); rerender({ ...input() });
  advance(GLANCE_MIN_MS / 2); expect(result.current).toBe("neutre");
});

it("does not synchronize each bot's random looks", () => {
  const first = renderHook(() => useIdleExpression(input()));
  vi.mocked(Math.random).mockReturnValueOnce(0.999);
  const second = renderHook(() => useIdleExpression({ ...input(), botId: "second" }));
  advance(GLANCE_MIN_MS);
  expect(first.result.current).toBe("neutre"); expect(second.result.current).toBe("curieux");
});

it("returns to the chosen face immediately when work starts and restarts idle age when it finishes", () => {
  const props = { ...input(), motion: "still" as const, lastActivityAt: NOW - SLEEPY_AFTER_MS };
  const { result, rerender } = renderHook(value => useIdleExpression(value), { initialProps: props });
  expect(result.current).toBe("somnolent");
  rerender({ ...props, awake: true }); expect(result.current).toBe("curieux"); expect(vi.getTimerCount()).toBe(0);
  advance(SLEEPY_AFTER_MS); expect(result.current).toBe("curieux");
  rerender({ ...props, awake: false }); expect(result.current).toBe("curieux");
  advance(BORED_AFTER_MS - 1); expect(result.current).toBe("curieux");
  advance(1); expect(result.current).toBe("blase");
});

it("new conversation activity cancels a temporary look", () => {
  const { result, rerender } = renderHook(value => useIdleExpression(value), { initialProps: input() });
  advance(GLANCE_MIN_MS); expect(result.current).toBe("neutre");
  rerender({ ...input(), lastActivityAt: Date.now() }); expect(result.current).toBe("curieux");
  advance(GLANCE_MIN_MS - 1); expect(result.current).toBe("curieux");
});

it.each(["still", "reduced"])("keeps long-idle poses but disables random bursts for %s", (mode) => {
  reduced = mode === "reduced";
  const { result } = renderHook(() => useIdleExpression({ ...input(), motion: mode === "still" ? "still" : "calm" }));
  advance(10 * 60_000); expect(result.current).toBe("curieux");
  advance(20 * 60_000); expect(result.current).toBe("blase");
  advance(90 * 60_000); expect(result.current).toBe("somnolent");
  expect(vi.getTimerCount()).toBe(0);
});

it("reacts to reduced-motion changes and cancels an in-progress random look", () => {
  const { result } = renderHook(() => useIdleExpression(input()));
  advance(GLANCE_MIN_MS); expect(result.current).toBe("neutre");
  act(() => { reduced = true; for (const listener of [...mediaListeners]) listener(); });
  expect(result.current).toBe("curieux");
  advance(GLANCE_MIN_MS); expect(result.current).toBe("curieux");
});

it("pauses while hidden and resumes without replaying missed looks", () => {
  const { result, unmount } = renderHook(() => useIdleExpression(input()));
  advance(GLANCE_MIN_MS); expect(result.current).toBe("neutre");
  visibility(false); expect(vi.getTimerCount()).toBe(0);
  advance(4 * 60 * 60_000); expect(vi.getTimerCount()).toBe(0);
  visibility(true); expect(result.current).toBe("somnolent");
  advance(GLANCE_MIN_MS - 1); expect(result.current).toBe("somnolent");
  advance(1); expect(result.current).toBe("blase");
  unmount(); expect(vi.getTimerCount()).toBe(0); expect(mediaListeners.size).toBe(0);
});

it("does not treat bots without history as ancient or rewind age when recent rows disappear", () => {
  const props = { ...input(), motion: "still" as const, lastActivityAt: null as number | null };
  const { result, rerender } = renderHook(value => useIdleExpression(value), { initialProps: props });
  expect(result.current).toBe("curieux");
  advance(10 * 60_000); rerender({ ...props, lastActivityAt: NOW - SLEEPY_AFTER_MS });
  expect(result.current).toBe("curieux");
  advance(20 * 60_000); expect(result.current).toBe("blase");
});

it("honors a newly saved expression instead of leaving a stale idle face", () => {
  const props = { ...input(), expression: "curieux" as "curieux" | "heureux", motion: "still" as const, lastActivityAt: NOW - SLEEPY_AFTER_MS };
  const { result, rerender } = renderHook(value => useIdleExpression(value), { initialProps: props });
  expect(result.current).toBe("somnolent");
  rerender({ ...props, expression: "heureux" }); expect(result.current).toBe("heureux");
  advance(BORED_AFTER_MS - 1); expect(result.current).toBe("heureux");
});

it.each([
  { indicator: "runtime" as const },
  { activity: { workflows: 0, backgroundAgents: 1, backgroundCommands: 0, planMode: 0 } },
  { hasPendingInteraction: true },
  { indicator: "waiting-for-input" as const },
  { indicator: "unread-error" as const, isUnread: true },
])("keeps the bot alert for work or attention anywhere in its conversations: %j", overrides => {
  const rows = [thread("main", NOW - SLEEPY_AFTER_MS), thread("other", NOW - SLEEPY_AFTER_MS, overrides)];
  const { container } = render(<SidebarBotIcon botId="bot" avatar={bot.avatar} threads={rows} idleVariant={0} selected={false} />);
  expect(container.querySelector(".bot-avatar")?.getAttribute("data-expression")).toBe(bot.avatar.expression);
});

it("maps sidebar activity to OpenBot waiting, failed, and working avatar moods", () => {
  const props = { botId: "bot", avatar: bot.avatar, idleVariant: 0, selected: false };
  const { container, rerender } = render(<SidebarBotIcon {...props} threads={[thread("main", NOW, { indicator: "runtime" })]} />);
  const avatar = () => container.querySelector(".bot-avatar")!;
  expect(avatar().getAttribute("data-mood")).toBe("working");
  rerender(<SidebarBotIcon {...props} threads={[thread("main", NOW, { hasPendingInteraction: true })]} />);
  expect(avatar().getAttribute("data-mood")).toBe("waiting");
  rerender(<SidebarBotIcon {...props} threads={[thread("main", NOW, { indicator: "unread-error", isUnread: true })]} />);
  expect(avatar().getAttribute("data-mood")).toBe("failed");
  rerender(<SidebarBotIcon {...props} threads={[thread("main", NOW)]} />);
  expect(avatar().getAttribute("data-mood")).toBe("idle");
});

it("cycles sidebar working faces at OpenBot delays without remounting", async () => {
  const rows = [thread("main", NOW, { indicator: "runtime" })];
  const { container } = render(<SidebarBotIcon botId="bot" avatar={{ ...bot.avatar, motion: "calm" }} threads={rows} idleVariant={0} selected={false} />);
  const props = lastPlushProps();
  const mounts = avatarProbe.plush.length;
  const svg = container.querySelector("svg.bloub-avatar-svg");
  expect(svg).toBeTruthy();
  expect(props.expression).toBe("neutre");
  expect(props.state).toBe("idle");
  expect(props.paused).toBe(false);

  advance(699);
  expect(props.expression).toBe("neutre");
  advance(1);
  await act(async () => {});
  expect(props.expression).toBe("attentif");
  expect(props.state).toBe("idle");
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);

  advance(699);
  expect(props.expression).toBe("attentif");
  advance(1);
  await act(async () => {});
  expect(props.expression).toBe("neutre");
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);
});

it("freezes the working face and disables cycling under reduced motion", () => {
  reduced = true;
  const rows = [thread("main", NOW, { indicator: "runtime" })];
  render(<SidebarBotIcon botId="bot" avatar={bot.avatar} threads={rows} idleVariant={0} selected={false} />);
  const props = lastPlushProps();
  expect(props.expression).toBe("attentif");
  expect(props.state).toBe("idle");
  expect(typeof props.frozenAt).toBe("number");

  advance(10_000);
  expect(props.expression).toBe("attentif");
  expect(props.state).toBe("idle");
  expect(typeof props.frozenAt).toBe("number");
});

it("changes only the sidebar expression, leaving saved metadata and editor/picker previews untouched", () => {
  const avatar = Object.freeze({ ...bot.avatar, motion: "calm" as const });
  const { container } = render(<><SidebarBotIcon botId="bot" avatar={avatar} threads={[thread("main", NOW - SLEEPY_AFTER_MS)]} idleVariant={0} selected={false} /><BotIcon avatar={avatar} label="Saved preview" /></>);
  expect(container.querySelector(".bot-avatar")?.getAttribute("data-expression")).toBe("somnolent");
  expect(container.querySelector('[aria-label="Saved preview"]')?.getAttribute("data-expression")).toBe("curieux");
  expect(avatar.expression).toBe("curieux");
  expect(container.querySelector(".bot-avatar")?.getAttribute("data-color")).toBe(avatar.color);
  expect(container.querySelector(".bot-avatar")?.getAttribute("data-shape")).toBe(avatar.shape);
});
