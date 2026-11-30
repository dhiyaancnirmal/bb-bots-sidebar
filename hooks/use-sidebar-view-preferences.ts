import { useCallback, useState } from "react";
import {
  readSidebarViewPreferences,
  writeSidebarViewPreferences,
  type SidebarViewPreferences,
} from "../lib/sidebar-view";

function storage(): Storage | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

/** Client-local Yoji sidebar view controls, backed by the W2A preference schema. */
export function useSidebarViewPreferences() {
  const [preferences, setPreferences] = useState<SidebarViewPreferences>(() => readSidebarViewPreferences(storage()));
  const update = useCallback((patch: Partial<SidebarViewPreferences>) => {
    setPreferences(writeSidebarViewPreferences(storage(), patch));
  }, []);
  return { preferences, update };
}
