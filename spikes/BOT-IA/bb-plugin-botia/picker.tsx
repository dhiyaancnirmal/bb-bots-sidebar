import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePortalScopeProps } from "../../../lib/portal-scope";

/** The prototype picker, per the prototype skill's PICKER.md: harness chrome, not part of any design. */
export function Picker({ names, value, onChange }: { names: readonly string[]; value: number; onChange: (index: number) => void }) {
  const scope = usePortalScopeProps();
  const nav = useRef<HTMLElement | null>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const highlight = useRef<HTMLSpanElement | null>(null);
  const [ready, setReady] = useState(false);

  const move = () => {
    const el = items.current[value];
    if (!el || !highlight.current) return;
    highlight.current.style.width = `${el.offsetWidth}px`;
    highlight.current.style.transform = `translateX(${el.offsetLeft}px)`;
  };
  useLayoutEffect(move, [value]);
  useEffect(() => { window.addEventListener("resize", move); return () => window.removeEventListener("resize", move); });
  useEffect(() => { const id = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true))); return () => cancelAnimationFrame(id); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const n = parseInt(e.key, 10);
      if (n >= 1 && n <= names.length) onChange(n - 1);
      else if (e.key === "ArrowRight" && !t?.closest?.("[data-botia-keys]")) onChange((value + 1) % names.length);
      else if (e.key === "ArrowLeft" && !t?.closest?.("[data-botia-keys]")) onChange((value - 1 + names.length) % names.length);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [names.length, value, onChange]);

  return createPortal(
    <nav {...scope} ref={nav} className="proto-picker" aria-label="Prototype variants" data-ready={ready ? "" : undefined}>
      <span ref={highlight} className="proto-picker-highlight" aria-hidden="true" />
      {names.map((name, i) => <button key={name} ref={(el) => { items.current[i] = el; }} type="button" className="proto-picker-item"
        data-active={i === value ? "" : undefined} aria-current={i === value ? "true" : undefined} onClick={() => onChange(i)}>{name}</button>)}
    </nav>, document.body);
}
