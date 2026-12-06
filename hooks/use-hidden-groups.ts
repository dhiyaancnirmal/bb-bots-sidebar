import { useCallback, useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { z } from "zod";

/**
 * BB's "Hide from list" choice (`sidebar.hiddenGroups`: `project:<id>`, `machine:<id>`).
 * Read when the list mounts, when the window regains focus, and on demand (the View menu opening).
 * A host that cannot answer leaves every group visible.
 */
/** Only the string entries of BB's stored list count; anything else reads as no hidden groups. */
const hiddenSchema = z.object({
  preferences: z.object({ "sidebar.hiddenGroups": z.object({ value: z.array(z.unknown()) }) }),
}).transform(({ preferences }) => preferences["sidebar.hiddenGroups"].value.flatMap((entry) => typeof entry === "string" ? [entry] : []));

export function useHiddenGroups(): { hiddenGroups: readonly string[]; refresh: () => void } {
  const sdk = useSdk();
  const [hiddenGroups, setHidden] = useState<readonly string[]>([]);
  const refresh = useCallback(() => {
    let read: Promise<unknown>;
    // A host without the call throws here and the list stays as it is: every group visible.
    try { read = Promise.resolve(sdk.system.uiPreferences.list()); } catch { return; }
    void read.then((result) => {
      const parsed = hiddenSchema.safeParse(result);
      const next = parsed.success ? parsed.data : [];
      setHidden((current) => current.length === next.length && current.every((entry, index) => entry === next[index]) ? current : next);
    }, () => undefined);
  }, [sdk]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  return { hiddenGroups, refresh };
}
