import { useEffect, useRef, useState } from "react";
import { BloubBot, POSES } from "@norbert_bodziony/bloub";
import { PlushBot } from "@norbert_bodziony/bloub/plush";
import { render } from "@solidjs/web";
import { createComponent } from "solid-js";
import type { BotAvatar as StoredBotAvatar } from "../lib/appearance";
import { normalizeAvatar } from "../lib/appearance";
import { usePrefersReducedMotion } from "./ui/hooks/use-media-query";
import "./bot-icon.css";

export const PLUSH_ASSET_BASE = "/api/v1/plugins/bots-sidebar/http/plush/";

type BotAvatarProps = {
  avatar: StoredBotAvatar;
  size?: number;
  label?: string;
  working?: boolean;
  idleVariant?: number;
  selected?: boolean;
  /** Plush is OpenBot's default; flat is kept as an explicit fallback/test rendering. */
  variant?: "plush" | "flat";
};

type SolidDispose = () => void;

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

function hashPhase(text: string) {
  let hash = 0;
  for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return (hash % 997) / 31;
}

/** OpenBot's Bloub avatar, mounted through its Solid component inside a React-owned host. */
export function BotAvatar({
  avatar: storedAvatar,
  size = 30,
  label,
  working = false,
  idleVariant = 0,
  selected = false,
  variant = "plush",
}: BotAvatarProps) {
  const host = useRef<HTMLSpanElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [failed, setFailed] = useState(false);
  const avatar = normalizeAvatar(storedAvatar);
  const paused = reducedMotion || avatar.motion === "still";
  const asleep = !working && avatar.expression === "somnolent";
  const phase = hashPhase(`${avatar.shape}:${avatar.color}:${avatar.expression}:${idleVariant}`);

  useEffect(() => {
    if (!host.current) return;
    let dispose: SolidDispose | undefined;
    let cancelled = false;
    setFailed(false);
    try {
      ensureSolidDomCompat();
      host.current.replaceChildren();
      const state = working ? "thinking" : asleep ? "asleep" : "idle";
      const expression = working ? "attentif" : avatar.expression;
      const common = {
        size: 100,
        shape: avatar.shape,
        color: avatar.color,
        expression,
        follow: false,
        autoPause: true,
        initialPhase: phase,
        ariaLabel: "",
        class: "bloub-avatar-svg",
        ...(reducedMotion ? { frozenAt: POSES[state === "thinking" || state === "asleep" ? "idle" : state] ?? 0 } : { paused }),
        fps: avatar.motion === "playful" ? 80 : 30,
      };
      dispose = render(() => variant === "flat"
        ? createComponent(BloubBot, { ...common, state: working ? "idle" : asleep ? "idle" : "idle" } as never)
        : createComponent(PlushBot, {
            ...common,
            state,
            assetBase: PLUSH_ASSET_BASE,
            eyeScale: 1.08,
            style: { transform: "scale(1.15)" },
          } as never), host.current);
    } catch {
      if (!cancelled) setFailed(true);
    }
    return () => {
      cancelled = true;
      dispose?.();
      host.current?.replaceChildren();
    };
  }, [avatar.shape, avatar.color, avatar.expression, avatar.motion, working, asleep, paused, phase, variant, reducedMotion]);

  return (
    <span
      className={`bot-avatar bot-avatar-openbot bot-motion-${avatar.motion} ${working ? "bot-state-working" : `bot-state-idle bot-idle-${idleVariant % 3}`}`}
      style={{ width: size, height: size, "--bot-avatar-color": avatar.color, "--agent-avatar-breathe": working ? "0.03" : undefined } as React.CSSProperties}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-color={avatar.color}
      data-shape={avatar.shape}
      data-expression={avatar.expression}
      data-motion={avatar.motion}
      data-state={working ? "working" : asleep ? "asleep" : "idle"}
      data-selected={selected || undefined}
      data-breathe={working && !reducedMotion ? "" : undefined}
    >
      <span ref={host} className="bot-avatar-solid" aria-hidden="true" />
      {failed ? <span className="bot-avatar-fallback" style={{ background: avatar.color }} aria-hidden="true" /> : null}
    </span>
  );
}

/** Compatibility name used by the existing sidebar, picker, editor, and bot page. */
export const BotIcon = BotAvatar;
