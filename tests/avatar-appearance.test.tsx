// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSlot } from "./sidebar-host";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AvatarAppearance } from "../components/avatar-appearance";
import { POSES } from "@norbert_bodziony/bloub";
import { BotIcon, type BotAvatarMood } from "../components/bot-icon";
import {
  AVATAR_COLORS,
  AVATAR_COLOR_LABELS,
  AVATAR_EXPRESSIONS,
  AVATAR_MOTIONS,
  AVATAR_SHAPE_IDS,
  AVATAR_SHAPES,
  type BotAvatar,
} from "../lib/appearance";
import { bot, personalProjectId, thread } from "./fixtures";

const avatarProbe = vi.hoisted(() => ({
  plush: [] as Array<Record<string, unknown>>,
  flat: [] as Array<Record<string, unknown>>,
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

vi.mock("@norbert_bodziony/bloub", async () => {
  const actual = await vi.importActual<typeof import("@norbert_bodziony/bloub")>("@norbert_bodziony/bloub");
  return {
    ...actual,
    BloubBot: (props: Record<string, unknown>) => {
      avatarProbe.flat.push(props);
      return actual.BloubBot(props as never);
    },
  };
});

const app = await loadPluginApp(() => import("../app"));
afterEach(async () => {
  cleanup();
  avatarProbe.plush.length = 0;
  avatarProbe.flat.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Radix restores focus on the next task. Let it finish before jsdom's
  // CustomEvent realm is torn down and the next file creates a fresh one.
  await new Promise(resolve => setTimeout(resolve, 0));
});

const base: BotAvatar = { color: "#2fbfa0", shape: "cercle", expression: "curieux", motion: "still" };

function mountPanel(avatar = base, onChange = vi.fn()) {
  return { ...render(<TooltipProvider><AvatarAppearance avatar={avatar} onChange={onChange} /></TooltipProvider>), onChange };
}

async function mountSidebar() {
  const slot = renderSlot(app.threadLists[0]!, {
    activeThreadId: "main", activeProjectId: "project", isCompactViewport: false,
    onNavigate: vi.fn(), searchQuery: "",
  }, {
    sidebarThreads: {
      projects: [{ id: "project", name: "Test bot", isPersonal: false, href: "/projects/project", settingsHref: "/projects/project/settings" }],
      threads: [thread("main", 1000)],
    },
    rpc: {
      bots_list: () => ({
        personalProjectId, bots: [bot], hosts: [{ id: "host", name: "Local", connected: true }],
        sections: [], projects: [{ id: "project", name: "Project" }],
        threadBindings: [{ threadId: "main", botId: bot.id }], warnings: [],
      }),
      bot_create: (input: unknown) => {
        const value = input as { name: string; avatar: BotAvatar };
        return { ...bot, id: "created", name: value.name, avatar: value.avatar, mainThreadId: null };
      },
      bot_update: () => bot,
      bot_prepare: () => bot,
    },
  });
  await slot.findByText("Test bot");
  return slot;
}

function lastPlushProps() {
  const props = avatarProbe.plush.at(-1);
  expect(props).toBeTruthy();
  return props!;
}

function avatarValues(props: Record<string, unknown>) {
  return {
    expression: props.expression,
    state: props.state,
    fps: props.fps,
    paused: props.paused,
    frozenAt: props.frozenAt,
    follow: props.follow,
  };
}

it("renders every Bloub shape and expression through the avatar component", async () => {
  const shapes = render(<>{AVATAR_SHAPE_IDS.map((shape) => <BotIcon key={shape} variant="flat" avatar={{ ...base, shape }} size={40} label={shape} />)}</>);
  await waitFor(() => expect(shapes.container.querySelectorAll("svg.bloub-avatar-svg")).toHaveLength(AVATAR_SHAPE_IDS.length));
  for (const shape of AVATAR_SHAPE_IDS) {
    expect(shapes.getByRole("img", { name: shape }).getAttribute("data-shape")).toBe(shape);
  }
  shapes.unmount();

  const expressions = render(<>{AVATAR_EXPRESSIONS.map((expression) => <BotIcon key={expression.id} variant="flat" avatar={{ ...base, expression: expression.id }} size={40} label={expression.label} selected />)}</>);
  await waitFor(() => expect(expressions.container.querySelectorAll("svg.bloub-avatar-svg")).toHaveLength(AVATAR_EXPRESSIONS.length));
  for (const expression of AVATAR_EXPRESSIONS) {
    expect(expressions.getByRole("img", { name: expression.label }).getAttribute("data-expression")).toBe(expression.id);
  }
  expressions.unmount();
});

it("uses Plush by default with plugin-owned texture URLs", async () => {
  const { container } = render(<BotIcon avatar={{ ...base, shape: "galet", color: "#e8483f" }} label="Plush bot" />);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  await waitFor(() => {
    const textures = Array.from(container.querySelectorAll("image")).map((node) => node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "");
    expect(textures.some((href) => href.startsWith("/api/v1/plugins/bots-sidebar/http/plush/"))).toBe(true);
  });
  expect(container.querySelector(".bot-avatar")?.getAttribute("data-shape")).toBe("galet");
});

it("renders Plush behind bb's insertBefore crash-isolation wrapper", async () => {
  const original = Node.prototype.insertBefore;
  const hostWrapped = function (this: Node, node: Node, child?: Node | null) {
    if (child !== null && child!.parentNode !== this) return original.call(this, node, null);
    return original.call(this, node, child ?? null);
  } as typeof original;
  Node.prototype.insertBefore = hostWrapped;
  try {
    expect(() => document.createElement("div").insertBefore(document.createElement("span"), undefined as never)).toThrow("parentNode");
    const { container } = render(<BotIcon avatar={{ ...base, shape: "galet", color: "#e8483f" }} label="Plush bot" />);
    await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
    expect(container.querySelector(".bot-avatar-fallback")).toBeNull();
  } finally {
    Node.prototype.insertBefore = original;
  }
});

it("exposes OpenBot's working, mood, motion, and reduced-motion states", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const { container, rerender } = render(<BotIcon variant="flat" avatar={{ ...base, motion: "playful" }} working label="Working bot" />);
  const avatar = () => container.querySelector(".bot-avatar")!;
  expect(avatar().getAttribute("data-state")).toBe("working");
  expect(avatar().getAttribute("data-mood")).toBe("working");
  expect(avatar().hasAttribute("data-breathe")).toBe(true);
  rerender(<BotIcon variant="flat" avatar={{ ...base, expression: "somnolent" }} label="Sleepy-faced bot" />);
  expect(avatar().getAttribute("data-state")).toBe("idle");
  expect(avatar().getAttribute("data-mood")).toBe("idle");
  expect(avatar().getAttribute("data-expression")).toBe("somnolent");
  expect(avatar().hasAttribute("data-breathe")).toBe(false);
  rerender(<BotIcon variant="flat" avatar={base} mood="asleep" label="Hidden bot" />);
  expect(avatar().getAttribute("data-state")).toBe("asleep");
  expect(avatar().getAttribute("data-mood")).toBe("asleep");
  rerender(<BotIcon variant="flat" avatar={base} mood="waiting" label="Waiting bot" />);
  expect(avatar().getAttribute("data-state")).toBe("idle");
  expect(avatar().getAttribute("data-mood")).toBe("waiting");
  rerender(<BotIcon variant="flat" avatar={{ ...base, motion: "still" }} label="Still bot" />);
  expect(avatar().getAttribute("data-motion")).toBe("still");
});

it("wakes an idle calm avatar with a hover face at 80 fps without remounting", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Hover bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const svg = container.querySelector("svg.bloub-avatar-svg");
  const props = lastPlushProps();
  const mounts = avatarProbe.plush.length;
  expect(avatarValues(props)).toMatchObject({ expression: "curieux", state: "idle", fps: 30, paused: true, frozenAt: undefined });

  fireEvent.pointerEnter(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).expression).toBe("surpris"));
  expect(avatarValues(props)).toMatchObject({ state: "idle", fps: 80, paused: false });
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);

  fireEvent.pointerLeave(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).expression).toBe("curieux"));
  expect(avatarValues(props)).toMatchObject({ state: "idle", fps: 30, paused: true });
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);
});

it("uses the same hover face for visible keyboard focus and restores it on focusout", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Focus bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();
  const button = container.querySelector("button")!;
  vi.spyOn(button, "matches").mockImplementation(function (this: Element, selector: string) {
    if (selector === ":focus-visible") return true;
    return Element.prototype.matches.call(this, selector);
  });

  fireEvent.focusIn(button);
  await waitFor(() => expect(avatarValues(props).expression).toBe("surpris"));
  fireEvent.focusOut(button);
  await waitFor(() => expect(avatarValues(props).expression).toBe("curieux"));
});

it("excludes the resting expression and previous hover face from later hover choices", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.999);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Hover bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();
  const button = container.querySelector("button")!;

  fireEvent.pointerEnter(button);
  await waitFor(() => expect(avatarValues(props).expression).toBe("attentif"));
  fireEvent.pointerLeave(button);
  await waitFor(() => expect(avatarValues(props).expression).toBe("curieux"));
  fireEvent.pointerEnter(button);
  await waitFor(() => expect(avatarValues(props).expression).toBe("excite"));
});

it.each([
  ["working", "thinking", "attentif"],
  ["waiting", "notify", "curieux"],
  ["failed", "failed", "neutre"],
] as Array<[BotAvatarMood, string, string]>)("keeps the %s mood ahead of hover", async (mood, state, expression) => {
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "neutre", motion: "calm" }} mood={mood} label="Busy bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();

  fireEvent.pointerEnter(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props)).toMatchObject({ expression, state });
});

it("keeps a controlled preview on its selected expression while hovered", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} expressionLocked label="Preview bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();

  fireEvent.pointerEnter(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props)).toMatchObject({ expression: "curieux", state: "idle" });
});

it("suppresses the hover morph for still avatars", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "still" }} label="Still bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();

  fireEvent.pointerEnter(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props)).toMatchObject({ expression: "curieux", state: "idle", paused: true });
});

it("freezes the pose and suppresses the hover morph under reduced motion", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query.includes("prefers-reduced-motion"),
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  const { container } = render(<button type="button"><BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Reduced bot" /></button>);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const props = lastPlushProps();
  expect(avatarValues(props).frozenAt).toBe(POSES.idle);

  fireEvent.pointerEnter(container.querySelector("button")!);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props)).toMatchObject({ expression: "curieux", state: "idle", frozenAt: POSES.idle, paused: true });
});

it("uses 80 fps for playful motion and pointer following without remounting", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const { container, rerender } = render(<BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Motion bot" />);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const svg = container.querySelector("svg.bloub-avatar-svg");
  const props = lastPlushProps();
  const mounts = avatarProbe.plush.length;
  expect(avatarValues(props).fps).toBe(30);

  rerender(<BotIcon avatar={{ ...base, expression: "curieux", motion: "playful" }} label="Motion bot" />);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props).paused).toBe(false);
  rerender(<BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} followPointer label="Motion bot" />);
  await waitFor(() => expect(avatarValues(props).fps).toBe(80));
  expect(avatarValues(props)).toMatchObject({ follow: true, paused: false });
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);
});

it("updates shape, color, and resting expression through the same Solid host", async () => {
  const { container, rerender } = render(<BotIcon avatar={{ ...base, expression: "curieux", motion: "calm" }} label="Morphing bot" />);
  await waitFor(() => expect(container.querySelector("svg.bloub-avatar-svg")).toBeTruthy());
  const svg = container.querySelector("svg.bloub-avatar-svg");
  const props = lastPlushProps();
  const mounts = avatarProbe.plush.length;

  rerender(<BotIcon avatar={{ ...base, color: "#e152b0", shape: "nuage", expression: "heureux", motion: "calm" }} label="Morphing bot" />);
  await waitFor(() => expect(props.expression).toBe("heureux"));
  expect(props.shape).toBe("nuage");
  expect(props.color).toBe("#e152b0");
  expect(avatarProbe.plush.length).toBe(mounts);
  expect(container.querySelector("svg.bloub-avatar-svg")).toBe(svg);
});

it("offers compact category choosers instead of a 16-row expression list", () => {
  const { getByRole, queryByRole, getByLabelText } = mountPanel({ ...base, motion: "playful" });
  expect(getByRole("group", { name: "Appearance category" })).toBeTruthy();
  expect(getByRole("button", { name: "Randomize appearance" })).toBeTruthy();
  const expressions = getByRole("group", { name: "Expression" });
  expect(expressions.querySelectorAll("button")).toHaveLength(16);
  for (const avatar of Array.from(expressions.querySelectorAll(".bot-avatar"))) expect(avatar.getAttribute("data-motion")).toBe("still");
  fireEvent.pointerEnter(within(expressions).getByRole("button", { name: "Neutral" }));
  expect(avatarProbe.plush[0]?.expression).toBe("neutre");
  expect(queryByRole("group", { name: "Shape" })).toBeNull();
  fireEvent.click(getByRole("button", { name: "Shape" }));
  const shapes = getByRole("group", { name: "Shape" });
  expect(shapes.querySelectorAll("button")).toHaveLength(13);
  expect(Array.from(shapes.querySelectorAll(".bot-avatar"), (avatar) => avatar.getAttribute("data-shape"))).toEqual(AVATAR_SHAPES.map((shape) => shape.id));
  expect(shapes.querySelector('[data-shape="goutte"]')).toBeNull();
  for (const avatar of Array.from(shapes.querySelectorAll(".bot-avatar"))) expect(avatar.getAttribute("data-motion")).toBe("still");
  fireEvent.click(getByRole("button", { name: "Color" }));
  const colors = getByRole("group", { name: "Color" });
  expect(colors.querySelectorAll("button")).toHaveLength(17);
  for (const color of AVATAR_COLORS) expect(getByRole("button", { name: AVATAR_COLOR_LABELS[color] })).toBeTruthy();
  expect(getByLabelText("Custom color")).toBeTruthy();
  fireEvent.click(getByRole("button", { name: "Motion" }));
  for (const motion of AVATAR_MOTIONS) expect(getByRole("button", { name: motion.label })).toBeTruthy();
});

it("randomizes a full appearance without touching category chrome", () => {
  const { getByRole, onChange } = mountPanel();
  fireEvent.click(getByRole("button", { name: "Randomize appearance" }));
  expect(onChange).toHaveBeenCalledTimes(1);
  const next = onChange.mock.calls[0]![0] as BotAvatar;
  expect(AVATAR_COLORS).toContain(next.color);
  expect(AVATAR_SHAPES.map((shape) => shape.id)).toContain(next.shape);
  expect(AVATAR_EXPRESSIONS.map((expression) => expression.id)).toContain(next.expression);
  expect(AVATAR_MOTIONS.map((motion) => motion.id)).toContain(next.motion);
});

it("does not reroll an existing bot when opening edit or switching tabs", async () => {
  const slot = await mountSidebar();
  fireEvent.contextMenu(slot.getByText("Test bot"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit bot…" }));
  const dialog = await slot.findByRole("dialog", { name: "Edit bot" });
  const preview = () => within(dialog).getByRole("img", { name: "Bot preview" });
  expect(preview().getAttribute("data-color")).toBe(bot.avatar.color);
  expect(preview().getAttribute("data-shape")).toBe(bot.avatar.shape);
  expect(preview().getAttribute("data-expression")).toBe(bot.avatar.expression);
  expect(preview().getAttribute("data-motion")).toBe(bot.avatar.motion);
  fireEvent.click(within(dialog).getByRole("button", { name: "Customize avatar" }));
  expect(preview().getAttribute("data-expression")).toBe("curieux");
  fireEvent.click(await slot.findByRole("button", { name: "Happy" }));
  expect(preview().getAttribute("data-expression")).toBe("heureux");
  fireEvent.keyDown(slot.getByRole("dialog", { name: "Bot appearance" }), { key: "Escape" });
  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Customize avatar" }));
  expect(preview().getAttribute("data-expression")).toBe("heureux");
  expect(preview().getAttribute("data-shape")).toBe(bot.avatar.shape);
});

it("rolls a draft once and keeps it while switching editor tabs", async () => {
  const slot = await mountSidebar();
  fireEvent.keyDown(slot.getByRole("button", { name: "Create…" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Bot" }));
  const dialog = await slot.findByRole("dialog", { name: "Create bot" });
  const preview = () => within(dialog).getByRole("img", { name: "Bot preview" });
  const first = {
    shape: preview().getAttribute("data-shape"),
    expression: preview().getAttribute("data-expression"),
    motion: preview().getAttribute("data-motion"),
    fill: preview().getAttribute("data-color"),
  };
  expect(AVATAR_SHAPES.map((shape) => shape.id)).toContain(first.shape);
  expect(AVATAR_EXPRESSIONS.map((expression) => expression.id)).toContain(first.expression);
  expect(AVATAR_MOTIONS.map((motion) => motion.id)).toContain(first.motion);
  expect(AVATAR_COLORS).toContain(first.fill);
  fireEvent.click(within(dialog).getByRole("tab", { name: /Projects/ }));
  fireEvent.click(within(dialog).getByRole("tab", { name: "Bot" }));
  fireEvent.click(within(dialog).getByRole("tab", { name: "Context" }));
  expect(preview().getAttribute("data-shape")).toBe(first.shape);
  expect(preview().getAttribute("data-expression")).toBe(first.expression);
  expect(preview().getAttribute("data-motion")).toBe(first.motion);
  expect(preview().getAttribute("data-color")).toBe(first.fill);
});

it("offers one small dice beside the avatar and saves its result only on explicit Save", async () => {
  const slot = await mountSidebar();
  fireEvent.contextMenu(slot.getByText("Test bot"));
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit bot…" }));
  const dialog = await slot.findByRole("dialog", { name: "Edit bot" });
  const dice = within(dialog).getByRole("button", { name: "Randomize appearance" });
  expect(dice.parentElement?.querySelector('[aria-label="Customize avatar"]')).toBeTruthy();
  expect(dice.querySelector("svg")?.getAttribute("width")).toBe("14");
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try { fireEvent.click(dice); } finally { random.mockRestore(); }
  const preview = within(dialog).getByRole("img", { name: "Bot preview" });
  const avatar = { color: preview.getAttribute("data-color"), shape: preview.getAttribute("data-shape"), expression: preview.getAttribute("data-expression"), motion: preview.getAttribute("data-motion") };
  expect(avatar).not.toEqual(bot.avatar);
  expect(slot.inspection.rpcCalls.some(call => call.method === "bot_update")).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Customize avatar" }));
  const appearance = await slot.findByRole("dialog", { name: "Bot appearance" });
  expect(within(appearance).queryByRole("button", { name: "Randomize appearance" })).toBeNull();
  fireEvent.keyDown(appearance, { key: "Escape" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save bot" }));
  await waitFor(() => expect(slot.inspection.rpcCalls).toContainEqual({ method: "bot_update", input: expect.objectContaining({ avatar }) }));
});
