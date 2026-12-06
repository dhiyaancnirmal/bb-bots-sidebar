import { useId, useState } from "react";
import type { BotMetadata } from "../contract";
import { useAction } from "../hooks/use-action";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

export function AssignConversationDialog({ bots, title, onAssign, onClose }: {
  bots: BotMetadata[]; title: string; onAssign: (botId: string) => Promise<void>; onClose: () => void;
}) {
  // A lone bot is preselected; a choice whose bot left the list falls back the same way.
  const only = bots.length === 1 ? bots[0]?.id ?? "" : "";
  const [picked, setPicked] = useState(only);
  const botId = bots.some((bot) => bot.id === picked) ? picked : only;
  const assign = useAction();
  const selectId = useId();
  const close = () => { if (!assign.running.current) onClose(); };
  const chosen = bots.some((bot) => bot.id === botId);
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}><DialogContent className="sm:max-w-md">
    <DialogHeader><DialogTitle>Assign conversation to bot</DialogTitle><DialogDescription>Associate “{title}” with a bot. Its unassigned descendants will follow it; its project and history stay unchanged. The bot joins its work project as a member if needed.</DialogDescription></DialogHeader>
    {bots.length > 0 ? <div className="obf-field"><label htmlFor={selectId} className="obf-label">Bot</label><Select value={botId} onValueChange={setPicked} disabled={assign.pending}><SelectTrigger id={selectId} className="obf-select-trigger"><SelectValue placeholder="Choose a bot" /></SelectTrigger><SelectContent>{bots.map((bot) => <SelectItem key={bot.id} value={bot.id}>{bot.name}</SelectItem>)}</SelectContent></Select></div> : <p className="text-sm text-muted-foreground">No bots yet. Create a bot first.</p>}
    {assign.error !== null ? <p role="alert" className="obf-error">{assign.error}</p> : null}
    <DialogFooter><Button type="button" variant="ghost" disabled={assign.pending} onClick={close}>Cancel</Button><Button type="button" disabled={assign.pending || !chosen} onClick={() => {
      if (chosen) void assign.run(async () => { await onAssign(botId); onClose(); });
    }}>{assign.pending ? "Assigning…" : "Assign"}</Button></DialogFooter>
  </DialogContent></Dialog>;
}
