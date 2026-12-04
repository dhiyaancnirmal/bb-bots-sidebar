// BOT-37 spike: draw OpenBot's switch marker ("Switched to Codex · GPT-6.2 Sol"),
// a centred muted line, above the user message whose turn switched harness.
// The switch list comes from the bridge's `switches` extension state.
import {
  definePluginApp,
  experimental_useConversationOutline,
  experimental_useThreadExtensionState,
  type ExperimentalMessageMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { switchesStateSchema, type SwitchRecord } from "./contract.js";

/**
 * The bridge never sees BB's message ids, so a switch is matched to the message
 * whose outline preview equals the text the bridge received, created no more
 * than ten minutes before the bridge took the turn (queued messages wait).
 * Without a preview (older records) it falls back to the nearest time.
 */
function switchFor(switches: readonly SwitchRecord[], createdAt: number, preview: string | null): SwitchRecord | null {
  let best: SwitchRecord | null = null;
  for (const record of switches) {
    const lag = record.at - createdAt;
    if (record.userPreview !== undefined) {
      if (preview === null || record.userPreview !== preview || lag < -2_000 || lag > 600_000) continue;
    } else if (lag < -5_000 || lag > 15_000) continue;
    if (!best || Math.abs(lag) < Math.abs(best.at - createdAt)) best = record;
  }
  return best;
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function SwitchMarker({ message }: ExperimentalMessageMetadataProps) {
  const raw = experimental_useThreadExtensionState(message.threadId, "switches");
  const outline = experimental_useConversationOutline(message.threadId, "user");
  if (message.role !== "user") return null;
  const parsed = switchesStateSchema.safeParse(raw);
  if (!parsed.success) return null;
  const preview = outline.items.find((item) => item.id === message.id)?.preview ?? null;
  const record = switchFor(parsed.data.switches, message.createdAt, preview);
  if (!record) return null;
  return (
    <div
      role="note"
      aria-label={`${record.text}, ${time(record.at)}`}
      data-bot37-switch={record.toHarness}
      style={{
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        gap: 4,
        width: "100%",
        maxWidth: 680,
        minHeight: 24,
        margin: "4px auto 8px",
        fontSize: 13,
        lineHeight: "18px",
        color: "inherit",
        opacity: 0.55,
        userSelect: "none",
      }}
    >
      <span>{record.text}</span>
      <span aria-hidden>·</span>
      <span>{time(record.at)}</span>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_messageMetadata({ id: "bot37-switch-marker", placement: "above", component: SwitchMarker });
});
