import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useHarnessContext } from "./harness-switch";
import { useConversationSegments } from "./earlier-segments";
import "../openbot.css";

/**
 * Only an older segment shows a header row: "Continued →" to the live thread, so an
 * old link still leads to it. The live segment shows nothing about the handoff and
 * offers no way back (Dhiyaan, 2026-12-02).
 */
export function HarnessSwitchMarker({ threadId }: ExperimentalThreadHeaderRowProps) {
  const navigate = useBbNavigate();
  const { context } = useHarnessContext(threadId);
  const segments = useConversationSegments(threadId);
  const newestId = segments?.newestThreadId ?? null;
  const newest = newestId !== null && newestId !== "" && newestId !== threadId ? newestId : null;
  const continued = newest ?? context?.next?.threadId ?? null;
  if (continued === null || continued === "") return null;
  return <div className="ob-switch-marker-row">
    <div className="ob-switch-marker" data-reason="manual">
      <span className="ob-switch-marker-side" />
      <span className="ob-switch-marker-center"><span className="ob-switch-marker-label">An earlier part of this conversation</span></span>
      <span className="ob-switch-marker-side ob-switch-marker-side-end">
        <button type="button" className="ob-switch-marker-jump ob-switch-marker-continued" title="Open the latest part of this conversation"
          aria-label="This conversation continued in a newer thread. Open it" onClick={() => navigate.toThread(continued)}>Continued →</button>
      </span>
    </div>
  </div>;
}
