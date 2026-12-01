import { useRef, useState } from "react";
import type { BotMetadata } from "../contract";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/** Says exactly what deleting a bot removes, and what it leaves alone. */
export function DeleteBotDialog({ bot, onDelete, onClose }: {
  bot: BotMetadata; onDelete: (botId: string) => Promise<void>; onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  return <Dialog open onOpenChange={(open) => { if (!open && !saving.current) onClose(); }}><DialogContent className="sm:max-w-md">
    <DialogHeader>
      <DialogTitle>Delete {bot.name}?</DialogTitle>
      <DialogDescription>Its conversations stay and become unassigned chats. Its projects and every conversation history are untouched. The bot stops owning and belonging to its projects, and its identity, memory and settings are removed for good.</DialogDescription>
    </DialogHeader>
    {error ? <p role="alert" className="obf-error">{error}</p> : null}
    <DialogFooter>
      <Button type="button" variant="ghost" disabled={pending} onClick={() => { if (!saving.current) onClose(); }}>Cancel</Button>
      <Button type="button" variant="destructive" disabled={pending} onClick={async () => {
        if (saving.current) return;
        saving.current = true; setPending(true); setError(null);
        try { await onDelete(bot.id); onClose(); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { saving.current = false; setPending(false); }
      }}>{pending ? "Deleting…" : "Delete bot"}</Button>
    </DialogFooter>
  </DialogContent></Dialog>;
}
