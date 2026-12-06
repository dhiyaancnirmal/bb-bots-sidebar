// OpenBot's inline switch divider, above the user message whose turn changed harness on a
// bots-switchable thread: "Switched to Codex · GPT-6.2 Sol · 9:41 PM", centred and muted.
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useConversationOutline,
  experimental_useProviders,
  experimental_useThreadExtensionState,
  type ExperimentalMessageMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { HARNESS_SPECS, parseHarness } from "../lib/switchable/harnesses";
import { SWITCHES_KIND, previewDigest, switchFor, switchesStateSchema } from "../lib/switchable/records";
import { useEffect, useState } from "react";
import "../provider-rail.css";

function usePreviewDigest(preview: string | null): string | null {
  const [digest, setDigest] = useState<{ preview: string; value: string } | null>(null);
  useEffect(() => {
    if (preview === null) return;
    let live = true;
    void previewDigest(preview).then((value) => { if (live) setDigest({ preview, value }); }, () => undefined);
    return () => { live = false; };
  }, [preview]);
  return digest?.preview === preview ? digest.value : null;
}

export function SwitchDivider({ message }: ExperimentalMessageMetadataProps) {
  const raw = experimental_useThreadExtensionState(message.threadId, SWITCHES_KIND);
  const outline = experimental_useConversationOutline(message.threadId, "user");
  // ProviderIcon reads the record (id, logo, icon, tint); typed by the fields it is checked against.
  const providers: readonly { id: string; logoUrl?: string | null }[] = experimental_useProviders().providers;
  const preview = outline.items.find((item) => item.id === message.id)?.preview ?? null;
  const key = usePreviewDigest(preview);
  if (message.role !== "user") return null;
  const switches = switchesStateSchema.safeParse(raw).data?.switches ?? [];
  const record = switchFor(switches, message.createdAt, key);
  if (!record) return null;
  const harness = parseHarness(record.toHarness);
  const providerId = harness === null ? null : HARNESS_SPECS[harness].nativeProviderId;
  const provider = providerId === null ? null : providers.find((entry) => entry.id === providerId) ?? { id: providerId };
  const time = new Date(record.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return <div className="bpr-divider" role="note" aria-label={`${record.text}, ${time}`} data-harness={record.toHarness}>
    <span className="bpr-divider-rule" aria-hidden />
    <span className="bpr-divider-text">
      {provider === null ? null : <span className="bpr-divider-glyph" aria-hidden><ProviderIcon providerKind="agent" provider={provider} className="bpr-glyph" /></span>}
      <span className="bpr-divider-label">{record.text}</span>
      <span aria-hidden>·</span>
      <time className="bpr-divider-time" dateTime={new Date(record.at).toISOString()}>{time}</time>
    </span>
    <span className="bpr-divider-rule" aria-hidden />
  </div>;
}
