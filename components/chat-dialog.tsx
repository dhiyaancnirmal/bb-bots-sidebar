import { useEffect, useRef, useState } from "react";
import { experimental_NewThreadComposer as NewThreadComposer } from "@get-bb/plugin-sdk/app";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

export type ChatTarget = {
  /** Shown in the dialog's description, e.g. a project or machine name. */
  where: string;
  projectId?: string;
  environment?: NewThreadRequest["environment"];
};

function seededHostId(environment: ChatTarget["environment"]) {
  if (!environment) return null;
  if (environment.type === "host") return environment.hostId ?? null;
  if (environment.type === "provider" && environment.machine?.type === "existing") return environment.machine.hostId;
  return null;
}

function machineEnvironment(hostId: string, projectless: boolean): NonNullable<ChatTarget["environment"]> {
  return projectless
    ? { type: "host", hostId, workspace: { type: "personal" } }
    : { type: "provider", environmentProviderId: "project-checkout", inputs: {}, machine: { type: "existing", hostId } };
}

/** A new chat that belongs to no bot, in BB's own composer. Used by the Chats header and the group headers. */
export function ChatDialog({ target, onClose, onCreate }: { target: ChatTarget; onClose: () => void; onCreate: (request: NewThreadRequest) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [projectless, setProjectless] = useState<boolean | null>(null);
  const composerRoot = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const hostId = seededHostId(target.environment);
  useEffect(() => {
    if (!hostId) return;
    const readProject = () => {
      const label = document.querySelector<HTMLElement>('[role="dialog"] [aria-label^="Project:"]')?.getAttribute("aria-label");
      if (!label) return;
      const nextProjectless = label === "Project: No project";
      setProjectless((current) => current === nextProjectless ? current : nextProjectless);
    };
    readProject();
    const observer = new MutationObserver(readProject);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-label"] });
    const interval = window.setInterval(readProject, 150);
    return () => { observer.disconnect(); window.clearInterval(interval); };
  }, [hostId]);
  const environment = hostId && projectless !== null ? machineEnvironment(hostId, projectless) : target.environment;
  return <Dialog open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" onOpenAutoFocus={(event) => event.preventDefault()}>
      <DialogHeader><DialogTitle>New chat</DialogTitle><DialogDescription>{target.where ? `Start a chat in ${target.where}.` : "Start a chat."} Choose the project, machine, and harness before sending.</DialogDescription></DialogHeader>
      <div ref={composerRoot}>
        <NewThreadComposer defaultProjectId={target.projectId} defaultEnvironment={environment} layout="document" focusRequest={1} draftKey={`bots:new-chat:${target.projectId ?? "any"}:${target.environment && "hostId" in target.environment ? target.environment.hostId : "any"}`}
          onSubmit={async (request) => {
            if (submitting.current) throw new Error("A chat is already being created.");
            submitting.current = true; setError(null);
            try { await onCreate(request); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); throw cause; }
            finally { submitting.current = false; }
          }} />
      </div>
      {error ? <p role="alert" className="obf-error">{error}</p> : null}
    </DialogContent>
  </Dialog>;
}
