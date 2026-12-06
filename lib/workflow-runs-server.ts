import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { allThreads } from "./completion-server";
import { errorText } from "./kernel";
import { groupWorkflowRuns, WORKFLOW_RUNS_CHANGED, WORKFLOWS_PLUGIN_ID, workflowOwner, type WorkflowAgentThread } from "./workflow-runs";

const EVENTS = ["thread.created", "thread.active", "thread.idle", "thread.failed", "thread.archived", "thread.unarchived", "thread.deleted"] as const;

/**
 * Live BB workflow runs, read from the workflows plugin's hidden agent threads.
 * Owners receive `onOwnerActivity` when a run starts or progresses so completed
 * conversations reopen while their workflows are working.
 */
export function createWorkflowRuns(bb: BbPluginApi, onOwnerActivity: (ownerThreadId: string) => void) {
  const list = async () => groupWorkflowRuns(await allThreads(bb, { archived: false, includeHidden: true, originPluginId: WORKFLOWS_PLUGIN_ID }));

  let timer: ReturnType<typeof setTimeout> | null = null;
  for (const event of EVENTS) {
    bb.events.on(event, ({ thread }: { thread: WorkflowAgentThread }) => {
      const owner = workflowOwner(thread);
      if (owner === null) return;
      if (event === "thread.created" || event === "thread.active") onOwnerActivity(owner);
      timer ??= setTimeout(() => { timer = null; bb.realtime.publish(WORKFLOW_RUNS_CHANGED, { updatedAt: Date.now() }); }, 250);
    });
  }

  return {
    list,
    /** Conversations with a live run: completion treats them as busy. */
    busyOwners: async (): Promise<Set<string>> => {
      try {
        return new Set((await list()).filter((run) => run.status !== "idle").map((run) => run.ownerThreadId));
      } catch (error) {
        bb.log.warn(`Could not read workflow runs: ${errorText(error)}`);
        return new Set();
      }
    },
  };
}
