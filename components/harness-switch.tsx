import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import { switchBlockCopy } from "../lib/harness-copy";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { ProviderRail } from "./provider-rail";

export type HarnessContext = NonNullable<z.infer<typeof rpcContract.harness_context.output>>;
export const BOTS_CHANGED = "project-bots-changed";
export const HARNESS_SWITCH_EVENT = "bots-sidebar:open-harness-switch";

export function requestHarnessSwitch(threadId: string) {
  window.dispatchEvent(new CustomEvent(HARNESS_SWITCH_EVENT, { detail: threadId }));
}

/** Live harness/switch state for one thread. */
export function useHarnessContext(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [context, setContext] = useState<HarnessContext | null>(null);
  const [loaded, setLoaded] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const request = ++sequence.current;
    return rpc.call("harness_context", { threadId }).then((value) => {
      if (request === sequence.current) { setContext(value); setLoaded(true); }
    }).catch(() => {
      if (request === sequence.current) setLoaded(true);
    });
  }, [rpc, threadId]);
  useEffect(() => {
    setContext(null); setLoaded(false);
    void refresh();
    return () => { sequence.current++; };
  }, [refresh]);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previousConnection.current !== "connected") void refresh();
    previousConnection.current = connection;
  }, [connection, refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  return { context, loaded, refresh };
}

export function SwitchDialog({ threadId, context, onClose, onSwitch }: {
  threadId: string;
  context: HarnessContext;
  onClose: () => void;
  onSwitch: (nextThreadId: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [execution, setExecution] = useState<ExperimentalProviderModelPickerValue>(context.execution);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const sameHarness = execution.providerId === context.execution.providerId;
  // In the same harness only the model and reasoning level change in place; BB's composer owns the service tier.
  const unchanged = sameHarness && execution.model === context.execution.model && execution.reasoningLevel === context.execution.reasoningLevel;
  const tierOnly = unchanged && (execution.serviceTier ?? null) !== (context.execution.serviceTier ?? null);

  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await rpc.call("harness_switch", { sourceThreadId: threadId, execution });
      onSwitch(result.threadId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Switch harness</DialogTitle>
        <DialogDescription>Same harness: the model or reasoning level changes on this thread. Another harness: BB hands recent messages and work steps to a new thread in the same workspace, and the conversation carries on there.</DialogDescription>
      </DialogHeader>
      <div className="obf-field">
        <span className="obf-label">Harness and model</span>
        <div className="obf-picker-field">
          <ProviderModelPicker value={execution} onChange={setExecution} disabled={pending}
            className="obf-picker-control max-w-full"
            routing={context.environmentId ? { kind: "environment", environmentId: context.environmentId } : undefined} />
        </div>
        <span className="obf-hint">{sameHarness ? "Nothing new is created; the next turn uses the new model." : "Earlier messages stay in view above the new thread, with a divider at the switch."}</span>
      </div>
      {unchanged ? <p role="status" className="obf-hint">{tierOnly ? "Change the service tier from the composer. Here, choose another model, reasoning level or harness." : "Choose another model, reasoning level or harness."}</p> : null}
      {error ? <p role="alert" className="obf-error">{error}</p> : null}
      {!context.canSwitch ? <p role="status" className="obf-hint">{switchBlockCopy(context.switchBlock)}</p> : null}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
        <Button type="button" disabled={pending || !context.canSwitch || !execution.model || unchanged} onClick={() => void submit()}>
          {pending ? "Switching…" : sameHarness ? "Change model" : "Continue in new harness"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function HarnessSwitchDialogLoader({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const navigate = useBbNavigate();
  const { context, loaded, refresh } = useHarnessContext(threadId);
  useEffect(() => { if (loaded && !context) onClose(); }, [context, loaded, onClose]);
  if (!context) return null;
  return <SwitchDialog threadId={threadId} context={context} onClose={onClose}
    onSwitch={(nextThreadId) => { onClose(); void refresh(); navigate.toThread(nextThreadId); }} />;
}

/** App-level recipient for the thread menu's Switch harness action. */
export function HarnessSwitchOverlay() {
  const [threadId, setThreadId] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const detail = event instanceof CustomEvent ? event.detail : null;
      if (typeof detail === "string" && detail) setThreadId(detail);
    };
    window.addEventListener(HARNESS_SWITCH_EVENT, open);
    return () => window.removeEventListener(HARNESS_SWITCH_EVENT, open);
  }, []);
  return threadId ? <HarnessSwitchDialogLoader threadId={threadId} onClose={() => setThreadId(null)} /> : null;
}

export type HarnessSwitchActionData = {
  entries: Readonly<Record<string, HarnessContext>>;
};

/** Batched harness state for the thread-menu action. */
export function useHarnessSwitchActionData(threadIds: readonly string[]): HarnessSwitchActionData {
  const rpc = useRpc<typeof rpcContract>();
  const [entries, setEntries] = useState<Readonly<Record<string, HarnessContext>>>({});
  const [refreshIndex, setRefreshIndex] = useState(0);
  const sequence = useRef(0);
  const idsKey = threadIds.join("\0");
  useEffect(() => {
    const request = ++sequence.current;
    const ids = idsKey ? idsKey.split("\0") : [];
    if (!ids.length) { setEntries({}); return; }
    void Promise.all(ids.map(async (threadId) => {
      try { return [threadId, await rpc.call("harness_context", { threadId })] as const; }
      catch { return [threadId, null] as const; }
    })).then((rows) => {
      if (request !== sequence.current) return;
      setEntries(() => Object.fromEntries(rows.filter((row): row is readonly [string, HarnessContext] => row[1] !== null)));
    });
  }, [rpc, idsKey, refreshIndex]);
  useEffect(() => () => { sequence.current++; }, []);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previousConnection.current !== "connected") setRefreshIndex((index) => index + 1);
    previousConnection.current = connection;
  }, [connection]);
  useRealtime(BOTS_CHANGED, () => setRefreshIndex((index) => index + 1));
  return { entries };
}

/** Compact harness control in the thread Info row. */
export function HarnessSwitch({ threadId, compact }: { threadId: string; compact: boolean }) {
  const navigate = useBbNavigate();
  const { context, refresh } = useHarnessContext(threadId);
  const [open, setOpen] = useState<"rail" | "dialog" | null>(null);
  if (!context) return null;

  const previous = context.previous;
  const next = context.next;
  const cause = previous?.reason === "usage-limit" ? "usage limit" : previous?.reason === "provider-error" ? "provider error" : previous?.reason === "model-removed" ? "model removed" : null;
  const switchLabel = previous ? `Switched from ${previous.fromProviderId} to ${previous.providerId}${cause ? ` after ${cause}` : ""}` : "";
  return <div className="flex items-center gap-1">
    {previous ? <Button type="button" size="sm" variant="ghost" aria-label={`${switchLabel}. Open previous thread`}
      onClick={() => navigate.toThread(previous.sourceThreadId)}>{compact ? "←" : cause ? "← Automatic switch" : "← Switched harness"}</Button> : null}
    {next ? <Button type="button" size="sm" variant="ghost" aria-label={`Continue in ${next.providerId}`}
      onClick={() => navigate.toThread(next.threadId)}>{compact ? "→" : "Continued →"}</Button> :
      <Button type="button" size="sm" variant="ghost" aria-label="Switch harness" onClick={() => { void refresh(); setOpen("rail"); }}>
        {compact ? "⇄" : "Switch harness"}
      </Button>}
    {open === "rail" ? <ProviderRail threadId={threadId} context={context} onClose={() => setOpen(null)} onMoreOptions={() => setOpen("dialog")}
      onSwitched={(result) => { setOpen(null); void refresh(); if (result.threadId !== threadId) navigate.toThread(result.threadId); }} /> : null}
    {open === "dialog" ? <SwitchDialog threadId={threadId} context={context} onClose={() => setOpen(null)}
      onSwitch={(nextThreadId) => { setOpen(null); void refresh(); navigate.toThread(nextThreadId); }} /> : null}
  </div>;
}
