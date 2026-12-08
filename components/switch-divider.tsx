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
import { dividerHarness, dividerTime, previewDigest, switchFor } from "../lib/switchable/divider";
import { useEffect, useState } from "react";
import "../provider-rail.css";

function usePreviewDigest(preview: string | null): string | null {
  const [digest, setDigest] = useState<{ preview: string; value: string } | null>(null);
  useEffect(() => {
    if (preview === null) return;
    let live = true;
    void previewDigest(preview).then((value) => { if (live) setDigest({ preview, value }); }, () => {});
    return () => { live = false; };
  }, [preview]);
  return digest && digest.preview === preview ? digest.value : null;
}

export function SwitchDivider({ message }: ExperimentalMessageMetadataProps) {
  const raw = experimental_useThreadExtensionState(message.threadId, SWITCHES_KIND);
  const outline = experimental_useConversationOutline(message.threadId, "user");
  const { providers } = experimental_useProviders();
  const preview = outline.items.find((item) => item.id === message.id)?.preview ?? null;
  const key = usePreviewDigest(preview);
  if (message.role !== "user" || raw === undefined || raw === null) return null;
  const parsed = switchesStateSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.switches.length) return null;
  const record = switchFor(parsed.data.switches, message.createdAt, key);
  if (!record) return null;
  const harness = dividerHarness(record);
  const providerId = harness ? HARNESS_SPECS[harness].nativeProviderId : null;
  const provider = providerId ? providers.find((entry) => entry.id === providerId) ?? { id: providerId } : null;
  const time = dividerTime(record.at);
  return <div className="bpr-divider" role="note" aria-label={`${record.text}, ${time}`} data-harness={record.toHarness}>
    <span className="bpr-divider-rule" aria-hidden />
    <span className="bpr-divider-text">
      {provider ? <span className="bpr-divider-glyph" aria-hidden><ProviderIcon providerKind="agent" provider={provider} className="bpr-glyph" /></span> : null}
      <span className="bpr-divider-label" title={record.text}>{record.text}</span>
      <span aria-hidden>·</span>
      <time className="bpr-divider-time" dateTime={new Date(record.at).toISOString()}>{time}</time>
    </span>
    <span className="bpr-divider-rule" aria-hidden />
  </div>;
}
