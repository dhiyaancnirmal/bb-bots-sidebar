import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BotStore } from "./bot-store";
import {
  brainDistillOutputSchema, easternClock, isWakingHoursET, shouldRunDailyDistill,
  type BrainBotConfig, type BrainCursor, type BrainDistillOutput, type BrainRule, type BrainStatus,
} from "./brain";
import { redactSecrets, stripHandoff } from "./handoff-packet";
import type { SegmentListingRow } from "./segments";

export interface BrainTimelineRow {
  id?: string;
  kind?: string;
  role?: string;
  text?: string;
  messageSeq?: number;
  sourceSeqEnd?: number;
  createdAt?: number | string;
  senderThreadId?: string | null;
  visibility?: string;
  initiator?: string;
  systemMessageKind?: string;
  children?: BrainTimelineRow[] | null;
}

export interface BrainHumanTurn {
  threadId: string;
  messageId: string;
  messageSeq: number | null;
  createdAt: number;
  date: string;
  botLane: BrainBotConfig["lane"];
  text: string;
  assistantContext: string | null;
}

export interface BrainDistillPayload {
  rules: BrainRule[];
  turns: BrainHumanTurn[];
  /** Instructions every bot already carries (source bots' SOULs, global AGENTS.md). */
  standing?: string;
}

const STANDING_MAX_CHARS = 24_000;

/**
 * The source bots' SOULs plus the user's global agent rules when present, so
 * the distiller never spends the Brain's small budget on rules already there.
 */
export function standingInstructions(souls: readonly { name: string; soul: string }[], globalRules: string | null): string {
  const parts = souls.map((bot) => `### ${bot.name} SOUL\n${bot.soul.trim()}`);
  if (globalRules?.trim()) parts.push(`### Global agent rules (AGENTS.md)\n${globalRules.trim()}`);
  return redactBrainText(parts.join("\n\n")).slice(0, STANDING_MAX_CHARS);
}

async function readGlobalRules(): Promise<string | null> {
  const { readFile } = await import("node:fs/promises");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  return readFile(join(homedir(), ".claude", "rules", "AGENTS.md"), "utf8").catch(() => null);
}

export interface BrainDistillSummary {
  status: string;
  added: number;
  replaced: number;
  dropped: number;
  scannedTurns: number;
}

type Distiller = (payload: BrainDistillPayload) => Promise<unknown>;

// Machine framing always opens the row, so match prefixes only: a human turn
// that mentions or quotes one of these strings still distills.
const MACHINE_PREFIXES = [
  "[bb system]", "[bb message", "[bot message]", "**🤖 Bot message", "**From ",
  "Continue this conversation in a new harness.", "You are continuing YOUR OWN",
  "Handoff brief from", "[bb-bot-start:", "[Handoff note]",
];

// Agent-written briefs (bot spawn prompts, role corrections, cache-restart
// summaries) arrive as initiator "user" rows but talk about Dhiyaan in the
// third person. He never names himself, so a turn that does is a brief.
const THIRD_PERSON_FOUNDER = /\bDhiyaan\b/;

/**
 * The human-authored text of a visible user row, or null for agent, system and
 * machine-framed rows. A "Continue from @thread:X" handoff keeps only what
 * Dhiyaan typed after BB's handoff line and packet.
 */
export function humanTurnText(row: BrainTimelineRow): string | null {
  if (row.kind !== "conversation" || row.role !== "user") return null;
  if (row.senderThreadId) return null;
  if (row.visibility === "agent-only") return null;
  if (row.initiator && row.initiator !== "user") return null;
  if (row.systemMessageKind && row.systemMessageKind !== "unlabeled") return null;
  const text = stripHandoff(row.text?.trim() ?? "").trim();
  if (!text) return null;
  if (THIRD_PERSON_FOUNDER.test(text)) return null;
  return MACHINE_PREFIXES.some((prefix) => text.startsWith(prefix)) ? null : text;
}

/**
 * Whether a segment thread is the bot's own conversation, where Dhiyaan types.
 * Older segment chains also hold task-worker threads (Tasks plugin briefs) and
 * agent-spawned children, whose "user" rows are agent-written briefs; those
 * never distill. Kept: threads this plugin created, and top-level native
 * threads (BB's own handoffs).
 */
export function isBotConversationThread(thread: { originPluginId?: string | null; parentThreadId?: string | null }, pluginId: string): boolean {
  if (thread.originPluginId) return thread.originPluginId === pluginId;
  return !thread.parentThreadId;
}

/** Strictly accept a visible human-authored conversation row; agent, system and machine-framed rows never distill. */
export function isHumanCorrectionTurn(row: BrainTimelineRow): boolean {
  return humanTurnText(row) !== null;
}

function flatten(rows: readonly BrainTimelineRow[]): BrainTimelineRow[] {
  const out: BrainTimelineRow[] = [];
  const visit = (row: BrainTimelineRow) => {
    if (row.kind === "turn") for (const child of row.children ?? []) visit(child);
    else out.push(row);
  };
  for (const row of rows) visit(row);
  return out;
}

const createdMs = (row: BrainTimelineRow) => typeof row.createdAt === "number" ? row.createdAt : Date.parse(String(row.createdAt ?? 0)) || 0;
const rowSeq = (row: BrainTimelineRow) => row.messageSeq ?? null;

function newerThanCursor(row: BrainTimelineRow, cursor: BrainCursor | null): boolean {
  if (!cursor) return true;
  const seq = rowSeq(row);
  if (seq !== null) return seq > cursor.lastSeq;
  return createdMs(row) > cursor.lastCreatedAt;
}

/** Extract accepted human turns from one timeline and compute the cursor after every row in it. */
export function collectHumanTurns(threadId: string, rows: readonly BrainTimelineRow[], cursor: BrainCursor | null, botLane: BrainBotConfig["lane"]): { turns: BrainHumanTurn[]; cursor: BrainCursor } {
  const flat = flatten(rows);
  const turns: BrainHumanTurn[] = [];
  let lastSeq = cursor?.lastSeq ?? 0;
  let lastCreatedAt = cursor?.lastCreatedAt ?? 0;
  flat.forEach((row, index) => {
    const seq = rowSeq(row);
    if (seq !== null) lastSeq = Math.max(lastSeq, seq);
    else if (row.sourceSeqEnd) lastSeq = Math.max(lastSeq, row.sourceSeqEnd);
    lastCreatedAt = Math.max(lastCreatedAt, createdMs(row));
    const human = humanTurnText(row);
    if (human === null || !newerThanCursor(row, cursor)) return;
    const previousAssistant = flat.slice(0, index).reverse().find((entry) => entry.kind === "conversation" && entry.role === "assistant" && entry.text?.trim());
    const at = createdMs(row);
    turns.push({
      threadId,
      messageId: row.id ?? `${threadId}:${seq ?? at}`,
      messageSeq: seq,
      createdAt: at,
      date: easternClock(at).date,
      botLane,
      text: redactBrainText(human),
      assistantContext: previousAssistant?.text ? redactBrainText(previousAssistant.text.replace(/\s+/g, " ").trim()).slice(0, 200) : null,
    });
  });
  return { turns, cursor: { threadId, lastSeq, lastCreatedAt, updatedAt: Date.now() } };
}

function jsonFromText(text: string): unknown {
  let clean = text.trim();
  const fence = clean.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) clean = fence[1]!.trim();
  return JSON.parse(clean);
}

function line(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The deterministic extraction prompt sent to the ephemeral distillation thread. */
export function buildBrainDistillPrompt(payload: BrainDistillPayload): string {
  const rules = payload.rules.length ? payload.rules.map((rule) => `- id=${rule.id} lane=${rule.lane} date=${rule.date} signal=${rule.signal}: ${rule.rule}`).join("\n") : "None.";
  const turns = payload.turns.map((turn) => [
    `### ${turn.date} · source lane ${turn.botLane} · thread ${turn.threadId} · message ${turn.messageId}`,
    turn.assistantContext ? `Context only (assistant being corrected; do not extract from it): ${line(turn.assistantContext)}` : "Context only: unavailable.",
    `Dhiyaan turn (extract only from this): ${line(turn.text)}`,
  ].join("\n")).join("\n\n");
  return [
    "You distill Dhiyaan's corrections into the Shared Founder Brain.",
    "Extract ONLY genuine corrections, rejections, and stated preferences from Dhiyaan's turns. Never extract from the context-only assistant excerpt. Never store secrets, credentials, environment values, tokens, keys, or .env material. Never store boilerplate, task status, praise, or implementation details.",
    "Use signal 3 only for an explicit rejection or strong preference, 2 for a normal durable preference, 1 for a weak/low-confidence preference. Rules must be one line and at most 240 characters. Dates must be the supplied YYYY-MM-DD Eastern date. If a new rule contradicts or supersedes an existing one, include the old rule id in that addition's replaces array.",
    "Output ONLY raw JSON, no markdown and no explanation, exactly in this shape:",
    '{ "add": [{ "lane": "global"|"product"|"eng"|"design"|"growth", "rule": "...", "date": "YYYY-MM-DD", "signal": 1|2|3, "replaces": [] }], "drop": [] }',
    "Use empty arrays when nothing is worth adding.",
    "The standing instructions below already reach every bot's prompt. Never add a rule they already state, and put the id of any existing rule that only restates them in drop, so the Brain holds taste the standing instructions lack.",
    "",
    "## Standing instructions (already in every prompt)",
    payload.standing?.trim() || "None.",
    "",
    "## Existing rules",
    rules,
    "",
    "## New human turns",
    turns,
  ].join("\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function redactBrainText(text: string): string {
  return redactSecrets(text).replace(/(^|\n)([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{2,}[ \t]*=[ \t]*)([^\r\n#]+)/g, (_whole, start: string, prefix: string) => `${start}${prefix}[REDACTED]`);
}

export interface BrainServiceDeps {
  registerSchedule?: boolean;
  store: BotStore;
  segmentsForBot(botId: string): Promise<SegmentListingRow[]>;
  personalProjectId(): Promise<string>;
  publish(): void;
  distill?: Distiller;
  now?: () => number;
  onDistillThread?: (threadId: string | null) => void;
  /** The global AGENTS.md text; defaults to ~/.claude/rules/AGENTS.md on the server host. */
  readGlobalRules?: () => Promise<string | null>;
}

/** The host that runs the daily distill. Hosts carry no role field, so match by name. */
export const BRAIN_DISTILL_HOST_NAME = "doji";

/**
 * Prefer Doji: it is the always-on BB server and holds the Claude relay. The
 * first persistent host in the list is the Mac, which must not carry Doji's
 * background work; it is used only when nothing else is connected.
 */
export function pickDistillHost<T extends { name: string; type: string }>(hosts: readonly T[]): T {
  return hosts.find((entry) => entry.name.toLowerCase() === BRAIN_DISTILL_HOST_NAME)
    ?? hosts.find((entry) => entry.type === "persistent" && !/mac/i.test(entry.name))
    ?? hosts[0]!;
}

async function productionDistill(bb: BbPluginApi, deps: BrainServiceDeps, payload: BrainDistillPayload): Promise<unknown> {
  const personalProjectId = await deps.personalProjectId();
  const hosts = (await bb.sdk.hosts.list()).filter((host) => host.status === "connected");
  if (!hosts.length) throw new Error("No connected compute host is available for Brain distillation");
  const host = pickDistillHost(hosts);
  // A short text-only extraction with a fixed output schema: Sonnet 5.5 at
  // medium. Not Devin, whose weekly quota can run out mid-week.
  const thread = await bb.sdk.threads.spawn({
    projectId: personalProjectId,
    providerId: "claude-code",
    model: "claude-sonnet-5-5",
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    visibility: "hidden",
    title: "Shared Founder Brain distillation",
    environment: { type: "host", hostId: host.id, workspace: { type: "personal" } },
    input: [{ type: "text", text: buildBrainDistillPrompt(payload), mentions: [] }],
  });
  deps.store.setDetached(thread.id, true);
  deps.onDistillThread?.(thread.id);
  try {
    const deadline = Date.now() + 180_000;
    for (;;) {
      const current = await bb.sdk.threads.get({ threadId: thread.id });
      if (!["active", "pending", "starting", "provisioning", "stopping"].includes(current.status)) break;
      if (Date.now() >= deadline) throw new Error("Brain distillation timed out");
      await sleep(1000);
    }
    const timeline = await bb.sdk.threads.timeline({ threadId: thread.id, includeNestedRows: "false" });
    const rows = flatten(timeline.rows as BrainTimelineRow[]);
    const finalAssistant = rows.reverse().find((row) => row.kind === "conversation" && row.role === "assistant" && row.text?.trim());
    if (!finalAssistant?.text) throw new Error("Brain distillation produced no assistant response");
    return jsonFromText(finalAssistant.text);
  } finally {
    deps.onDistillThread?.(null);
    await bb.sdk.threads.archive({ threadId: thread.id }).catch(() => {});
  }
}

const TIMELINE_MAX_PAGES = 200;

/**
 * `threads.timeline` returns only the newest page of a long thread. Walk
 * `timelinePage.olderCursor` back until the page reaches the brain cursor
 * (or the thread start), and return rows oldest first.
 */
export async function readTimelineSince(bb: BbPluginApi, threadId: string, sinceSeq: number): Promise<BrainTimelineRow[]> {
  const pages: BrainTimelineRow[][] = [];
  let before: { anchorId: string; anchorSeq: number } | null = null;
  for (let page = 0; page < TIMELINE_MAX_PAGES; page++) {
    const timeline: { rows: unknown[]; timelinePage?: { olderCursor?: { anchorId: string; anchorSeq: number } | null } } = await bb.sdk.threads.timeline({
      threadId, includeNestedRows: "false",
      ...(before ? { beforeAnchorId: before.anchorId, beforeAnchorSeq: String(before.anchorSeq) } : {}),
    });
    pages.unshift(timeline.rows as BrainTimelineRow[]);
    const older: { anchorId: string; anchorSeq: number } | null = timeline.timelinePage?.olderCursor ?? null;
    if (!older || older.anchorSeq <= sinceSeq || (before && older.anchorSeq >= before.anchorSeq)) break;
    before = older;
  }
  // Pages can overlap at their anchors; keep the first copy of each row.
  const seen = new Set<string>();
  return pages.flat().filter((row) => !row.id || (seen.has(row.id) ? false : (seen.add(row.id), true)));
}

export function createBrainService(bb: BbPluginApi, deps: BrainServiceDeps) {
  const distill = deps.distill ?? ((payload: BrainDistillPayload) => productionDistill(bb, deps, payload));
  const now = deps.now ?? Date.now;
  let inFlight: Promise<BrainDistillSummary> | null = null;

  async function collect() {
    const turns: BrainHumanTurn[] = [];
    const cursors: BrainCursor[] = [];
    for (const config of deps.store.brainBotConfigs().filter((entry) => entry.isSource)) {
      if (!deps.store.get(config.botId)) continue;
      const segments = await deps.segmentsForBot(config.botId);
      for (const segment of segments) {
        const thread = await bb.sdk.threads.get({ threadId: segment.threadId }).catch(() => null);
        if (!thread || !isBotConversationThread(thread, bb.pluginId)) continue;
        const cursor = deps.store.brainCursor(segment.threadId);
        const rows = await readTimelineSince(bb, segment.threadId, cursor?.lastSeq ?? 0);
        const collected = collectHumanTurns(segment.threadId, rows, cursor, config.lane);
        turns.push(...collected.turns);
        cursors.push(collected.cursor);
      }
    }
    turns.sort((a, b) => a.createdAt - b.createdAt || a.threadId.localeCompare(b.threadId) || a.messageId.localeCompare(b.messageId));
    return { turns, cursors };
  }

  async function runOnce(options: { scheduled: boolean; force?: boolean; respectWindow?: boolean }): Promise<BrainDistillSummary> {
    const at = now();
    const clock = easternClock(at);
    const prior = deps.store.brainStatus();
    const summarize = (status: string, added = 0, replaced = 0, dropped = 0, scannedTurns = 0): BrainDistillSummary => ({ status, added, replaced, dropped, scannedTurns });
    if ((options.scheduled || options.respectWindow) && !options.force && !shouldRunDailyDistill(at, prior)) {
      return summarize(isWakingHoursET(at) ? "not-due" : "outside-waking-hours");
    }
    const { turns, cursors } = await collect();
    if (!turns.length) {
      deps.store.applyBrainUpdate({ add: [], drop: [] }, cursors, { ...prior, lastRunAt: at, lastRunDateET: clock.date, lastStatus: "no-new-turns", lastError: null, lastAdded: 0, lastReplaced: 0, lastDropped: 0, activeThreadId: null });
      deps.publish();
      return summarize("no-new-turns");
    }
    const souls = deps.store.brainBotConfigs().filter((entry) => entry.isSource).map((entry) => deps.store.get(entry.botId)).filter((bot): bot is NonNullable<typeof bot> => Boolean(bot)).map((bot) => ({ name: bot.name, soul: bot.soul }));
    const globalRules = await (deps.readGlobalRules ?? readGlobalRules)().catch(() => null);
    const payload = { rules: deps.store.brainRules(), turns, standing: standingInstructions(souls, globalRules) };
    try {
      const raw = await distill(payload);
      const parsed: BrainDistillOutput = brainDistillOutputSchema.parse(typeof raw === "string" ? jsonFromText(raw) : raw);
      let resultSummary: BrainDistillSummary = summarize("success", 0, 0, 0, turns.length);
      const result = deps.store.applyBrainUpdate(parsed, cursors, (update) => {
        resultSummary = summarize("success", update.added, update.replaced, update.dropped, turns.length);
        return { ...prior, lastRunAt: at, lastRunDateET: clock.date, lastStatus: "success", lastError: null, lastAdded: update.added, lastReplaced: update.replaced, lastDropped: update.dropped, activeThreadId: null };
      });
      resultSummary = summarize("success", result.added, result.replaced, result.dropped, turns.length);
      deps.publish();
      return resultSummary;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Mark the Eastern day as attempted so a failing distill does not respawn
      // every waking hour; "Distill now" (force) still retries on demand.
      deps.store.setBrainStatus({ ...prior, lastRunAt: at, lastRunDateET: clock.date, lastStatus: "error", lastError: message.slice(0, 1000), lastAdded: 0, lastReplaced: 0, lastDropped: 0, activeThreadId: null });
      deps.publish();
      throw error;
    }
  }

  function run(options: { scheduled: boolean; force?: boolean; respectWindow?: boolean }) {
    inFlight ??= runOnce(options).finally(() => { inFlight = null; });
    return inFlight;
  }

  if (deps.registerSchedule !== false) bb.background.schedule("brain-distill", "0 * * * *", async () => { await run({ scheduled: true }); });

  return {
    collect,
    runScheduled: () => run({ scheduled: true }),
    /** Read-only: count the new human turns a distill would send, per segment thread, without an LLM call or cursor move. */
    preview: async () => {
      const { turns } = await collect();
      const perThread: Record<string, number> = {};
      for (const turn of turns) perThread[turn.threadId] = (perThread[turn.threadId] ?? 0) + 1;
      return { scannedTurns: turns.length, perThread, excerpts: turns.map((turn) => ({ threadId: turn.threadId, date: turn.date, text: turn.text.replace(/\s+/g, " ").slice(0, 100) })) };
    },
    distillNow: (options: { force?: boolean; respectWindow?: boolean } = {}) => run({ scheduled: false, ...options }),
  };
}
