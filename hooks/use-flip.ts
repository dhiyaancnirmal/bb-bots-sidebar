import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import { flipDeltas } from "../lib/bot-view";

// BB's standard curve for movement already on screen; short, because a list reorders often.
const FLIP_MS = 220;
const FLIP_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";

function top(element: HTMLElement, root: HTMLElement) {
  return element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
}

/**
 * Slides rows to their new place when the order changes (First, Last, Invert,
 * Play). Rows carry `data-flip-key`; only leaf rows and group headers are tagged,
 * never wrappers, so nested transforms cannot add up. `signature` changes only
 * when an order does, so folding a list never animates the rows below it.
 */
export function useFlip(root: RefObject<HTMLElement | null>, signature: string) {
  const previous = useRef<{ tops: Map<string, number>; signature: string }>({ tops: new Map(), signature });
  useLayoutEffect(() => {
    const container = root.current;
    if (!container) return;
    const elements = new Map<string, HTMLElement>();
    for (const element of Array.from(container.querySelectorAll<HTMLElement>("[data-flip-key]"))) {
      const key = element.dataset.flipKey;
      if (key !== undefined) elements.set(key, element);
    }
    const tops = new Map([...elements].map(([key, element]) => [key, top(element, container)]));
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (signature !== previous.current.signature && !reduced) {
      for (const [key, delta] of flipDeltas(previous.current.tops, tops)) {
        const element = elements.get(key);
        // jsdom and older engines have no Web Animations: the row simply lands in place.
        if (element !== undefined && typeof element.animate === "function") element.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], { duration: FLIP_MS, easing: FLIP_EASING });
      }
    }
    previous.current = { tops, signature };
  });
}
