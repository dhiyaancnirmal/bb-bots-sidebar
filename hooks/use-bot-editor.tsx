import { useState } from "react";
import type { ReactNode } from "react";
import type { BotMetadata } from "../contract";
import { BotEditor, type EditorTab, type EditorTarget } from "../components/bot-editor";
import type { ProjectCreationActions } from "../components/project-create-form";
import { freshBot, type BotData } from "./use-bot-data";

/** Project creation from a dialog: create, refresh the list in the background, and hand the project back. */
export const projectActions = ({ rpc, refresh }: Pick<BotData, "rpc" | "refresh">): ProjectCreationActions => ({
  onCreateProject: async (input) => { const project = await rpc.call("project_create", input); void refresh(); return project; },
  onBrowseProjects: (input) => rpc.call("project_browse", input),
});

/** The bot create and edit dialog. */
export function useBotEditor(data: BotData, options: { onCreated: (bot: BotMetadata) => void; onError: (cause: unknown) => void }) {
  const { rpc, refresh } = data;
  const [target, setTarget] = useState<EditorTarget | null>(null);

  async function edit(bot: BotMetadata, tab: EditorTab = "setup") {
    try {
      // Read fresh private state, hashes and roles before mounting the draft.
      const { bot: metadata, snapshot } = await freshBot(data, bot.id, (prepared) => {
        if (!prepared.stateReady) throw new Error("Prepare the bot’s private state before editing.");
      });
      setTarget({ kind: "edit", metadata, projectOwners: snapshot.projectOwners ?? [], tab });
    } catch (cause) { options.onError(cause); }
  }

  const element: ReactNode = target ? <BotEditor
    {...projectActions(data)}
    key={target.kind === "edit" ? target.metadata.id : "create"}
    target={target}
    hosts={data.hosts}
    sections={data.sections}
    projects={data.projects}
    bots={data.bots}
    projectOwners={data.projectOwners}
    pause={data.pause}
    onPause={async (action) => { await rpc.call("pause_set", { scope: action.scope, targetId: action.targetId, paused: action.paused }); await refresh(); }}
    onCreateSection={async (name) => { const section = await rpc.call("section_create", { name }); void refresh(); return section; }}
    onClose={() => setTarget(null)}
    onSave={async (value) => {
      if (target.kind === "edit") {
        await rpc.call("bot_update", { ...value, botId: target.metadata.id, expectedUpdatedAt: target.metadata.updatedAt, expectedStateHashes: target.metadata.stateHashes });
        void refresh();
        return;
      }
      const created = await rpc.call("bot_create", value);
      void refresh();
      setTarget(null);
      options.onCreated(created);
    }}
  /> : null;
  return { create: () => setTarget({ kind: "create" }), edit, element };
}
