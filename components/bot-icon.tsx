import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { POSES } from "@norbert_bodziony/bloub";
import { PlushBot } from "@norbert_bodziony/bloub/plush";
import { render } from "@solidjs/web";
import { createComponent, createSignal } from "solid-js";
import { AVATAR_EXPRESSION_IDS, normalizeAvatar, type AvatarExpression, type BotAvatar } from "../lib/appearance";
import { usePrefersReducedMotion } from "../hooks/use-media-query";
import { useDocumentVisible, useWindowFocused } from "../hooks/use-window-focused";
import "./bot-icon.css";

const PLUSH_ASSET_BASE = "/api/v1/plugins/bots-sidebar/http/plush/";

/** What the bot is doing, as its face shows it. Working keeps it moving; a mood's expression wins over hover. */
const MOODS = {
  idle: { state: "idle", expression: null },
  working: { state: "thinking", expression: "attentif" },
  waiting: { state: "idle", expression: "curieux" },
  failed: { state: "failed", expression: null },
  asleep: { state: "asleep", expression: null },
} as const;
export type BotAvatarMood = keyof typeof MOODS;

type Face = { state: "idle" | "wink" | "thinking" | "failed" | "asleep"; expression: AvatarExpression | null };

const HOVER_GROUP = "[data-avatar-hover], button, a, [role='button'], [role='link'], [role='menuitem']";
const HOVER_WINK: Face = { state: "wink", expression: null };
const HOVER_FACES: readonly Face[] = [
  HOVER_WINK,
  { state: "idle", expression: "surpris" },
  { state: "idle", expression: "excite" },
  { state: "idle", expression: "attentif" },
  { state: "idle", expression: "curieux" },
];

const pickRandom = <T,>(choices: readonly T[]): T | undefined => choices[Math.floor(Math.random() * choices.length)];

function hashPhase(text: string) {
  let hash = 0;
  for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return (hash % 997) / 31;
}

// BB wraps Node.insertBefore to isolate plugin crashes, and its wrapper rejects the `undefined`
// anchor Solid passes. Translate it to `null`, which is what the DOM does natively.
const compatible = new WeakSet();
function ensureSolidDomCompat() {
  const current: unknown = Reflect.get(Node.prototype, "insertBefore");
  if (!(current instanceof Function) || compatible.has(current)) return;
  const host = current;
  try {
    const parent = document.createElement("div");
    const child = document.createElement("span");
    Reflect.apply(host, parent, [child, undefined]);
    if (parent.firstChild === child) return;
  } catch { /* patch below */ }
  function insertBefore<T extends Node>(this: Node, node: T, child?: Node | null): T {
    Reflect.apply(host, this, [node, child ?? null]);
    return node;
  }
  compatible.add(insertBefore);
  Node.prototype.insertBefore = insertBefore;
}

const onScreenListeners = new WeakMap<Element, (onScreen: boolean) => void>();
let onScreenObserver: IntersectionObserver | undefined;

function observeOnScreen(element: Element, onChange: (onScreen: boolean) => void) {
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

type Pose = { shape: BotAvatar["shape"]; color: string; expression: AvatarExpression; state: Face["state"]; paused: boolean; fps: number; frozenAt: number | undefined };

/** OpenBot's Bloub avatar, mounted through its Solid component inside a React-owned host. */
export function BotIcon({ avatar: stored, size = 30, label, mood = "idle", workingFaces = false, expressionLocked = false }: {
  avatar: BotAvatar; size?: number; label?: string; mood?: BotAvatarMood;
  /** The sidebar's working bot cycles through faces. */
  workingFaces?: boolean;
  /** Controlled editor/picker previews keep their deliberately selected expression on hover. */
  expressionLocked?: boolean;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const host = useRef<HTMLSpanElement>(null);
  const update = useRef<((pose: Pose) => void) | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const focused = useWindowFocused();
  const ambient = useDocumentVisible() && focused;
  const [onScreen, setOnScreen] = useState(true);
  const [interacting, setInteracting] = useState(false);
  // The last hover face stays, so the next hover picks a different one.
  const [hoverFace, setHoverFace] = useState<Face | null>(null);
  const [workingFace, setWorkingFace] = useState(() => pickRandom(AVATAR_EXPRESSION_IDS) ?? "attentif");
  const [failed, setFailed] = useState(false);
  const avatar = normalizeAvatar(stored);
  const resting = useRef(avatar.expression);
  const busy = mood === "working";
  const face: Face = busy && workingFaces ? { state: "idle", expression: reducedMotion ? "attentif" : workingFace } : MOODS[mood];
  const hover = interacting && mood === "idle" && !reducedMotion && !expressionLocked && avatar.motion !== "still" ? hoverFace : null;
  const playful = avatar.motion === "playful";
  const state = hover?.state ?? face.state;
  const pose: Pose = {
    shape: avatar.shape, color: avatar.color, state,
    expression: face.expression ?? hover?.expression ?? avatar.expression,
    paused: avatar.motion === "still" || reducedMotion || !((busy && ambient) || (playful && focused) || interacting),
    fps: interacting || playful ? 80 : 30,
    // Reduced motion never shows a hover face, so the frozen pose is always the resting one.
    frozenAt: reducedMotion ? POSES.idle : undefined,
  };
  const breathing = busy && ambient;
  const named = Boolean(label);

  useEffect(() => { resting.current = avatar.expression; }, [avatar.expression]);
  useEffect(() => {
    if (!root.current || typeof IntersectionObserver === "undefined") return;
    return observeOnScreen(root.current, setOnScreen);
  }, []);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const group = element.closest<HTMLElement>(`${HOVER_GROUP}, [tabindex]`);
    const target = group?.matches(HOVER_GROUP) === true ? group : element;
    let inside = false;
    const start = () => {
      if (!inside) setHoverFace((previous) => pickRandom(HOVER_FACES.filter((choice) => choice !== previous && choice.expression !== resting.current)) ?? HOVER_WINK);
      inside = true;
      setInteracting(true);
    };
    const stop = () => { inside = false; setInteracting(false); };
    const focusIn = (event: FocusEvent) => { if (event.target instanceof Element && event.target.matches(":focus-visible")) start(); };
    const focusOut = (event: FocusEvent) => { if (!(event.relatedTarget instanceof Node) || !target.contains(event.relatedTarget)) stop(); };
    target.addEventListener("pointerenter", start);
    target.addEventListener("pointerleave", stop);
    target.addEventListener("focusin", focusIn);
    target.addEventListener("focusout", focusOut);
    return () => {
      target.removeEventListener("pointerenter", start);
      target.removeEventListener("pointerleave", stop);
      target.removeEventListener("focusin", focusIn);
      target.removeEventListener("focusout", focusOut);
    };
  }, []);

  useEffect(() => {
    if (!busy || !workingFaces || reducedMotion || !ambient || !onScreen) return;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => {
        setWorkingFace((current) => pickRandom(AVATAR_EXPRESSION_IDS.filter((choice) => choice !== current)) ?? "attentif");
        schedule();
      }, 700 + Math.random() * 2500);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [busy, workingFaces, reducedMotion, ambient, onScreen]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let dispose: (() => void) | undefined;
    setFailed(false);
    try {
      ensureSolidDomCompat();
      element.replaceChildren();
      const [shape, setShape] = createSignal(pose.shape);
      const [color, setColor] = createSignal(pose.color);
      const [expression, setExpression] = createSignal(pose.expression);
      const [plushState, setPlushState] = createSignal(pose.state);
      const [paused, setPaused] = createSignal(pose.paused);
      const [fps, setFps] = createSignal(pose.fps);
      const [frozenAt, setFrozenAt] = createSignal(pose.frozenAt);
      dispose = render(() => createComponent(PlushBot, {
        size: 100, autoPause: true, initialPhase: hashPhase(`${pose.shape}:${pose.color}:${avatar.expression}:0`), ariaLabel: "", class: "bloub-avatar-svg",
        assetBase: PLUSH_ASSET_BASE, eyeScale: 1.08, style: { transform: "scale(1.15)" }, transition: "pop", follow: false,
        get shape() { return shape(); }, get color() { return color(); }, get expression() { return expression(); }, get state() { return plushState(); },
        get paused() { return paused(); }, get fps() { return fps(); }, get frozenAt() { return frozenAt(); },
      }), element);
      update.current = (next) => {
        setShape(next.shape); setColor(next.color); setExpression(next.expression); setPlushState(next.state);
        setPaused(next.paused); setFps(next.fps); setFrozenAt(() => next.frozenAt);
      };
    } catch {
      setFailed(true);
    }
    return () => {
      update.current = null;
      dispose?.();
      element.replaceChildren();
    };
  }, []);

  useEffect(() => { update.current?.(pose); }, [pose.shape, pose.color, pose.expression, pose.state, pose.paused, pose.fps, pose.frozenAt]);

  const style: CSSProperties & Record<`--${string}`, string | undefined> = { width: size, height: size, "--bot-avatar-color": avatar.color, "--bot-avatar-size": `${size}px`, "--agent-avatar-breathe": breathing ? "0.03" : undefined };
  return <span ref={root} className={`bot-avatar bot-avatar-openbot bot-motion-${avatar.motion} ${busy ? "bot-state-working" : "bot-state-idle bot-idle-0"}`} style={style}
    role={named ? "img" : undefined} aria-label={label} aria-hidden={named ? undefined : true}
    data-color={avatar.color} data-shape={avatar.shape} data-expression={avatar.expression} data-motion={avatar.motion}
    data-state={busy ? "working" : mood === "asleep" ? "asleep" : "idle"} data-mood={mood} data-breathe={breathing ? "" : undefined}>
    <span ref={host} className="bot-avatar-solid" aria-hidden="true" />
    {failed ? <span className="bot-avatar-fallback" style={{ background: avatar.color }} aria-hidden="true" /> : null}
  </span>;
}
