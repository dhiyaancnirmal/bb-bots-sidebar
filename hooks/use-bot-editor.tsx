import { useState } from "react";
import type { ReactNode } from "react";
import type { BotMetadata } from "../contract";
import { BotEditor, type EditorTab, type EditorTarget } from "../components/bot-editor";
import type { ProjectCreationActions } from "../components/project-create-form";
import type { useBotData } from "./use-bot-data";

type BotData = ReturnType<typeof useBotData>;

/** The create and edit dialog for bots, shared by both sidebars and the bot page. */
export function useBotEditor(data: BotData, options: { onCreated?: (bot: BotMetadata) => void; onError: (cause: unknown) => void }) {
  const { rpc, refresh, hosts, sections, projects, bots, projectOwners, pause } = data;
  const [target, setTarget] = useState<EditorTarget | null>(null);
  const actions: ProjectCreationActions = {
    onCreateProject: async (input) => { const project = await rpc.call("project_create", input); void refresh(); return project; },
    onBrowseProjects: (input) => rpc.call("project_browse", input),
  };

  const create = () => setTarget({ kind: "create" });
  async function edit(bot: BotMetadata, tab: EditorTab = "setup") {
    try {
      // Read fresh private state, hashes and roles before mounting the draft.
      const prepared = await rpc.call("bot_prepare", { botId: bot.id });
      if (!prepared.stateReady) throw new Error("Prepare the bot’s private state before editing.");
      const snapshot = await refresh();
      if (!snapshot) throw new Error("Could not read current project roles. Try again.");
      const current = snapshot.bots.find((entry) => entry.id === bot.id);
      if (!current) throw new Error("Bot no longer exists.");
      setTarget({ kind: "edit", metadata: current.updatedAt >= prepared.updatedAt ? current : prepared, projectOwners: snapshot.projectOwners ?? [], tab });
    } catch (cause) { options.onError(cause); }
  }

  const element: ReactNode = target ? <BotEditor
    {...actions}
    key={target.kind === "edit" ? target.metadata.id : "create"}
    target={target}
    hosts={hosts}
    sections={sections}
    projects={projects}
    bots={bots}
    projectOwners={projectOwners}
    pause={pause}
    onPause={async (action) => { await rpc.call("pause_set", { scope: action.scope, targetId: action.targetId, paused: action.paused }); await refresh(); }}
    onCreateSection={async (name) => { const section = await rpc.call("section_create", { name }); void refresh(); return section; }}
    onClose={() => setTarget(null)}
    onCreate={async (value) => {
      const created = await rpc.call("bot_create", value);
      void refresh();
      setTarget(null);
      options.onCreated?.(created);
    }}
    onUpdate={async (value) => {
      if (target.kind !== "edit") return;
      await rpc.call("bot_update", { ...value, botId: target.metadata.id, expectedUpdatedAt: target.metadata.updatedAt, expectedStateHashes: target.metadata.stateHashes });
      void refresh();
    }}
  /> : null;
  return { create, edit, element };
}
