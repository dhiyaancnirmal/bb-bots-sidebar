import { useRef, useState } from "react";
import { experimental_NewThreadComposer as NewThreadComposer } from "@get-bb/plugin-sdk/app";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

export type ChatTarget = {
  /** Shown in the dialog's description, e.g. a project or machine name. */
  where: string;
  projectId?: string;
  environment?: NewThreadRequest["environment"];
};

/** A new chat that belongs to no bot, in BB's own composer. Used by the Chats header and the group headers. */
export function ChatDialog({ target, onClose, onCreate }: { target: ChatTarget; onClose: () => void; onCreate: (request: NewThreadRequest) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  return <Dialog open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" onOpenAutoFocus={(event) => event.preventDefault()}>
      <DialogHeader><DialogTitle>New chat</DialogTitle><DialogDescription>{target.where ? `Start a chat in ${target.where}.` : "Start a chat."} Choose the project, machine, and harness before sending.</DialogDescription></DialogHeader>
      <NewThreadComposer defaultProjectId={target.projectId} defaultEnvironment={target.environment} layout="document" focusRequest={1} draftKey={`bots:new-chat:${target.projectId ?? "any"}:${target.environment && "hostId" in target.environment ? target.environment.hostId : "any"}`}
        onSubmit={async (request) => {
          if (submitting.current) throw new Error("A chat is already being created.");
          submitting.current = true; setError(null);
          try { await onCreate(request); }
          catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); throw cause; }
          finally { submitting.current = false; }
        }} />
      {error ? <p role="alert" className="obf-error">{error}</p> : null}
    </DialogContent>
  </Dialog>;
}
