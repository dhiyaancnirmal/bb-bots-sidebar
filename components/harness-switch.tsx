import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../contract";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

type HarnessContext = NonNullable<z.infer<typeof rpcContract.harness_context.output>>;

function SwitchDialog({ threadId, context, onClose, onSwitch }: {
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
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Switch harness</DialogTitle>
        <DialogDescription>Choose another harness for this bot. BB sends recent messages and work steps to a new thread in the same workspace.</DialogDescription>
      </DialogHeader>
      <ProviderModelPicker value={execution} onChange={setExecution} disabled={pending}
        routing={context.environmentId ? { kind: "environment", environmentId: context.environmentId } : undefined} />
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {!context.canSwitch ? <p role="status" className="text-sm text-muted-foreground">The conversation needs an idle workspace before you can switch.</p> : null}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
        <Button type="button" disabled={pending || !context.canSwitch || !execution.model || execution.providerId === context.execution.providerId} onClick={() => void submit()}>
          {pending ? "Switching…" : "Continue in new harness"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function HarnessSwitch({ threadId, compact }: { threadId: string; compact: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [context, setContext] = useState<HarnessContext | null>(null);
  const [open, setOpen] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const request = ++sequence.current;
    void rpc.call("harness_context", { threadId }).then((value) => {
      if (request === sequence.current) setContext(value);
    }).catch(() => {});
  }, [rpc, threadId]);
  useEffect(() => { refresh(); return () => { sequence.current++; }; }, [refresh]);
  useRealtime("project-bots-changed", refresh);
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
      <Button type="button" size="sm" variant="ghost" aria-label="Switch harness" onClick={() => { refresh(); setOpen(true); }}>
        {compact ? "⇄" : "Switch harness"}
      </Button>}
    {open ? <SwitchDialog threadId={threadId} context={context} onClose={() => setOpen(false)}
      onSwitch={(nextThreadId) => { setOpen(false); refresh(); navigate.toThread(nextThreadId); }} /> : null}
  </div>;
}
