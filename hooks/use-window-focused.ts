import { useSyncExternalStore } from "react";

function subscribeFocus(notify: () => void) {
  window.addEventListener("focus", notify);
  window.addEventListener("blur", notify);
  return () => {
    window.removeEventListener("focus", notify);
    window.removeEventListener("blur", notify);
  };
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

/** Whether this BB window is focused, updating on focus and blur. */
export const useWindowFocused = () => useSyncExternalStore(subscribeFocus, () => document.hasFocus(), () => false);

/** Whether the page is visible (not in a background tab or a minimized window). */
export const useDocumentVisible = () => useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
