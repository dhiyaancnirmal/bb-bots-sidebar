// BB workflow runs execute their agent calls as hidden threads spawned by the
// built-in "workflows" plugin. Each agent thread's lifecycle follows the
// conversation that started the run, and its fallback title names the run:
//   "[BB workflow <name> · run wfr_<uuid>..."
// The workflows plugin archives agent threads when they finish, so active
// hidden agent threads are exactly the live runs worth showing in the sidebar.
import type { WorkflowRun } from "../contract";

export const WORKFLOWS_PLUGIN_ID = "workflows";
export const WORKFLOW_RUNS_CHANGED = "bots-workflow-runs-changed";

type WorkflowAgentStatus = WorkflowRun["status"];

export type WorkflowAgentThread = {
  id: string;
  title: string | null;
  titleFallback: string | null;
  originPluginId: string | null;
  lifecycleOwnerThreadId: string | null;
  archivedAt: number | null;
  deletedAt?: number | null;
  createdAt: number;
  status: string;
  runtime?: { displayStatus?: string } | null;
  hasPendingInteraction?: boolean;
  queuedWork?: string;
};

const TITLE = /^\[BB workflow (.+?) · run (wfr_[0-9a-f-]+)/;
const IN_FLIGHT = new Set(["active", "pending", "provisioning", "starting", "stopping"]);
const RANK: Record<WorkflowAgentStatus, number> = { idle: 0, error: 1, working: 2, waiting: 3 };

export function parseWorkflowTitle(fallback: string | null): { name: string; runId: string } | null {
  const match = TITLE.exec(fallback ?? "");
  const name = match?.at(1);
  const runId = match?.at(2);
  return name !== undefined && runId !== undefined ? { name, runId } : null;
}

/** The conversation whose workflow run this thread is an agent of, or null for any other thread. */
export function workflowOwner(thread: Pick<WorkflowAgentThread, "originPluginId" | "lifecycleOwnerThreadId">): string | null {
  const owner = thread.lifecycleOwnerThreadId;
  return thread.originPluginId === WORKFLOWS_PLUGIN_ID && owner !== null && owner !== "" ? owner : null;
}

function workflowAgentStatus(thread: WorkflowAgentThread): WorkflowAgentStatus {
  const runtime = thread.runtime?.displayStatus ?? thread.status;
  if (thread.hasPendingInteraction === true || runtime === "waiting-for-host") return "waiting";
  if (IN_FLIGHT.has(runtime) || IN_FLIGHT.has(thread.status)) return "working";
  if (runtime === "error" || thread.status === "error" || thread.queuedWork === "failed") return "error";
  return "idle";
}

/** Group live (unarchived) workflow agent threads into runs per owning conversation. */
export function groupWorkflowRuns(threads: readonly WorkflowAgentThread[]): WorkflowRun[] {
  const runs = new Map<string, WorkflowRun>();
  for (const thread of threads) {
    const owner = workflowOwner(thread);
    if (owner === null || thread.archivedAt !== null || Boolean(thread.deletedAt)) continue;
    const parsed = parseWorkflowTitle(thread.titleFallback);
    // Stable per owner and run: the run id prefix when present.
    const key = `${owner}:${parsed?.runId ?? "workflow"}`;
    const status = workflowAgentStatus(thread);
    const agent = { threadId: thread.id, title: thread.title ?? parsed?.name ?? "Workflow agent", status, createdAt: thread.createdAt };
    const run = runs.get(key);
    if (run) {
      run.agents.push(agent);
      run.startedAt = Math.min(run.startedAt, thread.createdAt);
      if (RANK[status] > RANK[run.status]) run.status = status;
    } else {
      runs.set(key, { key, ownerThreadId: owner, name: parsed?.name ?? "Workflow", runId: parsed?.runId ?? null, status, startedAt: thread.createdAt, agents: [agent] });
    }
  }
  const result = [...runs.values()];
  for (const run of result) run.agents.sort((a, b) => a.createdAt - b.createdAt === 0 ? a.threadId.localeCompare(b.threadId) : a.createdAt - b.createdAt);
  return result.sort((a, b) => a.startedAt - b.startedAt === 0 ? a.key.localeCompare(b.key) : a.startedAt - b.startedAt);
}

export function workflowRunSummary(run: WorkflowRun): string {
  // Finished agents are archived by the workflows plugin, so only live agents are known.
  const working = run.agents.filter((agent) => agent.status === "working" || agent.status === "waiting").length;
  const total = run.agents.length;
  return working > 0 ? `${working} running` : `${total} ${total === 1 ? "agent" : "agents"}`;
}
