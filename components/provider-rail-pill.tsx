// The thread header's harness pill for bot conversations: what the conversation runs on now, and
// the way into the Provider Rail (also ⌘⇧H). When the last turn failed, a quiet recovery line
// offers a switch, opening the rail on the bot's fallback harness (OpenMausBot FailedTurnFix).
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  experimental_useThread,
  experimental_useThreadExtensionState,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import type { rpcContract } from "../contract";
import { HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, harnessName, harnessOf, harnessModelLabel, splitModel, type Harness } from "../lib/switchable/harnesses";
import { SWITCHES_KIND, switchesStateSchema } from "../lib/switchable/records";
import { useHarnessContext } from "./harness-switch";
import { effortLabel, requestProviderRail } from "./provider-rail";
import "../provider-rail.css";

const platform: unknown = typeof navigator === "undefined" ? null : Reflect.get(navigator, "platform");
const SHORTCUT = typeof platform === "string" && /Mac|iPhone|iPad/.test(platform) ? "⌘⇧H" : "Ctrl+Shift+H";

/** "Codex · GPT-6.2 Sol" for the current execution: the bridge's own label, else the catalog's name, else the id. */
export function currentLabel(execution: { providerId: string; model: string }, lastSwitchLabel: string | null, catalogName: string | null = null): string {
  if (execution.providerId === SWITCHABLE_PROVIDER_ID) {
    if (lastSwitchLabel !== null && lastSwitchLabel !== "") return lastSwitchLabel;
    // The switchable catalog already names models "Devin · SWE-2.1".
    if (catalogName !== null && catalogName !== "") return catalogName;
    const split = splitModel(execution.model);
    return split ? harnessModelLabel(split.harness, split.native) : "Switchable";
  }
  if (execution.model === "") return harnessName(execution.providerId);
  return `${harnessName(execution.providerId)} · ${catalogName ?? execution.model}`;
}

/** The catalog's display name for the model, from BB's cached model list. */
function useCatalogName(providerId: string | null, model: string | null): string | null {
  const sdk = useSdk();
  const [name, setName] = useState<{ key: string; value: string | null } | null>(null);
  const key = `${providerId}|${model}`;
  useEffect(() => {
    if (providerId === null || providerId === "" || model === null || model === "") return;
    const controller = new AbortController();
    sdk.providers.models({ providerId, preferCached: true, signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return;
        const found = result.models.find((entry) => entry.id === model || entry.model === model);
        setName({ key, value: found === undefined || found.displayName === "" ? null : found.displayName });
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [sdk, providerId, model, key]);
  return name?.key === key ? name.value : null;
}

function useFallbackHarness(threadId: string, wanted: boolean): Harness | null {
  const rpc = useRpc<typeof rpcContract>();
  const [harness, setHarness] = useState<Harness | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    rpc.call("provider_rail_context", { threadId }).then((value) => { if (live) setHarness(value.fallbackHarness); }).catch(() => undefined);
    return () => { live = false; };
  }, [rpc, threadId, wanted]);
  return harness;
}

export function ProviderRailPill({ threadId }: ExperimentalThreadHeaderRowProps) {
  const { context } = useHarnessContext(threadId);
  const thread = experimental_useThread(threadId);
  const switches = switchesStateSchema.safeParse(experimental_useThreadExtensionState(threadId, SWITCHES_KIND));
  // ProviderIcon reads the record (id, logo, icon, tint); typed by the fields it is checked against.
  const providers: readonly { id: string; logoUrl?: string | null }[] = experimental_useProviders().providers;
  const failed = thread.status === "ready" && thread.thread.status === "error";
  const fallback = useFallbackHarness(threadId, failed);
  const catalogName = useCatalogName(context?.execution.providerId ?? null, context?.execution.model ?? null);
  // Older segments show "Continued →" instead; the pill belongs to the live conversation.
  if (!context || context.next) return null;
  const execution = context.execution;
  const last = switches.success ? switches.data.switches.at(-1) ?? null : null;
  const requestedLabel = currentLabel(execution, last?.toModel === execution.model ? last.toLabel : null, catalogName);
  // BB's thread holds the requested model; the bridge reports what actually runs. They differ
  // until the next turn switches, and stay different after a switch that failed and rolled back.
  const active = execution.providerId === SWITCHABLE_PROVIDER_ID && switches.success ? switches.data.active ?? null : null;
  const pendingSwitch = active !== null && active.model !== execution.model;
  const label = pendingSwitch ? active.label : requestedLabel;
  const harness = harnessOf(pendingSwitch ? { providerId: execution.providerId, model: active.model } : execution);
  const providerId = harness === null ? execution.providerId : HARNESS_SPECS[harness].nativeProviderId;
  const provider = providers.find((entry) => entry.id === providerId) ?? { id: providerId };
  const target = fallback !== null && fallback !== harness ? fallback : undefined;
  return <div className="bpr-pill-row">
    {failed ? <div className="bpr-failed" role="status">
      <span>The last turn failed.</span>
      <button type="button" className="bpr-link" onClick={() => requestProviderRail(threadId, target)}>
        {target === undefined ? "Switch harness…" : `Switch to ${HARNESS_SPECS[target].label}…`}
      </button>
    </div> : null}
    <button type="button" className="bpr-pill" onClick={() => requestProviderRail(threadId)}
      aria-label={`Running on ${label}, ${effortLabel(execution.reasoningLevel)} effort.${pendingSwitch ? ` The next message runs on ${requestedLabel}.` : ""} Switch harness or model (${SHORTCUT})`}
      title={`Switch harness or model (${SHORTCUT})`} aria-keyshortcuts="Meta+Shift+H Control+Shift+H">
      <ProviderIcon providerKind="agent" provider={provider} className="bpr-glyph" aria-hidden />
      <span className="bpr-pill-label">{label}</span>
      <span className="bpr-pill-effort">{effortLabel(execution.reasoningLevel)}</span>
      {pendingSwitch ? <span className="bpr-pill-next" aria-hidden>→ {requestedLabel}</span> : null}
      {execution.providerId === SWITCHABLE_PROVIDER_ID ? <span className="bpr-pill-badge" title="One thread across harnesses">Switchable</span> : null}
    </button>
  </div>;
}
