import type { BotMetadata } from "../contract";
import { useAction } from "../hooks/use-action";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/** Says exactly what deleting a bot removes, and what it leaves alone. */
export function DeleteBotDialog({ bot, onDelete, onClose }: { bot: BotMetadata; onDelete: () => Promise<void>; onClose: () => void }) {
  const remove = useAction();
  const close = () => { if (!remove.running.current) onClose(); };
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}><DialogContent className="sm:max-w-md">
    <DialogHeader>
      <DialogTitle>Delete {bot.name}?</DialogTitle>
      <DialogDescription>Its conversations stay and become unassigned chats. Its projects and every conversation history are untouched. The bot stops owning and belonging to its projects, and its identity, memory and settings are removed for good.</DialogDescription>
    </DialogHeader>
    {remove.error !== null ? <p role="alert" className="obf-error">{remove.error}</p> : null}
    <DialogFooter>
      <Button type="button" variant="ghost" disabled={remove.pending} onClick={close}>Cancel</Button>
      <Button type="button" variant="destructive" disabled={remove.pending} onClick={() => void remove.run(async () => { await onDelete(); onClose(); })}>{remove.pending ? "Deleting…" : "Delete bot"}</Button>
    </DialogFooter>
  </DialogContent></Dialog>;
}
