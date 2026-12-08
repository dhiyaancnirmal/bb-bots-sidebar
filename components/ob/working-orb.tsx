import { Orb, type OrbState } from "@yogesharc/thinking-orbs";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { usePrefersReducedMotion } from "../ui/hooks/use-media-query";

/** Maps a BB thread's runtime to the orb that says what it is doing. Anything unknown is plain "working". */
export function orbState(thread?: Pick<PluginSidebarThread, "indicator" | "runtimeStatus">): OrbState {
  const indicator: string | undefined = thread?.indicator;
  const runtime: string | undefined = thread?.runtimeStatus;
  if (indicator === "background-agent" || indicator === "background-command") return "background";
  if (runtime === "compacting" || indicator === "compacting") return "compacting";
  if (runtime === "retrying" || indicator === "retrying") return "retrying";
  return "working";
}

/** The sidebar's one working indicator. Draws in currentColor; the label stays on the wrapper, so the orb is aria-hidden. */
export function WorkingOrb({ state = "working", size = 16 }: { state?: OrbState; size?: number }) {
  const reducedMotion = usePrefersReducedMotion();
  return <Orb state={state} size={size} paused={reducedMotion} className="ob-working-orb" />;
}
