// Harness switching, switch-history synchronization, and Provider Rail server handlers.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HarnessSelection } from "../contract";
import { nextTimestamp, type BotStore, type SwitchReason } from "./bot-store";
import { errorText, isNotFound, isRecord } from "./boundary";
import { adaptTimeline, redactSecrets, renderHandoffPacket, type HandoffMessage } from "./handoff-packet";
import { canSwitchHarness, harnessSwitchBlock, pendingFailover, type FailoverReason } from "./harness-failover";
import { userWordsPart } from "./message-lanes";
import { harnessOf, SWITCHABLE_PROVIDER_ID } from "./switchable/harnesses";
import { toggleFavorite } from "./switchable/rail";
import { SWITCHES_KIND, switchesExtensionKind, switchesStateSchema } from "./switchable/records";

/** The opening turn of a manual harness switch: no tools, one line the person reads under the divider. */
const SWITCH_ACK = "You have taken over this conversation after the switch above. Do not run tools or repeat earlier work in this turn. Reply with one short sentence that you are ready to continue, then wait for the next message.";

const railPendingSchema = z.object({ model: z.string(), at: z.number() });
const railPendingKey = (threadId: string) => `switch-rail-pending:${threadId}`;

type Execution = { providerId: string; model: string };

export interface HarnessSwitchServerDeps {
  store: BotStore;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  resolveOwner: (threadId: string, persist?: boolean) => Promise<string | null>;
  assertNotPaused: (botId: string) => void;
  publish: () => void;
  retargetRoutines: (botId: string) => void;
  switchStarts: Map<string, string>;
  startingSegments: Set<string>;
}

export function createHarnessSwitchServer(bb: BbPluginApi, deps: HarnessSwitchServerDeps) {
  const { store, serial, resolveOwner, assertNotPaused, publish, retargetRoutines, switchStarts, startingSegments } = deps;

  /** The top-level conversation a handoff continues, so the handoff can take its slot. */
  async function conversationRoot(threadId: string) {
    let current = threadId;
    for (let depth = 0; depth < 32; depth++) {
      const parent = (await bb.sdk.threads.get({ threadId: current }).catch(() => null))?.parentThreadId;
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  async function visibleHarnessLink(threadId: string, botId: string, direction: "previous" | "next") {
    const link = store.harnessLink(threadId, direction);
    if (!link) return null;
    const otherId = direction === "previous" ? link.sourceThreadId : link.threadId;
    if (await resolveOwner(otherId, false).catch(() => null) !== botId) return null;
    const other = await bb.sdk.threads.get({ threadId: otherId }).catch(() => null);
    return other && other.deletedAt === null ? link : null;
  }

  function readThreadModel(threadId: string) {
    return bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
  }

  function recordSwitch(threadId: string, botId: string | null, from: Execution, to: Execution, reason: SwitchReason, clientRequestId: string | null = null) {
    if (from.providerId === to.providerId && from.model === to.model) return null;
    return store.switchHistory.record({
      threadId, botId, at: Date.now(), clientRequestId,
      fromHarness: harnessOf(from) ?? from.providerId, fromModel: from.model,
      toHarness: harnessOf(to) ?? to.providerId, toModel: to.model, reason, noteChars: 0,
    });
  }

  /**
   * On bots-switchable the bridge decides whether a switch happened (a target that fails to start
   * rolls back), so history mirrors the bridge's own records instead of what was requested. The
   * first record after a Provider Rail request, if it went where the rail asked, is "manual";
   * anything else came from BB's picker. Either way that first record ends the rail request, so a
   * stale one never labels a later switch.
   */
  async function syncBridgeSwitches(threadId: string) {
    const head = await bb.sdk.threads.experimental_headState({ threadId });
    const states = isRecord(head.extensionStates) ? head.extensionStates : {};
    const parsed = switchesStateSchema.safeParse(states[switchesExtensionKind(bb.pluginId)] ?? states[SWITCHES_KIND]);
    if (!parsed.success || !parsed.data.switches.length) return false;
    const botId = await resolveOwner(threadId, false).catch(() => null);
    let pending = store.parsedState(railPendingKey(threadId), railPendingSchema);
    let added = false;
    for (const entry of parsed.data.switches) {
      const answersRail = pending !== null && entry.at >= pending.at;
      const manual = answersRail && pending !== null && pending.model === entry.toModel;
      if (answersRail) { store.deleteState(railPendingKey(threadId)); pending = null; }
      const row = store.switchHistory.record({
        threadId, botId, at: entry.at, clientRequestId: entry.clientRequestId,
        fromHarness: entry.fromHarness, fromModel: entry.fromModel ?? "", toHarness: entry.toHarness, toModel: entry.toModel ?? "",
        reason: manual ? "manual" : "picker", noteChars: entry.noteChars,
      });
      if (row) added = true;
    }
    return added;
  }

  /** Each dispatch on a switchable thread picks up the switches the bridge made on earlier turns. */
  async function noteDispatchedModel(thread: { id: string; providerId: string }, model: string | null) {
    if (thread.providerId !== SWITCHABLE_PROVIDER_ID) return;
    // A rail request the composer has since overridden no longer describes the next switch.
    const intent = store.parsedState(railPendingKey(thread.id), railPendingSchema);
    if (intent && model && intent.model !== model) store.deleteState(railPendingKey(thread.id));
    if (await syncBridgeSwitches(thread.id)) publish();
  }

  async function readHarnessHistory(sourceThreadId: string, botId: string) {
    const messages: HandoffMessage[] = [];
    let threadId: string | undefined = sourceThreadId;
    for (let depth = 0; threadId && depth < 8; depth++) {
      const timeline = await bb.sdk.threads.timeline({ threadId, includeNestedRows: "true" });
      messages.unshift(...adaptTimeline(threadId, timeline.rows));
      const previous = await visibleHarnessLink(threadId, botId, "previous");
      threadId = previous?.sourceThreadId;
    }
    return messages;
  }

  async function switchHarness(sourceThreadId: string, execution: HarnessSelection, failure?: { event: PluginTurnFailedEvent; reason: FailoverReason }) {
    const botId = await resolveOwner(sourceThreadId, false);
    if (!botId) throw new Error("Choose a conversation assigned to a bot.");
    assertNotPaused(botId);
    const existing = store.harnessLink(sourceThreadId, "next");
    if (existing) {
      if (existing.providerId === execution.providerId && await visibleHarnessLink(sourceThreadId, botId, "next")) return { threadId: existing.threadId };
      throw new Error("This conversation already continued in another thread.");
    }
    const source = await bb.sdk.threads.get({ threadId: sourceThreadId });
    if (!canSwitchHarness(source) || !source.environmentId) throw new Error("Wait for the current turn to finish before switching harnesses.");
    const retry = failure && await pendingFailover(bb, source, failure.event);
    if (failure && !retry) throw new Error("This failed turn is no longer eligible for failover.");
    const sourceExecution = retry?.execution ?? await readThreadModel(sourceThreadId);
    // A same-provider switch is still a real switch when the model, reasoning
    // level, or service tier changes; only a fully identical execution is a no-op.
    const unchanged = execution.providerId === source.providerId
      && execution.model === (sourceExecution?.model ?? "")
      && execution.reasoningLevel === (sourceExecution?.reasoningLevel ?? "medium")
      && (execution.serviceTier ?? null) === (sourceExecution?.serviceTier ?? null);
    if (!execution.model || unchanged) throw new Error("Choose another model, reasoning level or harness.");
    // The same harness keeps the conversation on this thread: BB changes the model and
    // reasoning level in place. Only a harness change needs a new segment.
    if (execution.providerId === source.providerId) {
      if (failure) throw new Error("This failed turn is no longer eligible for failover.");
      if (execution.model === (sourceExecution?.model ?? "") && execution.reasoningLevel === (sourceExecution?.reasoningLevel ?? "medium")) {
        throw new Error("BB changes the service tier from the composer. Choose another model or reasoning level here.");
      }
      await bb.sdk.threads.update({ threadId: sourceThreadId, model: execution.model, reasoningLevel: execution.reasoningLevel });
      // On bots-switchable the switch happens (or rolls back) in the bridge on the next turn;
      // history picks it up from there. A native model change applies here and now.
      if (source.providerId === SWITCHABLE_PROVIDER_ID) store.setState(railPendingKey(sourceThreadId), { model: execution.model, at: Date.now() });
      else recordSwitch(sourceThreadId, botId, { providerId: source.providerId, model: sourceExecution?.model ?? "" }, execution, "manual");
      publish();
      return { threadId: sourceThreadId, inPlace: true };
    }
    const history = await readHarnessHistory(sourceThreadId, botId);
    const reason = failure?.reason ?? "manual";
    const packet = renderHandoffPacket(history, { sourceThreadId, from: source.providerId, to: execution.providerId, reason });
    if (!packet && !retry?.blocks.length) throw new Error("Send a message before switching harnesses.");
    const root = await conversationRoot(sourceThreadId);
    const current = await bb.sdk.threads.get({ threadId: sourceThreadId });
    if (!canSwitchHarness(current) || current.environmentId !== source.environmentId || (failure && current.status !== "error")) {
      throw new Error("The source conversation changed. Try again after it settles.");
    }
    if (failure && (current.queuedMessageCount !== 0 || (await bb.sdk.threads.queuedMessages.list({ threadId: sourceThreadId })).length)) {
      throw new Error("This conversation has queued work.");
    }
    if (failure && !await pendingFailover(bb, current, failure.event)) {
      throw new Error("This failed turn is no longer eligible for failover.");
    }
    const token = randomUUID();
    const fallbackTitle = source.titleFallback?.split("[bb-bot-start:", 1)[0]?.trim();
    const title = redactSecrets(source.title || fallbackTitle || "Bot conversation");
    // The handoff is for the agent only: the person sees the earlier segments above, then the divider.
    // The packet names the source thread, so nothing visible is needed to link them.
    const input: NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["input"]> = [];
    if (packet) input.push({ type: "text", text: packet, mentions: [], visibility: "agent-only" });
    if (retry) {
      input.push({
        type: "text", visibility: "agent-only", mentions: [],
        text: "Resume the interrupted request below. Check the handoff work log before repeating any actions.",
      }, ...(retry.his ? [userWordsPart()] : []), ...retry.blocks);
    } else {
      // BB starts a turn with every spawn and has no context-only seed for a new thread (agentContextSeed is
      // fork-only, and forks keep the harness). Keep that turn to one plain reply: its work summary would
      // otherwise sit above the earlier segments, which mount above the reply.
      input.push({ type: "text", visibility: "agent-only", mentions: [], text: SWITCH_ACK });
    }
    input.push({ type: "text", text: `[bb-bot-start:${token}]`, mentions: [], visibility: "agent-only" });
    const permissionMode = execution.permissionMode ?? retry?.permissionMode;
    let started: string | null = null;
    try {
      store.stageStart(token, botId, source.projectId);
      switchStarts.set(token, sourceThreadId);
      const thread = await bb.sdk.threads.spawn({
        ...execution, projectId: source.projectId, title, input,
        ...(permissionMode ? { permissionMode } : {}),
        environment: { type: "reuse", environmentId: source.environmentId },
      });
      started = thread.id;
      store.recordHarnessSwitch(botId, {
        threadId: thread.id, sourceThreadId, fromProviderId: source.providerId, providerId: execution.providerId,
        fromModel: sourceExecution?.model ?? "", model: execution.model, switchedAt: Date.now(), reason,
      }, root);
      recordSwitch(thread.id, botId, { providerId: source.providerId, model: sourceExecution?.model ?? "" }, execution, reason);
      publish();
      retargetRoutines(botId);
      return { threadId: thread.id };
    } finally {
      store.cancelStart(token);
      switchStarts.delete(token);
      if (started) startingSegments.delete(started);
    }
  }

  async function harnessContext({ threadId }: { threadId: string }) {
    const botId = await resolveOwner(threadId, false);
    if (!botId) return null;
    const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (!thread) return null;
    const [previous, next, executionOptions] = await Promise.all([
      visibleHarnessLink(threadId, botId, "previous"),
      visibleHarnessLink(threadId, botId, "next"),
      readThreadModel(threadId),
    ]);
    const block = harnessSwitchBlock(thread) ?? (store.harnessLink(threadId, "next") ? "continued" as const : null);
    return {
      execution: {
        providerId: thread.providerId, model: executionOptions?.model ?? "", reasoningLevel: executionOptions?.reasoningLevel ?? "medium",
        ...(executionOptions?.serviceTier ? { serviceTier: executionOptions.serviceTier } : {}),
        ...(executionOptions?.permissionMode ? { permissionMode: executionOptions.permissionMode } : {}),
      },
      environmentId: thread.environmentId,
      canSwitch: !block,
      switchBlock: block,
      previous, next,
    };
  }

  async function providerRailContext({ threadId }: { threadId: string }) {
    const [botId, thread] = await Promise.all([resolveOwner(threadId, false), bb.sdk.threads.get({ threadId })]);
    if (thread.providerId === SWITCHABLE_PROVIDER_ID) {
      await syncBridgeSwitches(threadId).catch((error) => bb.log.warn(`Could not read switches: ${errorText(error)}`));
    }
    const bot = botId ? store.get(botId) : null;
    const preset = bot?.launchPreset?.execution ?? null;
    return {
      botId: bot?.id ?? null,
      path: thread.providerId === SWITCHABLE_PROVIDER_ID ? "switchable" as const : "native" as const,
      favoriteModels: bot?.favoriteModels ?? [],
      botDefault: preset ? { providerId: preset.providerId, model: preset.model, reasoningLevel: preset.reasoningLevel, ...(preset.serviceTier ? { serviceTier: preset.serviceTier } : {}) } : null,
      fallbackHarness: bot?.fallback ? harnessOf(bot.fallback) : null,
      history: store.switchHistory.forThread(threadId, 20),
    };
  }

  function providerRailFavorite({ botId, key, pinned }: { botId: string; key: string; pinned: boolean }) {
    return serial(botId, async () => {
      const next = store.mutate(botId, (bot) => ({ ...bot, favoriteModels: toggleFavorite(bot.favoriteModels ?? [], key, pinned), updatedAt: nextTimestamp(bot.updatedAt) }));
      publish();
      return { favoriteModels: next.favoriteModels ?? [] };
    });
  }

  return { conversationRoot, noteDispatchedModel, switchHarness, harnessContext, providerRailContext, providerRailFavorite };
}
