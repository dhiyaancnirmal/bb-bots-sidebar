import { useSyncExternalStore } from "react";

function subscribe(notify: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("focus", notify);
  window.addEventListener("blur", notify);
  return () => {
    window.removeEventListener("focus", notify);
    window.removeEventListener("blur", notify);
  };
}

const snapshot = () => typeof document !== "undefined" && document.hasFocus();

/** Whether this BB window is focused, updating on focus and blur. */
export function useWindowFocused() {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
