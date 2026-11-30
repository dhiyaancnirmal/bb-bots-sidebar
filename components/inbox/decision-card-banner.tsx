import { useEffect, useMemo, useState } from "react";
import type { ExperimentalThreadHeaderRowProps, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { experimental_useSidebarThreads, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { useBotData } from "../../hooks/use-bot-data";
import type { BoardChannel, BoardDecision } from "../../lib/swarm-board-schema";
import { BotIcon } from "../bot-icon";
import { DecisionCard, type DecisionAction, type DecisionActionInput } from "./decision-card";
import { useBoardDecisions } from "./use-board-decisions";
import "../../yoji-inbox.css";

function projectIdFor(decision: BoardDecision, channels: readonly BoardChannel[], threads: readonly PluginSidebarThread[]): string | null {
  return channels.find((channel) => channel.id === decision.channelId)?.projectId
    ?? threads.find((thread) => thread.id === decision.threadId)?.projectId
    ?? null;
}

export function DecisionCardThreadBanner({ threadId }: ExperimentalThreadHeaderRowProps) {
  const board = useBoardDecisions();
  const botData = useBotData();
  const sidebar = experimental_useSidebarThreads();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const [expanded, setExpanded] = useState(false);
  const [quickBusy, setQuickBusy] = useState<DecisionAction | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const decision = board.decisions.find((entry) => entry.threadId === threadId && entry.status === "pending") ?? null;
  const thread = sidebar.threads.find((entry) => entry.id === threadId) ?? null;
  const bot = decision?.botId ? botData.bots.find((entry) => entry.id === decision.botId) ?? null : null;
  const projectName = useMemo(() => {
    if (!decision) return null;
    const projectId = projectIdFor(decision, board.channels, sidebar.threads);
    return projectId ? botData.projects.find((project) => project.id === projectId)?.name ?? null : null;
  }, [decision, board.channels, sidebar.threads, botData.projects]);

  useEffect(() => {
    setExpanded(false);
    setQuickError(null);
  }, [decision?.id]);

  if (!decision) return null;
  const currentDecision = decision;

  async function handleAction(input: DecisionActionInput) {
    const note = input.resolutionNote;
    if (input.action === "approve") await board.resolve({ decisionId: input.decision.id, status: "approved", ...(note ? { resolutionNote: note } : {}) });
    if (input.action === "reject") await board.resolve({ decisionId: input.decision.id, status: "rejected", ...(note ? { resolutionNote: note } : {}) });
    if (input.action === "snooze") await board.resolve({ decisionId: input.decision.id, status: "snoozed", ...(note ? { resolutionNote: note } : {}) });
    if (input.action === "convert") {
      const notes = [input.decision.summary, note].filter(Boolean).join("\n\n").slice(0, 4000);
      await board.resolve({
        decisionId: input.decision.id,
        status: "converted",
        ...(note ? { resolutionNote: note } : {}),
        task: {
          title: input.decision.title,
          ...(notes ? { notes } : {}),
          projectId: projectIdFor(input.decision, board.channels, sidebar.threads),
          botId: input.decision.botId,
          linkedThreadId: input.decision.threadId,
        },
      });
    }
  }

  async function quickAction(action: DecisionAction) {
    if (quickBusy) return;
    setQuickBusy(action);
    setQuickError(null);
    try {
      await handleAction({ action, decision: currentDecision, option: null, reply: "", resolutionNote: undefined });
    } catch (cause) {
      setQuickError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setQuickBusy(null);
    }
  }

  async function handleReply(target: BoardDecision, reply: string) {
    if (!target.threadId) throw new Error("This decision is not linked to a thread.");
    await sdk.threads.send({
      threadId: target.threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: reply, mentions: [] }],
    });
  }

  if (expanded) {
    return <div className="yoji-inbox-thread-banner-row">
      <div className="yoji-inbox-banner-collapse-row">
        <button type="button" className="yoji-inbox-banner-review" aria-expanded="true" onClick={() => setExpanded(false)}>Hide decision</button>
      </div>
      <DecisionCard
        compact
        decision={decision}
        bot={bot}
        projectName={projectName}
        thread={thread}
        onAction={handleAction}
        onReply={handleReply}
        onOpenThread={(id) => navigate.toThread(id)}
      />
    </div>;
  }

  return <div className="yoji-inbox-thread-banner-row">
    <div className="yoji-inbox-decision-banner">
      <span className="yoji-inbox-banner-avatar" aria-hidden="true">
        {bot ? <BotIcon avatar={bot.avatar} size={28} label="" mood="waiting" /> : <span className="yoji-inbox-decision-avatar-fallback">?</span>}
      </span>
      <button type="button" className="yoji-inbox-banner-copy" aria-expanded="false" onClick={() => setExpanded(true)}>
        <span className="yoji-inbox-banner-kicker">Decision needed</span>
        <span className="yoji-inbox-banner-title">{decision.title}</span>
        {decision.summary ? <span className="yoji-inbox-banner-summary">{decision.summary}</span> : null}
      </button>
      {projectName ? <span className="yoji-inbox-project-pill">{projectName}</span> : null}
      <div className="yoji-inbox-banner-actions">
        <button type="button" className="yoji-inbox-action yoji-inbox-action-primary" disabled={Boolean(quickBusy)} onClick={() => void quickAction("approve")}>{quickBusy === "approve" ? "Approving…" : "Approve"}</button>
        <button type="button" className="yoji-inbox-action yoji-inbox-action-danger" disabled={Boolean(quickBusy)} onClick={() => void quickAction("reject")}>{quickBusy === "reject" ? "Rejecting…" : "Reject"}</button>
        <button type="button" className="yoji-inbox-action yoji-inbox-action-quiet" disabled={Boolean(quickBusy)} onClick={() => void quickAction("snooze")}>{quickBusy === "snooze" ? "Snoozing…" : "Snooze"}</button>
        <button type="button" className="yoji-inbox-action yoji-inbox-action-quiet" aria-expanded="false" onClick={() => setExpanded(true)}>Review</button>
      </div>
    </div>
    {quickError ? <p className="yoji-inbox-decision-error" role="alert">{quickError}</p> : null}
  </div>;
}
