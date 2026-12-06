import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, HTMLAttributes, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cn } from "../../lib/utils";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { COMPACT_QUERY, useMediaQuery, usePrefersReducedMotion } from "../../hooks/use-media-query";
import "../../openbot-forms.css";

type DialogContextValue = { compact: boolean; onOpenChange: (open: boolean) => void; titleId: string; descriptionId: string };
const DialogContext = createContext<DialogContextValue>({ compact: false, onOpenChange: () => undefined, titleId: "", descriptionId: "" });

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

/** The focused element when it takes typing, so a phone keyboard can be dropped before a sheet closes. */
function typingTarget(element: Element | null): HTMLElement | null {
  if (element instanceof HTMLTextAreaElement) return element;
  if (element instanceof HTMLInputElement) return !element.disabled && !element.readOnly && !NON_TEXT_INPUTS.has(element.type) ? element : null;
  return element instanceof HTMLElement && (element.isContentEditable || element.closest("[contenteditable='true']") !== null) ? element : null;
}

/** Every dialog mounts open and unmounts to close. Phone widths get a bottom sheet instead of a centered dialog. */
export function Dialog({ onOpenChange, children }: { open: true; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const compact = useMediaQuery(COMPACT_QUERY);
  const titleId = useId();
  const descriptionId = useId();
  const change = (open: boolean) => {
    if (!open && compact) typingTarget(document.activeElement)?.blur();
    onOpenChange(open);
  };
  return <DialogContext.Provider value={{ compact, onOpenChange: change, titleId, descriptionId }}>
    {compact ? children : <DialogPrimitive.Root open onOpenChange={change}>{children}</DialogPrimitive.Root>}
  </DialogContext.Provider>;
}

const DIALOG_MOTION = "duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0";
const PLACEMENT = {
  end: `obf-dialog fixed z-50 grid w-full max-w-lg grid-cols-[minmax(0,1fr)] gap-4 border bg-background p-6 shadow-sm ${DIALOG_MOTION}`,
  center: `obf-dialog fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg grid-cols-[minmax(0,1fr)] translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-6 shadow-sm ${DIALOG_MOTION} data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 sm:rounded-lg`,
};

export function DialogContent({ className, placement = "center", children, ...props }: ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { placement?: keyof typeof PLACEMENT }) {
  const { compact } = useContext(DialogContext);
  const scope = usePortalScopeProps();
  if (compact) {
    return <Drawer>
      <div className={cn("obf-dialog obf-dialog-mobile grid grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]", className, "max-w-none")}>{children}</div>
    </Drawer>;
  }
  return <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay {...scope} className="obf-overlay fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
    <DialogPrimitive.Content {...scope} className={cn(PLACEMENT[placement], className)} {...props}>
      {children}
      <DialogPrimitive.Close type="button" className="obf-close absolute right-4 top-4 cursor-pointer rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-state-active data-[state=open]:text-foreground">
        <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" /></svg>
        <span className="sr-only">Close</span>
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
/** Open sheets, newest last: Escape and Tab go to the top one. */
const openSheets: { panel: HTMLElement; close: () => void }[] = [];

function trapTab(event: KeyboardEvent, panel: HTMLElement) {
  const active = document.activeElement;
  const inside = panel.contains(active);
  // Focus in another overlay (a menu opened from the sheet) keeps its own Tab order.
  if (!inside && active?.closest("[data-bb-portaled-overlay]")) return;
  const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => element.closest('[aria-hidden="true"], [inert]') === null);
  event.preventDefault();
  const first = focusable.at(0);
  const last = focusable.at(-1);
  if (!first || !last) { panel.focus({ preventScroll: true }); return; }
  const index = active instanceof HTMLElement ? focusable.indexOf(active) : -1;
  const wrap = !inside || active === panel || active === (event.shiftKey ? first : last);
  const next = wrap ? (event.shiftKey ? last : first) : focusable.at(event.shiftKey ? Math.max(0, index - 1) : Math.min(focusable.length - 1, index + 1));
  next?.focus({ preventScroll: true });
}

function onSheetKey(event: KeyboardEvent) {
  const top = openSheets.at(-1);
  if (event.defaultPrevented || !top) return;
  if (event.key === "Escape") { event.preventDefault(); top.close(); }
  else if (event.key === "Tab") trapTab(event, top.panel);
}

type Drag = { pointerId: number; startY: number; lastY: number; lastTimeMs: number; velocityY: number; height: number };

/** The phone bottom sheet: drag the handle down (a quarter of its height, or a flick) or tap the backdrop to close. */
function Drawer({ children }: { children: ReactNode }) {
  const { onOpenChange, titleId, descriptionId } = useContext(DialogContext);
  const scope = usePortalScopeProps();
  const duration = usePrefersReducedMotion() ? 0 : 220;
  const transition = `transform ${duration}ms ${EASING}`;
  const backdropTransition = `opacity ${duration}ms ${EASING}`;
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const changeRef = useRef(onOpenChange);
  useLayoutEffect(() => { changeRef.current = onOpenChange; });
  const close = () => { changeRef.current(false); };
  // The content mounts two frames after the sheet, so the slide starts without waiting for it.
  const [realized, setRealized] = useState(false);
  useEffect(() => {
    let frame = window.requestAnimationFrame(() => { frame = window.requestAnimationFrame(() => setRealized(true)); });
    const fallback = window.setTimeout(() => setRealized(true), 120);
    return () => { window.cancelAnimationFrame(frame); window.clearTimeout(fallback); };
  }, []);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const entry = { panel, close: () => changeRef.current(false) };
    if (openSheets.length === 0) document.addEventListener("keydown", onSheetKey);
    openSheets.push(entry);
    panel.focus({ preventScroll: true });
    return () => {
      openSheets.splice(openSheets.indexOf(entry), 1);
      if (openSheets.length === 0) document.removeEventListener("keydown", onSheetKey);
    };
  }, []);
  const place = (offsetY: number, height: number, animate: boolean) => {
    const panel = panelRef.current;
    const backdrop = backdropRef.current;
    if (!panel || !backdrop) return;
    panel.style.transition = animate ? transition : "none";
    panel.style.transform = `translate3d(0, ${offsetY}px, 0)`;
    backdrop.style.transition = animate ? backdropTransition : "none";
    backdrop.style.opacity = String(Math.max(0, Math.min(1, 1 - offsetY / height)));
  };
  const finishDrag = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const offsetY = Math.max(0, event.clientY - drag.startY);
    if (!cancelled && (offsetY >= drag.height * 0.25 || drag.velocityY >= 450)) {
      place(drag.height, drag.height, true);
      close();
    } else place(0, drag.height, true);
    event.preventDefault();
  };
  return createPortal(<>
    <div ref={backdropRef} {...scope} aria-hidden="true" data-persistent-drawer-backdrop="" data-state="open" className="fixed inset-0 z-50 bg-black/40"
      style={{ opacity: 1, pointerEvents: "auto", transition: backdropTransition }} onClick={close} onTouchMove={(event) => event.preventDefault()} />
    <div ref={panelRef} {...scope} aria-hidden={false} aria-labelledby={titleId} aria-describedby={descriptionId} aria-modal data-persistent-drawer-content="" data-state="open" role="dialog" tabIndex={-1}
      className="fixed inset-x-0 bottom-0 z-50 mt-24 flex max-h-[92dvh] flex-col rounded-t-xl border bg-background outline-none obf-drawer-panel"
      style={{ transform: "translate3d(0, 0, 0)", transition, willChange: "transform" }}>
      <div data-persistent-drawer-handle="" className="mx-auto flex h-8 w-16 shrink-0 touch-none cursor-grab items-center justify-center active:cursor-grabbing"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const height = Math.max(panelRef.current?.clientHeight ?? 0, 1);
          dragRef.current = { pointerId: event.pointerId, startY: event.clientY, lastY: event.clientY, lastTimeMs: Date.now(), velocityY: 0, height };
          place(0, height, false);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (drag?.pointerId !== event.pointerId) return;
          const now = Date.now();
          if (now > drag.lastTimeMs) {
            drag.velocityY = ((event.clientY - drag.lastY) / (now - drag.lastTimeMs)) * 1000;
            drag.lastY = event.clientY;
            drag.lastTimeMs = now;
          }
          place(Math.max(0, event.clientY - drag.startY), drag.height, false);
          event.preventDefault();
        }}
        onPointerUp={(event) => finishDrag(event, false)} onPointerCancel={(event) => finishDrag(event, true)}>
        <div className="h-1 w-10 rounded-full bg-muted-foreground/20" />
      </div>
      {realized ? children : <div aria-hidden="true" className="min-h-32" data-responsive-drawer-placeholder="" />}
    </div>
  </>, document.body);
}

export const DialogHeader = ({ className, ...props }: HTMLAttributes<HTMLDivElement>) =>
  <div className={cn("obf-header flex flex-col space-y-1.5 text-left", className)} {...props} />;

export const DialogFooter = ({ className, ...props }: HTMLAttributes<HTMLDivElement>) =>
  <div className={cn("obf-footer flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", className)} {...props} />;

export function DialogTitle({ className, children }: { className?: string; children: ReactNode }) {
  const { compact, titleId } = useContext(DialogContext);
  const classes = cn("obf-title text-base font-semibold leading-none tracking-tight", className);
  return compact ? <h2 id={titleId} className={classes}>{children}</h2> : <DialogPrimitive.Title className={classes}>{children}</DialogPrimitive.Title>;
}

export function DialogDescription({ className, children }: { className?: string; children: ReactNode }) {
  const { compact, descriptionId } = useContext(DialogContext);
  const classes = cn("obf-description text-sm text-muted-foreground", className);
  return compact ? <p id={descriptionId} className={classes}>{children}</p> : <DialogPrimitive.Description className={classes}>{children}</DialogPrimitive.Description>;
}
