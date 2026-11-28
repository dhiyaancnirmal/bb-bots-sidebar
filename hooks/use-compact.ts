import { useEffect, useState } from "react";

/** Phone widths, for surfaces that BB does not tell (the panel sidebar and page). */
export function useCompactViewport(query = "(max-width: 767px)"): boolean {
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.matchMedia?.(query).matches === true);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return compact;
}
