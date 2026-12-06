import { useCallback, useState } from "react";
import { DEFAULT_VIEW_PREFS, parseViewPrefs, type ViewPrefs } from "../lib/bot-view";

// A client preference, like the chats height: stored on this device, never in the plugin database.
export const VIEW_PREFS_KEY = "bots:view-prefs";

function stored(): ViewPrefs {
  try {
    const raw = localStorage.getItem(VIEW_PREFS_KEY);
    return raw !== null && raw !== "" ? parseViewPrefs(JSON.parse(raw)) : DEFAULT_VIEW_PREFS;
  } catch { return DEFAULT_VIEW_PREFS; }
}

/** The sidebar's View choices, kept per client. */
export function useViewPrefs() {
  const [prefs, setPrefs] = useState<ViewPrefs>(stored);
  const update = useCallback((patch: Partial<ViewPrefs>) => setPrefs((current) => {
    const next = { ...current, ...patch };
    try { localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(next)); } catch { /* Optional client preference. */ }
    return next;
  }), []);
  return [prefs, update] as const;
}
