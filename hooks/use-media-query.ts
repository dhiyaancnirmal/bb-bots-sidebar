import { useSyncExternalStore } from "react";

/** Phone widths: dialogs become bottom sheets and sidebar rows take phone metrics. */
export const COMPACT_QUERY = "(max-width: 767px)";

const query = (media: string) => typeof window.matchMedia === "function" ? window.matchMedia(media) : null;

export function useMediaQuery(media: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = query(media);
      list?.addEventListener("change", notify);
      return () => list?.removeEventListener("change", notify);
    },
    () => query(media)?.matches ?? false,
    () => false,
  );
}

export const usePrefersReducedMotion = () => useMediaQuery("(prefers-reduced-motion: reduce)");
