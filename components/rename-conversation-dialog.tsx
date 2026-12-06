import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAction } from "../hooks/use-action";

export function RenameConversationDialog({ title, onSave, onClose }: { title: string; onSave: (title: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(title);
  const save = useAction();
  return <Dialog open onOpenChange={(open) => { if (!open && !save.running.current) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Rename conversation</DialogTitle>
        <DialogDescription>Choose the name shown in the sidebar.</DialogDescription>
      </DialogHeader>
      <label className="obf-field">
        <span className="obf-label">Name</span>
        <Input autoFocus value={name} disabled={save.pending} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); } }} />
      </label>
      {save.error !== null ? <p role="alert" className="obf-error">{save.error}</p> : null}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={save.pending} onClick={onClose}>Cancel</Button>
        <Button type="button" disabled={save.pending || name.trim() === ""} onClick={() => {
          if (name.trim() !== "") void save.run(async () => { await onSave(name.trim()); onClose(); });
        }}>{save.pending ? "Saving…" : "Save"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
