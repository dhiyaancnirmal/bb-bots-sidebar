import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import type { BrainState } from "../contract";
import { BRAIN_LANES, type BrainLane } from "../lib/brain";
import { usePortalScopeProps } from "../lib/portal-scope";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

export const BRAIN_DIALOG_EVENT = "bots-sidebar:open-brain";
export function requestBrainDialog() { window.dispatchEvent(new CustomEvent(BRAIN_DIALOG_EVENT)); }

const laneLabel: Record<BrainLane, string> = { global: "Global", product: "Product", eng: "Eng", design: "Design", growth: "Growth" };
const laneFilters = ["all", ...BRAIN_LANES] as const;
type LaneFilter = typeof laneFilters[number];

export function BrainDialog({ onClose }: { onClose: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const portalScope = usePortalScopeProps();
  const [state, setState] = useState<BrainState | null>(null);
  const [filter, setFilter] = useState<LaneFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const refresh = useCallback(() => rpc.call("brain_state", null).then((value) => { setState(value); setError(null); }, (cause) => setError(cause instanceof Error ? cause.message : String(cause))), [rpc]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime("project-bots-changed", () => { void refresh(); });

  const rules = (state?.rules ?? []).filter((rule) => filter === "all" || rule.lane === filter);
  const run = async (action: () => Promise<unknown>) => {
    setPending(true); setError(null);
    try { await action(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl" {...portalScope}>
      <DialogHeader>
        <DialogTitle>Shared Founder Brain</DialogTitle>
        <DialogDescription>Durable corrections and preferences distilled from Dhiyaan's turns. Rules inject into configured bots within their own 3,500-character budget.</DialogDescription>
      </DialogHeader>
      <div className="ob-brain-summary">
        <span>{state?.rules.length ?? 0} / {state?.maxRules ?? 80} rules</span>
        <span>{state?.usedChars ?? 0} / {state?.maxChars ?? 3500} chars</span>
        <span>Last distilled: {state?.status.lastRunAt ? new Date(state.status.lastRunAt).toLocaleString() : "never"}</span>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => rpc.call("brain_distill_now", { force: true }))}>{pending ? "Working…" : "Distill now"}</Button>
      </div>
      {state?.status.lastError ? <p role="alert" className="obf-error">{state.status.lastError}</p> : null}
      {error ? <p role="alert" className="obf-error">{error}</p> : null}
      <div className="ob-brain-filters" role="group" aria-label="Filter rules by lane">
        {laneFilters.map((lane) => <button key={lane} type="button" className="ob-small-button" aria-pressed={filter === lane} data-active={filter === lane ? "" : undefined} disabled={pending} onClick={() => setFilter(lane)}>{lane === "all" ? "All" : laneLabel[lane]}</button>)}
      </div>
      {!state ? <p className="ob-note">Loading…</p> : rules.length ? <ul className="ob-brain-list">
        {rules.map((rule) => <li key={rule.id} className="ob-brain-row">
          <span className="ob-brain-date">[{rule.date}]</span>
          <span className="ob-brain-lane">{laneLabel[rule.lane]}</span>
          <span className="ob-brain-text" dir="auto">{rule.rule}</span>
          <button type="button" className="ob-small-button ob-small-button-quiet" disabled={pending} onClick={() => void run(() => rpc.call("brain_delete_rule", { ruleId: rule.id }))}>Delete</button>
        </li>)}
      </ul> : <p className="ob-note">No Brain rules{filter === "all" ? " yet" : ` for ${laneLabel[filter as BrainLane]}`}.</p>}
    </DialogContent>
  </Dialog>;
}

/** App-level recipient for the sidebar's Brain button. */
export function BrainOverlay() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const listener = () => setOpen(true);
    window.addEventListener(BRAIN_DIALOG_EVENT, listener);
    return () => window.removeEventListener(BRAIN_DIALOG_EVENT, listener);
  }, []);
  return open ? <BrainDialog onClose={() => setOpen(false)} /> : null;
}
