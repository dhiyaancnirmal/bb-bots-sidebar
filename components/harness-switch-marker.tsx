import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { HarnessLink } from "../contract";
import { harnessName } from "../lib/harness-copy";
import { sidebarTime } from "../lib/bot-view";
import { useHarnessContext } from "./harness-switch";
import { useConversationSegments } from "./earlier-segments";
import "../openbot.css";

export function harnessSwitchCopy(link: HarnessLink): string {
  const route = `${harnessName(link.fromProviderId)} to ${harnessName(link.providerId)}`;
  if (link.reason === "usage-limit") return `Usage limit reached. ${route}.`;
  if (link.reason === "model-removed") return `Model unavailable. ${route}.`;
  if (link.reason === "provider-error") return `Provider error. ${route}.`;
  return route;
}

/** The model stays out of the marker and shows on hover. */
export function harnessSwitchTitle(link: HarnessLink): string {
  const model = link.model || link.providerId;
  return `${harnessSwitchCopy(link).replace(/\.$/, "")}. Now using ${model}.`;
}

/** OpenBot's quiet timeline marker for a manual or automatic harness switch. */
export function HarnessSwitchMarker({ threadId }: ExperimentalThreadHeaderRowProps) {
  const navigate = useBbNavigate();
  const { context } = useHarnessContext(threadId);
  const segments = useConversationSegments(threadId);
  // An older segment without a harness link (a BB handoff, or a migrated conversation) still points at the live one.
  const newest = segments?.newestThreadId && segments.newestThreadId !== threadId ? segments.newestThreadId : null;
  if (newest && !context?.next) {
    return <div className="ob-switch-marker-row">
      <div className="ob-switch-marker" data-reason="manual">
        <span className="ob-switch-marker-side" />
        <span className="ob-switch-marker-center"><span className="ob-switch-marker-label">An earlier part of this conversation</span></span>
        <span className="ob-switch-marker-side ob-switch-marker-side-end">
          <button type="button" className="ob-switch-marker-jump ob-switch-marker-continued" title="Open the latest part of this conversation"
            aria-label="This conversation continued in a newer thread. Open it" onClick={() => navigate.toThread(newest)}>Continued →</button>
        </span>
      </div>
    </div>;
  }
  if (!context || (!context.previous && !context.next)) return null;
  const link = context.previous ?? context.next!;
  const timestamp = link.switchedAt ? sidebarTime(link.switchedAt) : "";
  return <div className="ob-switch-marker-row">
    <div className="ob-switch-marker" data-reason={link.reason ?? "manual"}>
      <span className="ob-switch-marker-side">
        {context.previous ? <button type="button" className="ob-switch-marker-jump" title="Open the previous harness thread"
          aria-label="Open the previous harness thread" onClick={() => navigate.toThread(context.previous!.sourceThreadId)}>← Previous</button> : null}
      </span>
      <span className="ob-switch-marker-center">
        <span className="ob-switch-marker-label" title={harnessSwitchTitle(link)}>{harnessSwitchCopy(link)}</span>
        {timestamp ? <time className="ob-switch-marker-time" dateTime={new Date(link.switchedAt).toISOString()}>{timestamp}</time> : null}
      </span>
      <span className="ob-switch-marker-side ob-switch-marker-side-end">
        {context.next ? <button type="button" className="ob-switch-marker-jump ob-switch-marker-continued"
          title="This conversation continued in a newer harness thread" aria-label="This conversation continued in a newer harness thread. Open it"
          onClick={() => navigate.toThread(context.next!.threadId)}>Continued →</button> : null}
      </span>
    </div>
  </div>;
}
