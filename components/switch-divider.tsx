// OpenBot's inline switch divider, above the user message whose turn changed harness on a
// bots-switchable thread: "Switched to Codex · GPT-6.2 Sol · 9:41 PM", centred and muted.
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useConversationOutline,
  experimental_useProviders,
  experimental_useThreadExtensionState,
  type ExperimentalMessageMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { HARNESS_SPECS } from "../lib/switchable/harnesses";
import { SWITCHES_KIND, switchesStateSchema } from "../lib/switchable/records";
import { dividerHarness, dividerTime, switchFor } from "../lib/switchable/divider";
import "../provider-rail.css";

export function SwitchDivider({ message }: ExperimentalMessageMetadataProps) {
  const raw = experimental_useThreadExtensionState(message.threadId, SWITCHES_KIND);
  const outline = experimental_useConversationOutline(message.threadId, "user");
  const { providers } = experimental_useProviders();
  if (message.role !== "user" || raw === undefined || raw === null) return null;
  const parsed = switchesStateSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.switches.length) return null;
  const preview = outline.items.find((item) => item.id === message.id)?.preview ?? null;
  const record = switchFor(parsed.data.switches, message.createdAt, preview);
  if (!record) return null;
  const harness = dividerHarness(record);
  const providerId = harness ? HARNESS_SPECS[harness].nativeProviderId : null;
  const provider = providerId ? providers.find((entry) => entry.id === providerId) ?? { id: providerId } : null;
  const time = dividerTime(record.at);
  return <div className="bpr-divider" role="note" aria-label={`${record.text}, ${time}`} data-harness={record.toHarness}>
    <span className="bpr-divider-rule" aria-hidden />
    <span className="bpr-divider-text">
      {provider ? <span className="bpr-divider-glyph" aria-hidden><ProviderIcon providerKind="agent" provider={provider} className="bpr-glyph" /></span> : null}
      <span className="bpr-divider-label">{record.text}</span>
      <span aria-hidden>·</span>
      <time className="bpr-divider-time" dateTime={new Date(record.at).toISOString()}>{time}</time>
    </span>
    <span className="bpr-divider-rule" aria-hidden />
  </div>;
}
