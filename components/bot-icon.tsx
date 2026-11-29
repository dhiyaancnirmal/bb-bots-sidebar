import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BloubBot, POSES } from "@norbert_bodziony/bloub";
import { PlushBot } from "@norbert_bodziony/bloub/plush";
import { render } from "@solidjs/web";
import { createComponent, createSignal } from "solid-js";
import type { BotAvatar as StoredBotAvatar } from "../lib/appearance";
import { AVATAR_EXPRESSION_IDS, normalizeAvatar } from "../lib/appearance";
import { usePrefersReducedMotion } from "./ui/hooks/use-media-query";
import "./bot-icon.css";

export const PLUSH_ASSET_BASE = "/api/v1/plugins/bots-sidebar/http/plush/";

export type BotAvatarMood = "idle" | "working" | "waiting" | "failed" | "responded" | "connecting" | "asleep";

type BotAvatarProps = {
  avatar: StoredBotAvatar;
  size?: number;
  label?: string;
  /** Back-compatible busy flag; prefer the explicit OpenBot mood when a caller knows it. */
  working?: boolean;
  mood?: BotAvatarMood;
  idleVariant?: number;
  selected?: boolean;
  /** Plush is OpenBot's default; flat is kept as an explicit fallback/test rendering. */
  variant?: "plush" | "flat";
  followPointer?: boolean;
  workingFaces?: boolean;
  /** Controlled editor/picker previews keep their deliberately selected expression on hover. */
  expressionLocked?: boolean;
};

type MoodPresentation = {
  state: string;
  expression: StoredBotAvatar["expression"] | null;
  busy: boolean;
};

const PLUSH_MOODS: Readonly<Record<BotAvatarMood, MoodPresentation>> = {
  idle: { state: "idle", expression: null, busy: false },
  working: { state: "thinking", expression: "attentif", busy: true },
  waiting: { state: "notify", expression: "curieux", busy: false },
  failed: { state: "failed", expression: null, busy: false },
  responded: { state: "idle", expression: "heureux", busy: false },
  connecting: { state: "thinking", expression: "attentif", busy: true },
  asleep: { state: "asleep", expression: null, busy: false },
};

const FLAT_MOODS: Readonly<Record<BotAvatarMood, MoodPresentation>> = {
  idle: { state: "idle", expression: null, busy: false },
  working: { state: "idle", expression: "attentif", busy: true },
  waiting: { state: "idle", expression: "curieux", busy: false },
  failed: { state: "idle", expression: "triste", busy: false },
  responded: { state: "idle", expression: "heureux", busy: false },
  connecting: { state: "swirl", expression: "attentif", busy: true },
  asleep: { state: "idle", expression: "somnolent", busy: false },
};

const AVATAR_FPS = 80;
const BACKGROUND_AVATAR_FPS = 30;
const HOVER_GROUP = "[data-avatar-hover], button, a, [role='button'], [role='link'], [role='menuitem']";
const WORKING_FACE_MIN_MS = 700;
const WORKING_FACE_MAX_MS = 3200;

type HoverFace = {
  state: "idle" | "wink";
  expression: StoredBotAvatar["expression"] | null;
};

const HOVER_WINK: HoverFace = { state: "wink", expression: null };
const HOVER_FACES: readonly HoverFace[] = [
  HOVER_WINK,
  { state: "idle", expression: "surpris" },
  { state: "idle", expression: "excite" },
  { state: "idle", expression: "attentif" },
  { state: "idle", expression: "curieux" },
];

function randomHoverFace(previous: HoverFace | null, resting: StoredBotAvatar["expression"]): HoverFace {
  const choices = HOVER_FACES.filter((face) => face !== previous && face.expression !== resting);
  return choices[Math.floor(Math.random() * choices.length)] ?? HOVER_WINK;
}

function nextWorkingFace(current: StoredBotAvatar["expression"] | null): StoredBotAvatar["expression"] {
  const choices = AVATAR_EXPRESSION_IDS.filter((face) => face !== current);
  return choices[Math.floor(Math.random() * choices.length)] ?? "attentif";
}

type SolidDispose = () => void;

type AvatarSignals = {
  setShape: (value: StoredBotAvatar["shape"]) => void;
  setColor: (value: string) => void;
  setExpression: (value: StoredBotAvatar["expression"]) => void;
  setState: (value: string) => void;
  setPaused: (value: boolean) => void;
  setFps: (value: number) => void;
  setFollow: (value: boolean) => void;
  setFrozenAt: (value: number | undefined) => void;
};

const INSERT_BEFORE_UNDEFINED_PATCHED = Symbol.for("bb-plugin-bots-sidebar.insertBeforeUndefined");

function insertBeforeAcceptsUndefined() {
  try {
    const parent = document.createElement("div");
    const child = document.createElement("span");
    parent.insertBefore(child, undefined as never);
    return parent.firstChild === child;
  } catch {
    return false;
  }
}

function ensureSolidDomCompat() {
  if (typeof Node === "undefined" || typeof document === "undefined") return;
  const current = Node.prototype.insertBefore;
  if ((current as unknown as Record<symbol, true>)[INSERT_BEFORE_UNDEFINED_PATCHED]) return;
  if (insertBeforeAcceptsUndefined()) return;
  const patched = function (this: Node, node: Node, child?: Node | null) {
    return current.call(this, node, child === undefined ? null : child);
  } as typeof current;
  Object.defineProperty(patched, INSERT_BEFORE_UNDEFINED_PATCHED, { value: true });
  Node.prototype.insertBefore = patched;
}

function frozenPose(state: string) {
  const key = state === "wink" || state === "wide" || state === "notify" || state === "swirl" ? state : "idle";
  return (POSES as Record<string, number>)[key] ?? 0;
}

function hashPhase(text: string) {
  let hash = 0;
  for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return (hash % 997) / 31;
}

function subscribeDocumentFocus(notify: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("focus", notify);
  window.addEventListener("blur", notify);
  return () => {
    window.removeEventListener("focus", notify);
    window.removeEventListener("blur", notify);
  };
}

function documentFocusSnapshot() {
  return typeof document !== "undefined" && document.hasFocus();
}

function useDocumentFocused() {
  return useSyncExternalStore(subscribeDocumentFocus, documentFocusSnapshot, () => false);
}

function subscribeDocumentVisibility(notify: () => void) {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

function documentVisibilitySnapshot() {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function useDocumentVisible() {
  return useSyncExternalStore(subscribeDocumentVisibility, documentVisibilitySnapshot, () => true);
}

const onScreenListeners = new WeakMap<Element, (onScreen: boolean) => void>();
let onScreenObserver: IntersectionObserver | undefined;

function observeOnScreen(element: Element, onChange: (onScreen: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") return () => {};
  onScreenObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) onScreenListeners.get(entry.target)?.(entry.isIntersecting);
  });
  onScreenListeners.set(element, onChange);
  onScreenObserver.observe(element);
  return () => {
    onScreenObserver?.unobserve(element);
    onScreenListeners.delete(element);
  };
}

function reactiveProps(staticProps: Record<string, unknown>, accessors: Record<string, () => unknown>) {
  for (const [key, get] of Object.entries(accessors)) {
    Object.defineProperty(staticProps, key, { configurable: true, enumerable: true, get });
  }
  return staticProps;
}

/** OpenBot's Bloub avatar, mounted through its Solid component inside a React-owned host. */
export function BotAvatar({
  avatar: storedAvatar,
  size = 30,
  label,
  working = false,
  idleVariant = 0,
  selected = false,
  mood,
  variant = "plush",
  followPointer = false,
  workingFaces = false,
  expressionLocked = false,
}: BotAvatarProps) {
  const root = useRef<HTMLSpanElement>(null);
  const host = useRef<HTMLSpanElement>(null);
  const signalsRef = useRef<AvatarSignals | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const documentFocused = useDocumentFocused();
  const documentVisible = useDocumentVisible();
  const [onScreen, setOnScreen] = useState(true);
  const [interacting, setInteracting] = useState(false);
  const interactingRef = useRef(false);
  const [hoverFace, setHoverFace] = useState<HoverFace | null>(null);
  const [workingFace, setWorkingFace] = useState<StoredBotAvatar["expression"]>(() => nextWorkingFace(null));
  const [failed, setFailed] = useState(false);
  const avatar = normalizeAvatar(storedAvatar);
  const restingExpressionRef = useRef(avatar.expression);
  const resolvedMood = mood ?? (working ? "working" : "idle");
  const basePresentation = (variant === "flat" ? FLAT_MOODS : PLUSH_MOODS)[resolvedMood];
  const cyclesFaces = workingFaces === true && resolvedMood === "working";
  const presentation: MoodPresentation = cyclesFaces
    ? { state: "idle", expression: reducedMotion ? "attentif" : workingFace, busy: true }
    : basePresentation;
  const busy = presentation.busy;
  const ambientMotion = documentVisible && documentFocused;
  const hovered = interacting && !reducedMotion && resolvedMood === "idle" && !expressionLocked && avatar.motion !== "still";
  const hover = hovered ? hoverFace : null;
  const renderedState = hover?.state ?? presentation.state;
  const renderedExpression = presentation.expression ?? hover?.expression ?? avatar.expression;
  const continuous = avatar.motion === "playful";
  const motionless = avatar.motion === "still";
  const animated = !motionless && !reducedMotion && (
    (followPointer === true && documentFocused && onScreen) ||
    (busy && ambientMotion) ||
    (continuous && documentFocused) ||
    interacting
  );
  const fps = interacting || followPointer === true || continuous ? AVATAR_FPS : BACKGROUND_AVATAR_FPS;
  const paused = !animated;
  const frozenAt = reducedMotion ? frozenPose(renderedState) : undefined;
  const breathing = busy && ambientMotion;
  const phase = hashPhase(`${avatar.shape}:${avatar.color}:${avatar.expression}:${idleVariant}`);

  useEffect(() => {
    restingExpressionRef.current = avatar.expression;
  }, [avatar.expression]);

  useEffect(() => {
    const element = root.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    return observeOnScreen(element, setOnScreen);
  }, []);

  useEffect(() => {
    const element = root.current;
    if (!element) return;

    const group = element.closest<HTMLElement>(`${HOVER_GROUP}, [tabindex]`);
    const interactionTarget = group?.matches(HOVER_GROUP) ? group : element;
    const startInteraction = () => {
      if (!interactingRef.current) {
        setHoverFace((previous) => randomHoverFace(previous, restingExpressionRef.current));
      }
      interactingRef.current = true;
      setInteracting(true);
    };
    const stopInteraction = () => {
      interactingRef.current = false;
      setInteracting(false);
    };
    const startFocusInteraction = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) startInteraction();
    };
    const stopFocusInteraction = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node) || !interactionTarget.contains(event.relatedTarget)) {
        stopInteraction();
      }
    };

    interactionTarget.addEventListener("pointerenter", startInteraction);
    interactionTarget.addEventListener("pointerleave", stopInteraction);
    interactionTarget.addEventListener("focusin", startFocusInteraction);
    interactionTarget.addEventListener("focusout", stopFocusInteraction);

    return () => {
      interactionTarget.removeEventListener("pointerenter", startInteraction);
      interactionTarget.removeEventListener("pointerleave", stopInteraction);
      interactionTarget.removeEventListener("focusin", startFocusInteraction);
      interactionTarget.removeEventListener("focusout", stopFocusInteraction);
    };
  }, []);

  useEffect(() => {
    const cycling = workingFaces === true && resolvedMood === "working" && !reducedMotion && ambientMotion && onScreen;
    if (!cycling) return;

    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(
        () => {
          setWorkingFace((current) => nextWorkingFace(current));
          schedule();
        },
        WORKING_FACE_MIN_MS + Math.random() * (WORKING_FACE_MAX_MS - WORKING_FACE_MIN_MS),
      );
    };
    schedule();

    return () => window.clearTimeout(timer);
  }, [workingFaces, resolvedMood, reducedMotion, ambientMotion, onScreen]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let dispose: SolidDispose | undefined;
    let cancelled = false;
    setFailed(false);
    try {
      ensureSolidDomCompat();
      element.replaceChildren();
      const [shape, setShape] = createSignal(avatar.shape);
      const [color, setColor] = createSignal(avatar.color);
      const [expression, setExpression] = createSignal(renderedExpression);
      const [state, setState] = createSignal(renderedState);
      const [pausedSignal, setPaused] = createSignal(paused);
      const [fpsSignal, setFps] = createSignal(fps);
      const [follow, setFollow] = createSignal(followPointer === true);
      const [frozenAtSignal, setFrozenAt] = createSignal<number | undefined>(frozenAt);
      const accessors = {
        shape,
        color,
        expression,
        state,
        paused: pausedSignal,
        fps: fpsSignal,
        follow,
        frozenAt: frozenAtSignal,
      };
      const makeProps = (extra: Record<string, unknown>) => reactiveProps({
        size: 100,
        autoPause: true,
        initialPhase: phase,
        ariaLabel: "",
        class: "bloub-avatar-svg",
        ...extra,
      }, accessors);
      dispose = render(() => variant === "flat"
        ? createComponent(BloubBot, makeProps({}) as never)
        : createComponent(PlushBot, makeProps({
            assetBase: PLUSH_ASSET_BASE,
            eyeScale: 1.08,
            style: { transform: "scale(1.15)" },
            transition: "pop",
          }) as never), element);
      signalsRef.current = {
        setShape: (value) => { setShape(value); },
        setColor: (value) => { setColor(value); },
        setExpression: (value) => { setExpression(value); },
        setState: (value) => { setState(value); },
        setPaused: (value) => { setPaused(value); },
        setFps: (value) => { setFps(value); },
        setFollow: (value) => { setFollow(value); },
        setFrozenAt: (value) => { setFrozenAt(() => value); },
      };
    } catch {
      if (!cancelled) setFailed(true);
    }
    return () => {
      cancelled = true;
      signalsRef.current = null;
      dispose?.();
      element.replaceChildren();
    };
  }, [variant]);

  useEffect(() => {
    const signals = signalsRef.current;
    if (!signals) return;
    signals.setShape(avatar.shape);
    signals.setColor(avatar.color);
    signals.setExpression(renderedExpression);
    signals.setState(renderedState);
    signals.setPaused(paused);
    signals.setFps(fps);
    signals.setFollow(followPointer === true);
    signals.setFrozenAt(frozenAt);
  }, [avatar.shape, avatar.color, renderedExpression, renderedState, paused, fps, followPointer, frozenAt, variant]);

  return (
    <span
      ref={root}
      className={`bot-avatar bot-avatar-openbot bot-motion-${avatar.motion} ${busy ? "bot-state-working" : `bot-state-idle bot-idle-${idleVariant % 3}`}`}
      style={{ width: size, height: size, "--bot-avatar-color": avatar.color, "--bot-avatar-size": `${size}px`, "--agent-avatar-breathe": breathing ? "0.03" : undefined } as React.CSSProperties}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-color={avatar.color}
      data-shape={avatar.shape}
      data-expression={avatar.expression}
      data-motion={avatar.motion}
      data-state={busy ? "working" : resolvedMood === "asleep" ? "asleep" : "idle"}
      data-mood={resolvedMood}
      data-selected={selected || undefined}
      data-breathe={breathing ? "" : undefined}
    >
      <span ref={host} className="bot-avatar-solid" aria-hidden="true" />
      {failed ? <span className="bot-avatar-fallback" style={{ background: avatar.color }} aria-hidden="true" /> : null}
    </span>
  );
}

/** Compatibility name used by the existing sidebar, picker, editor, and bot page. */
export const BotIcon = BotAvatar;
