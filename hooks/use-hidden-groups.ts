import { useCallback, useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { isRecord } from "../lib/boundary";

/**
 * BB's "Hide from list" choice (`sidebar.hiddenGroups`: `project:<id>`, `machine:<id>`).
 * Read when the list mounts, when the window regains focus, and on demand (the View menu opening).
 * A host that cannot answer leaves every group visible.
 */
export function useHiddenGroups(): { hiddenGroups: readonly string[]; refresh: () => void } {
  const sdk = useSdk();
  const [hiddenGroups, setHidden] = useState<readonly string[]>([]);
  const refresh = useCallback(() => {
    let read: Promise<Awaited<ReturnType<typeof sdk.system.uiPreferences.list>> | undefined>;
    try { read = Promise.resolve(sdk.system?.uiPreferences?.list?.()); } catch { return; }
    void read.then((result) => {
      const prefs = isRecord(result?.preferences) ? result.preferences : undefined;
      const entry = prefs && isRecord(prefs["sidebar.hiddenGroups"]) ? prefs["sidebar.hiddenGroups"] : undefined;
      const value = entry?.value;
      const next = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
      setHidden((current) => current.length === next.length && current.every((entry, index) => entry === next[index]) ? current : next);
    }, () => {});
  }, [sdk]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  return { hiddenGroups, refresh };
}
