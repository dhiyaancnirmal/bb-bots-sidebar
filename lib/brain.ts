import { z } from "zod";
import { redactSecrets } from "./handoff-packet";

export const BRAIN_LANES = ["global", "product", "eng", "design", "growth"] as const;
export const BRAIN_BOT_LANES = ["all", "product", "eng", "design", "growth"] as const;
export const BRAIN_MAX_RULES = 80;
export const BRAIN_INJECT_MAX_CHARS = 3500;
export const BRAIN_RULE_MAX_CHARS = 240;

export type BrainLane = typeof BRAIN_LANES[number];
export type BrainBotLane = typeof BRAIN_BOT_LANES[number];
export type BrainSignal = 1 | 2 | 3;

export interface BrainRule {
  id: string;
  lane: BrainLane;
  rule: string;
  date: string;
  signal: BrainSignal;
  sourceThreadId: string | null;
  sourceMessageId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BrainBotConfig {
  botId: string;
  lane: BrainBotLane;
  isSource: boolean;
  inject: boolean;
  updatedAt: number;
}

export interface BrainCursor {
  threadId: string;
  lastSeq: number;
  lastCreatedAt: number;
  updatedAt: number;
}

export interface BrainStatus {
  lastRunAt: number | null;
  lastRunDateET: string | null;
  lastStatus: string;
  lastError: string | null;
  lastAdded: number;
  lastReplaced: number;
  lastDropped: number;
  activeThreadId: string | null;
}

export const EMPTY_BRAIN_STATUS: BrainStatus = {
  lastRunAt: null,
  lastRunDateET: null,
  lastStatus: "never",
  lastError: null,
  lastAdded: 0,
  lastReplaced: 0,
  lastDropped: 0,
  activeThreadId: null,
};

export const brainLaneSchema = z.enum(BRAIN_LANES);
export const brainBotLaneSchema = z.enum(BRAIN_BOT_LANES);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const signalSchema = z.number().int().min(1).max(3).transform((value): BrainSignal => value as BrainSignal);
export const brainRuleSchema = z.object({
  id: z.string().min(1), lane: brainLaneSchema, rule: z.string().min(1).max(BRAIN_RULE_MAX_CHARS), date: dateSchema,
  signal: signalSchema, sourceThreadId: z.string().nullable(), sourceMessageId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
}).strict();
export const brainBotConfigSchema = z.object({
  botId: z.string().min(1), lane: brainBotLaneSchema, isSource: z.boolean(), inject: z.boolean(), updatedAt: z.number().int().nonnegative(),
}).strict();
export const brainCursorSchema = z.object({
  threadId: z.string().min(1), lastSeq: z.number().int().nonnegative(), lastCreatedAt: z.number().nonnegative(), updatedAt: z.number().int().nonnegative(),
}).strict();
export const brainStatusSchema = z.object({
  lastRunAt: z.number().nullable(), lastRunDateET: dateSchema.nullable(), lastStatus: z.string().max(80), lastError: z.string().max(1000).nullable(),
  lastAdded: z.number().int().nonnegative(), lastReplaced: z.number().int().nonnegative(), lastDropped: z.number().int().nonnegative(), activeThreadId: z.string().nullable(),
}).strict();

export const brainRuleInputSchema = z.object({
  lane: brainLaneSchema,
  rule: z.string().min(1).max(4000),
  date: dateSchema.optional(),
  signal: z.number().int().min(1).max(3).optional(),
  replaces: z.array(z.string().min(1)).max(100).optional(),
  sourceThreadId: z.string().min(1).optional(),
  sourceMessageId: z.string().min(1).optional(),
}).strict();
export type BrainRuleInput = z.infer<typeof brainRuleInputSchema>;
export const brainUpdateSchema = z.object({
  add: z.array(brainRuleInputSchema).max(200).default([]),
  drop: z.array(z.string().min(1)).max(200).default([]),
}).strict();
export type BrainUpdateInput = z.infer<typeof brainUpdateSchema>;
export const brainDistillOutputSchema = brainUpdateSchema;
export type BrainDistillOutput = z.infer<typeof brainDistillOutputSchema>;

export interface BrainUpdateResult {
  rules: BrainRule[];
  added: number;
  replaced: number;
  dropped: number;
  rejected: number;
  unchangedDuplicates: number;
}

const SECRET_PATTERNS: RegExp[] = [
  /[A-Z][A-Z0-9_]{2,}=[^\s]+/,
  // Token prefixes are anchored to a word start and a token-shaped tail, so
  // ordinary words ("risk-free", "basic copy", "task-level") still distill.
  /\bBearer\s+[A-Za-z0-9._~+/=-]{3,}/i,
  /\bBasic\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/,
  /BEGIN\s+.+PRIVATE\s+KEY/i,
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{20,}/,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /\.env\b/i,
  /secrets\.env/i,
  /cli-proxy-api/i,
  /password\s*=/i,
  /token\s*=/i,
  /api_key\s*=/i,
];

/** True when text looks like a credential, env assignment, token, or secret-bearing material. */
export function containsSecretOrEnv(text: string): boolean {
  return redactSecrets(text) !== text || SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function normalizeBrainRuleText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function ruleId(): string {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `rule_${random.replaceAll("-", "")}`;
}

function normalized(input: BrainRuleInput, now: number, index: number): BrainRule | null {
  const rule = normalizeBrainRuleText(input.rule);
  if (!rule || rule.length > BRAIN_RULE_MAX_CHARS || !BRAIN_LANES.includes(input.lane)) return null;
  const date = input.date ?? easternClock(now).date;
  if (!validDate(date)) return null;
  if (containsSecretOrEnv(rule)) return null;
  const signal = Math.min(3, Math.max(1, Math.trunc(input.signal ?? 2))) as BrainSignal;
  return {
    id: ruleId(), lane: input.lane, rule, date, signal,
    sourceThreadId: input.sourceThreadId ?? null,
    sourceMessageId: input.sourceMessageId ?? null,
    createdAt: Math.trunc(now) + index,
    updatedAt: Math.trunc(now) + index,
  };
}

function duplicateKey(rule: Pick<BrainRule, "lane" | "rule">): string {
  return `${rule.lane}\u0000${rule.rule.toLocaleLowerCase("en-US")}`;
}

function evictionOrder(a: BrainRule, b: BrainRule): number {
  return a.signal - b.signal || a.date.localeCompare(b.date) || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id);
}

const laneTitle: Record<BrainLane, string> = { global: "Global", product: "Product", eng: "Eng", design: "Design", growth: "Growth" };

function lanesForBot(botLane: BrainBotLane): BrainLane[] {
  return botLane === "all" ? [...BRAIN_LANES] : ["global", botLane];
}

function renderBrain(rules: readonly BrainRule[], botLane: BrainBotLane): string {
  const lanes = lanesForBot(botLane);
  const groups = lanes.map((lane) => {
    const rows = rules.filter((rule) => rule.lane === lane)
      .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return rows.length ? [`### ${laneTitle[lane]}`, ...rows.map((rule) => `- [${rule.date}] ${rule.rule}`)] : [];
  }).filter((lines) => lines.length);
  return groups.length ? `\n\n## Shared Founder Brain\n${groups.map((lines) => lines.join("\n")).join("\n\n")}` : "";
}

function boundedBrainText(full: string, maxChars: number): string {
  if (full.length <= maxChars) return full;
  let end = maxChars;
  const newline = full.lastIndexOf("\n- [", end);
  if (newline > "\n\n## Shared Founder Brain\n".length) end = newline;
  else {
    const heading = full.lastIndexOf("\n\n### ", end);
    if (heading > 0) end = heading;
  }
  const bounded = full.slice(0, end).trimEnd();
  return bounded.includes("\n- [") ? bounded : "";
}

/** Render the shared-brain prompt section for a bot lane, always within the dedicated character budget. */
export function formatBrainInstructions(rules: readonly BrainRule[], botLane: BrainBotLane): string {
  return boundedBrainText(renderBrain(rules, botLane), BRAIN_INJECT_MAX_CHARS);
}

function fullBrainLength(rules: readonly BrainRule[]): number {
  return renderBrain(rules, "all").length;
}

/**
 * Apply validated additions, contradiction replacements, duplicate merges, drops,
 * and hard-cap eviction as one deterministic pure update.
 */
export function applyBrainUpdates(existing: readonly BrainRule[], input: BrainUpdateInput, now = Date.now()): BrainUpdateResult {
  const update = brainUpdateSchema.parse(input);
  const rules = existing.map((rule) => ({ ...rule }));
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const replacedIds = new Set<string>();
  const droppedIds = new Set<string>();
  let rejected = 0;
  let added = 0;
  let unchangedDuplicates = 0;

  const remove = (id: string, replaced: boolean) => {
    const index = rules.findIndex((rule) => rule.id === id);
    if (index < 0) return false;
    rules.splice(index, 1);
    byId.delete(id);
    (replaced ? replacedIds : droppedIds).add(id);
    return true;
  };

  update.add.forEach((candidate, index) => {
    // Validate first: a rejected replacement must not delete the rule it targets.
    const clean = normalized(candidate, now, index);
    if (!clean) { rejected++; return; }
    for (const id of candidate.replaces ?? []) remove(id, true);
    const key = duplicateKey(clean);
    const duplicate = rules.find((rule) => duplicateKey(rule) === key);
    if (duplicate) {
      if (clean.date > duplicate.date || (clean.date === duplicate.date && clean.signal > duplicate.signal)) {
        duplicate.date = clean.date;
        duplicate.signal = clean.signal;
        duplicate.updatedAt = Math.trunc(now) + index;
      } else unchangedDuplicates++;
      return;
    }
    rules.push(clean);
    byId.set(clean.id, clean);
    added++;
  });
  for (const id of update.drop) remove(id, false);

  let evicted = 0;
  while (rules.length > BRAIN_MAX_RULES || fullBrainLength(rules) > BRAIN_INJECT_MAX_CHARS) {
    const victim = [...rules].sort(evictionOrder)[0];
    if (!victim) break;
    const index = rules.findIndex((rule) => rule.id === victim.id);
    rules.splice(index, 1);
    evicted++;
  }

  return {
    rules,
    added,
    replaced: replacedIds.size,
    dropped: droppedIds.size + evicted,
    rejected,
    unchangedDuplicates,
  };
}

export interface EasternClock {
  date: string;
  hour: number;
}

const easternFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});

/** Eastern wall-clock date and hour, using the IANA timezone so EST/EDT transitions are handled. */
export function easternClock(nowMs: number): EasternClock {
  const parts = easternFormatter.formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Dhiyaan's waking-hours window: 08:00 through 23:59 Eastern, never 00:00-07:59. */
export function isWakingHoursET(nowMs: number): boolean {
  const hour = easternClock(nowMs).hour;
  return hour >= 8 && hour <= 23;
}

function utcDay(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year!, month! - 1, day!) / 86_400_000;
}

/**
 * The daily distillation is due once per Eastern date after targetHourET. A missed
 * earlier date catches up during waking hours only; nothing is due from midnight to 08:00.
 */
export function shouldRunDailyDistill(nowMs: number, status: Pick<BrainStatus, "lastRunDateET">, targetHourET = 21): boolean {
  const clock = easternClock(nowMs);
  if (clock.hour < 8 || clock.hour > 23) return false;
  if (status.lastRunDateET === clock.date) return false;
  if (clock.hour >= targetHourET) return true;
  if (!status.lastRunDateET) return true;
  return utcDay(status.lastRunDateET) < utcDay(clock.date) - 1 && clock.hour >= 8;
}
