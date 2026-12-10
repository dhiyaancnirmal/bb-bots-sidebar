// The bot editor's Approvals tab: what the bot stops and asks Dhiyaan about, and what it does on its own
// (lib/approvals.ts). Changes save at once through bot_approvals_set; they are not part of the editor's Save.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, rpcContract } from "../contract";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { APPROVAL_ITEM_MAX_CHARS, APPROVALS_MAX_PER_LIST, type ApprovalChange, type ApprovalLists, type ApprovalsView } from "../lib/approvals";

/** Who the history names for an edit made here: the editor is Dhiyaan's own UI. */
export const UI_EDITOR = "Dhiyaan (Bots UI)";
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const clock = (at: number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);

export function changeSummary(change: ApprovalChange): string {
  const parts: string[] = [];
  for (const item of change.addedAsk) parts.push(change.removedAlone.includes(item) ? `asks first again: ${item}` : `added check: ${item}`);
  for (const item of change.addedAlone) parts.push(change.removedAsk.includes(item) ? `now alone: ${item}` : `added alone: ${item}`);
  for (const item of change.removedAsk) if (!change.addedAlone.includes(item)) parts.push(`dropped check: ${item}`);
  for (const item of change.removedAlone) if (!change.addedAsk.includes(item)) parts.push(`removed alone: ${item}`);
  return parts.join(" · ");
}

export function ApprovalsPanel({ bot }: { bot: BotMetadata }) {
  const rpc = useRpc<typeof rpcContract>();
  const [view, setView] = useState<ApprovalsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<{ ask: string; alone: string }>({ ask: "", alone: "" });
  const ids = { ask: useId(), alone: useId() };
  const fetchSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++fetchSeq.current;
    return rpc.call("bot_approvals_get", { botId: bot.id }).then((result) => { if (seq === fetchSeq.current) setView(result); }, (cause) => { if (seq === fetchSeq.current) setError(errorText(cause)); });
  }, [rpc, bot.id]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime("project-bots-changed", refresh);

  async function save(next: ApprovalLists, reason: string | null) {
    if (!view || busy) return false;
    setBusy(true); setError(null);
    try {
      setView(await rpc.call("bot_approvals_set", { botId: bot.id, ...next, expectedRevision: view.revision, by: UI_EDITOR, reason }));
      return true;
    } catch (cause) { setError(errorText(cause)); await refresh(); return false; } finally { setBusy(false); }
  }
  const without = (items: string[], item: string) => items.filter((entry) => entry !== item);
  async function add(kind: "ask" | "alone") {
    if (!view) return;
    const text = drafts[kind].trim();
    if (!text) return;
    const next = { ask: view.ask, alone: view.alone, [kind]: [...view[kind], text] };
    if (await save(next, kind === "alone" ? "Dhiyaan added it in the Bots UI" : null)) setDrafts((current) => ({ ...current, [kind]: "" }));
  }

  if (!view) return <div className="obf-approvals"><p className="obf-hint">{error ?? "Loading approvals…"}</p></div>;
  const section = (kind: "ask" | "alone") => {
    const items = view[kind];
    const full = items.length >= APPROVALS_MAX_PER_LIST;
    const title = kind === "ask" ? "Asks you first" : "Does on its own";
    return <section className="obf-approvals-list" aria-labelledby={`${ids[kind]}-title`}>
      <p id={`${ids[kind]}-title`} className="obf-label">{title} <span className="obf-count">{items.length}/{APPROVALS_MAX_PER_LIST}</span></p>
      {items.length ? <ul aria-label={`${bot.name}: ${title.toLowerCase()}`}>
        {items.map((item) => <li key={item} className="obf-approval">
          <span className="obf-approval-text">{item}</span>
          <span className="obf-approval-actions" role="group" aria-label={`${item} actions`}>
            {kind === "ask"
              ? <Button type="button" size="sm" variant="ghost" disabled={busy || view.alone.length >= APPROVALS_MAX_PER_LIST} onClick={() => void save({ ask: without(view.ask, item), alone: [...view.alone, item] }, "Dhiyaan moved it to alone in the Bots UI")}>Let it decide</Button>
              : <Button type="button" size="sm" variant="ghost" disabled={busy || view.ask.length >= APPROVALS_MAX_PER_LIST} onClick={() => void save({ ask: [...view.ask, item], alone: without(view.alone, item) }, null)}>Ask first</Button>}
            <Button type="button" size="sm" variant="ghost" className="obf-danger-text" disabled={busy} aria-label={`Remove ${item}`} onClick={() => { if (kind === "alone" || window.confirm(`Drop the check “${item}”? ${bot.name} stops asking about it.`)) void save({ ask: kind === "ask" ? without(view.ask, item) : view.ask, alone: kind === "alone" ? without(view.alone, item) : view.alone }, kind === "ask" ? "Dhiyaan dropped it in the Bots UI" : null); }}>Remove</Button>
          </span>
        </li>)}
      </ul> : <p className="obf-hint">{kind === "ask" ? "No checks: it asks you about nothing." : "Nothing listed yet."}</p>}
      <div className="obf-inline-row">
        <Input id={ids[kind]} aria-label={kind === "ask" ? "New check" : "New thing it does alone"} value={drafts[kind]} maxLength={APPROVAL_ITEM_MAX_CHARS} disabled={busy || full}
          placeholder={full ? "List is full" : kind === "ask" ? "Add a check, e.g. Emails a customer" : "Add, e.g. Merges docs PRs after checks pass"}
          onChange={(event) => setDrafts((current) => ({ ...current, [kind]: event.target.value }))}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void add(kind); } }} />
        <Button type="button" size="sm" variant="outline" disabled={busy || full || !drafts[kind].trim()} onClick={() => void add(kind)}>Add</Button>
      </div>
    </section>;
  };

  return <div className="obf-approvals">
    <div className="obf-routines-intro">
      <p className="obf-routines-title">Approvals</p>
      <p className="obf-hint">What {bot.name} stops and asks you about, and what it handles alone. It reads this list at the start of every session. Checks come off when you say so. Saved as you change them.</p>
    </div>
    {error ? <p role="alert" className="obf-error">{error}</p> : null}
    {section("ask")}
    {section("alone")}
    {view.history.length ? <details className="obf-approvals-history">
      <summary className="obf-label">History · {view.history.length}</summary>
      <ol>{view.history.map((change) => <li key={`${change.at}-${change.by}`}>
        <span className="obf-approval-when">{clock(change.at)}</span> {changeSummary(change)}
        <span className="obf-hint"> — {change.by}{change.reason ? `: ${change.reason}` : ""}</span>
      </li>)}</ol>
    </details> : null}
  </div>;
}
