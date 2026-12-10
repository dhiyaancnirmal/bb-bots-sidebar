// Browser-safe: the bot editor's Approvals tab imports these.
//
// A bot's approvals list (earned autonomy): the human approvals it still needs ("ask") and what it does on its own
// ("alone"). A new bot starts with checks on most steps; checks come off one at a time as its work earns trust,
// until only the true one-way doors are left (publishing outside the company, spending money). Dhiyaan edits the
// list in the bot editor's Approvals tab; the bot reads it in its session-start block (lib/bot-instructions.ts).
//
// It lives in bot_state under `approvals:<botId>`, never in bots.data, so a code-only rollback still reads every bot
// row (metadataSchema is strict).
import { z } from "zod";

/** Short on purpose: the block must fit beside the largest SOUL.md and MEMORY.md in BB's 32,768-character cap. */
export const APPROVAL_ITEM_MAX_CHARS = 100;
export const APPROVALS_MAX_PER_LIST = 8;
export const APPROVAL_HISTORY_MAX = 30;

export const approvalItemSchema = z.string().trim().min(1).max(APPROVAL_ITEM_MAX_CHARS).regex(/^[^\r\n]+$/, "An approval is one line");
const list = z.array(approvalItemSchema).max(APPROVALS_MAX_PER_LIST).refine((items) => new Set(items.map(key)).size === items.length, "Each approval appears once");
export const approvalListsSchema = z.object({ ask: list, alone: list }).strict();
export type ApprovalLists = z.infer<typeof approvalListsSchema>;

/** One edit to the lists: what changed, who changed it, and why. Loosening edits always carry a reason. */
export const approvalChangeSchema = z.object({
  at: z.number(), by: z.string().max(160), reason: z.string().max(300).nullable(),
  addedAsk: z.array(z.string()), removedAsk: z.array(z.string()), addedAlone: z.array(z.string()), removedAlone: z.array(z.string()),
}).strict();
export type ApprovalChange = z.infer<typeof approvalChangeSchema>;

export const storedApprovalsSchema = z.object({ ...approvalListsSchema.shape, revision: z.number().int().nonnegative(), updatedAt: z.number(), history: z.array(approvalChangeSchema) }).strict();
export type StoredApprovals = z.infer<typeof storedApprovalsSchema>;
export const approvalsViewSchema = z.object({ botId: z.string(), ...storedApprovalsSchema.shape }).strict();
export type ApprovalsView = z.infer<typeof approvalsViewSchema>;

export const EMPTY_APPROVALS: StoredApprovals = { ask: [], alone: [], revision: 0, updatedAt: 0, history: [] };
export const APPROVALS_KEY_PREFIX = "approvals:";

function key(item: string) { return item.trim().toLowerCase().replace(/\s+/g, " "); }

export function approvalDiff(before: ApprovalLists, after: ApprovalLists) {
  const missing = (from: string[], to: string[]) => { const have = new Set(to.map(key)); return from.filter((item) => !have.has(key(item))); };
  return { addedAsk: missing(after.ask, before.ask), removedAsk: missing(before.ask, after.ask), addedAlone: missing(after.alone, before.alone), removedAlone: missing(before.alone, after.alone) };
}

/** Dropping a check, or adding something the bot does alone, widens what it may do without asking. */
export function loosens(diff: ReturnType<typeof approvalDiff>) {
  return diff.removedAsk.length > 0 || diff.addedAlone.length > 0;
}

export const LOOSENING_NEEDS_REASON = "Dropping a check or adding something the bot does alone widens what it may do without asking, so it needs a reason that says when Dhiyaan approved it (for example \"Dhiyaan, 2026-12-09: let Flint merge docs PRs alone\").";

/** The next stored value, or an error message when the edit is refused. History keeps the newest edits first. */
export function applyApprovals(current: StoredApprovals, next: ApprovalLists, by: string, reason: string | null, at: number): StoredApprovals | { error: string } {
  const lists = approvalListsSchema.parse(next);
  const overlap = lists.ask.filter((item) => lists.alone.some((other) => key(other) === key(item)));
  if (overlap.length) return { error: `"${overlap[0]}" is in both lists. Keep it under ask or under alone.` };
  const diff = approvalDiff(current, lists);
  const changed = Object.values(diff).some((items) => items.length > 0) || lists.ask.join("\n") !== current.ask.join("\n") || lists.alone.join("\n") !== current.alone.join("\n");
  if (!changed) return current;
  const why = reason?.trim() || null;
  if (loosens(diff) && !why) return { error: LOOSENING_NEEDS_REASON };
  const entry: ApprovalChange = { at, by: by.trim().slice(0, 160) || "unknown", reason: why ? why.slice(0, 300) : null, ...diff };
  const history = Object.values(diff).some((items) => items.length > 0) ? [entry, ...current.history].slice(0, APPROVAL_HISTORY_MAX) : current.history;
  return { ...lists, revision: current.revision + 1, updatedAt: at, history };
}

export const APPROVALS_HEADING = "## Approvals (set by Dhiyaan in the Bots UI)";
export const APPROVALS_NOTE = "A check comes off this list only when Dhiyaan says so. When one keeps passing clean and costs real time, propose dropping it with bot_raise decide and name the clean runs.";

/** The session-start block, or "" when the bot has no list yet. Items are data: one line each, no Markdown openers. */
export function approvalsBlock(approvals: ApprovalLists | null | undefined): string {
  if (!approvals || (!approvals.ask.length && !approvals.alone.length)) return "";
  const line = (item: string) => `- ${item.replace(/[\r\n]+/g, " ").replace(/^[#>`\s-]+/, "").slice(0, APPROVAL_ITEM_MAX_CHARS)}`;
  const parts = [APPROVALS_HEADING];
  if (approvals.ask.length) parts.push("Needs Dhiyaan's approval first (stop and ask):", ...approvals.ask.map(line));
  if (approvals.alone.length) parts.push("Yours to do without asking:", ...approvals.alone.map(line));
  parts.push(APPROVALS_NOTE);
  return parts.join("\n");
}
