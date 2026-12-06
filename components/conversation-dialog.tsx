import { experimental_NewThreadComposer as NewThreadComposer } from "@get-bb/plugin-sdk/app";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import type { BotMetadata } from "../contract";
import { conversationDraftKey } from "../lib/worktree-launch";
import { launchComposerSeeds } from "../lib/launch-preset";
import { useAction } from "../hooks/use-action";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

/** Where a bot's new conversation starts: Personal, an owned project's checkout, or a fresh worktree in it. */
export type ConversationTarget = { bot: BotMetadata; kind: "bot" | "project" | "worktree"; projectId: string; environment: NewThreadRequest["environment"] };

const COPY = {
  bot: (name: string) => ["New conversation", `Start a conversation with ${name}. Choose the project, machine, and harness before sending.`],
  project: () => ["New conversation in project", "Start in a project checkout. Choose the project, machine, and harness before sending."],
  worktree: () => ["New conversation in worktree", "Start in a fresh worktree. Choose the project, branch, machine, and harness before sending."],
} as const;

/** A bot's new conversation in BB's own composer. The target is captured on open; the host's pickers own any change after. */
export function ConversationDialog({ target, onClose, onCreate }: { target: ConversationTarget; onClose: () => void; onCreate: (request: NewThreadRequest) => Promise<void> }) {
  const create = useAction();
  const [title, description] = COPY[target.kind](target.bot.name);
  return <Dialog open onOpenChange={(open) => { if (!open && !create.running.current) onClose(); }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" onOpenAutoFocus={(event) => event.preventDefault()}>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <NewThreadComposer {...launchComposerSeeds(target.bot.launchPreset, target.bot.preferSwitchableProvider === true)} defaultProjectId={target.projectId} defaultEnvironment={target.environment} layout="document" focusRequest={1}
        draftKey={conversationDraftKey({ botId: target.bot.id, kind: target.kind, makeMain: false, projectId: target.projectId, environment: target.environment })}
        onSubmit={async (request) => {
          if (create.running.current) throw new Error("A conversation is already being created.");
          await create.run(() => onCreate(request), true);
        }} />
      {create.error !== null ? <p role="alert" className="obf-error">{create.error}</p> : null}
      {create.pending ? <p role="status" className="obf-hint">Creating conversation…</p> : null}
    </DialogContent>
  </Dialog>;
}
