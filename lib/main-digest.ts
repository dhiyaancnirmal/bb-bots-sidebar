// Quiet Main (docs/quiet-main-posture.md): routine `bb bots message` relays to Main (the Chief of
// Staff, lib/raises.ts reviewerBot) from a lead, an orchestrator or any peer thread are held and
// delivered together, so Main wakes once per digest instead of once per status ping. Anything
// that needs Main now passes straight through. Pure rules live here; storage and sends live in
// main-digest-server.ts.
import { shellQuote } from "./kernel";

/** A held relay waits at most this long before its digest goes. */
export const DIGEST_WINDOW_MS = 30 * 60 * 1000;
/** This many held relays go at once, whatever their age, so a digest stays readable. */
export const DIGEST_MAX_ITEMS = 20;
/** A digest carries at most this many characters of relays; the rest go in the next one. */
export const DIGEST_MAX_CHARS = 24_000;
/** How often the window is checked: every minute, so a 30-minute window never drifts much past 30. */
export const DIGEST_CRON = "* * * * *";
/** A claim older than this belongs to a send that never finished (the process died): it is taken again. */
export const DIGEST_CLAIM_LEASE_MS = 10 * 60 * 1000;
/** After Dhiyaan writes to Main, held relays follow his turn this soon (queued behind it, never ahead). */
export const DIGEST_AFTER_USER_MS = 1000;
/** First line of a digest's agent-only part. */
const DIGEST_MARKER = "[bot digest]";

/**
 * A relay that names itself as needing Main now: a leading `[landing]`-style tag, or `Landed:`,
 * `Milestone:`, `Decide:`, `Stuck:` and the like. Case-insensitive, at the very start only, so a
 * status line that merely mentions a milestone is still routine.
 */
const PASS_MARKER = /^\s*(?:\[(?:landing|landed|milestone|shipped|decide|decision|stuck|flush|now)\]|(?:landed|landing|milestone|shipped|decide|decision needed|stuck)\s*[:—–-])/i;
export const PASS_MARKER_EXAMPLES = ["Landed:", "Milestone:", "Shipped:", "Decide:", "Stuck:", "[flush]"] as const;

export function hasPassMarker(text: string): boolean {
  return PASS_MARKER.test(text);
}

export type DigestVerdict =
  | { hold: true }
  | { hold: false; reason: "urgent" | "not-main" | "no-main" | "no-sender" | "from-main" | "marker" };

/**
 * Whether one `bb bots message` waits for Main's digest. Only a relay to Main, from an identified agent
 * thread that is not Main's own, with no --urgent and no pass marker, is held. A CLI call with no sender
 * thread is Dhiyaan (or a script he runs) and always goes now.
 */
export function digestVerdict(input: { urgent: boolean; toBotId: string; mainBotId: string | null; senderThreadId: string | null; fromBotId: string | null; text: string }): DigestVerdict {
  if (input.urgent) return { hold: false, reason: "urgent" };
  if (input.mainBotId === null) return { hold: false, reason: "no-main" };
  if (input.toBotId !== input.mainBotId) return { hold: false, reason: "not-main" };
  if (input.senderThreadId === null) return { hold: false, reason: "no-sender" };
  if (input.fromBotId === input.mainBotId) return { hold: false, reason: "from-main" };
  if (hasPassMarker(input.text)) return { hold: false, reason: "marker" };
  return { hold: true };
}

/** Two relays are the same when one sender sent the same words, whitespace aside. Case counts: `src/Foo.ts` is not `src/foo.ts`. */
export function digestKey(senderThreadId: string, text: string): string {
  return `${senderThreadId}\n${text.replace(/\s+/g, " ").trim()}`;
}

/**
 * The oldest relays that fit one digest: at most DIGEST_MAX_ITEMS and `budget` characters, always at
 * least one (a single relay is at most 12,000 characters). The rest wait for the next digest.
 */
export function digestBatch<T extends { text: string }>(items: readonly T[], budget = DIGEST_MAX_CHARS): T[] {
  const batch: T[] = [];
  let used = 0;
  for (const item of items) {
    if (batch.length >= DIGEST_MAX_ITEMS || (batch.length > 0 && used + item.text.length > budget)) break;
    batch.push(item);
    used += item.text.length;
  }
  return batch;
}

/** Whether a bot's held relays go now: the oldest has waited a full window, or there are enough of them. */
export function digestDue(items: readonly { queuedAt: number }[], now: number): boolean {
  if (items.length === 0) return false;
  return items.length >= DIGEST_MAX_ITEMS || now - Math.min(...items.map((item) => item.queuedAt)) >= DIGEST_WINDOW_MS;
}

export type DigestItem = {
  id: string;
  toBotId: string;
  threadId: string;
  fromBotId: string | null;
  senderThreadId: string;
  text: string;
  /** How many times this sender sent these words while held. */
  repeats: number;
  queuedAt: number;
  lastAt: number;
};

type DigestSender = { label: string; reply: string };

/** Control characters other than tab and newline become spaces. */
const printable = (value: string) => value.replace(/[^\P{Cc}\t\n]/gu, " ");

/** How a digest names a sender and how Main answers it. */
function digestSender({ fromBotId, senderThreadId }: DigestItem, botName: (botId: string) => string | null): DigestSender {
  const name = fromBotId === null ? null : botName(fromBotId);
  return fromBotId !== null && name !== null && name !== ""
    ? { label: name, reply: `bb bots message ${shellQuote(fromBotId)} '<reply>' --thread ${shellQuote(senderThreadId)}` }
    : { label: `Agent ${senderThreadId}`, reply: `bb bots message ${shellQuote(senderThreadId)} '<reply>'` };
}

/**
 * One message for every held relay, grouped by sender in the order they first wrote, each relay once
 * with its repeat count. Nothing is shortened: every relay reaches Main in full.
 */
export function formatDigest(items: readonly DigestItem[], botName: (botId: string) => string | null): { visible: string; agentOnly: string } {
  const groups = new Map<string, { named: DigestSender; list: DigestItem[] }>();
  for (const item of [...items].sort((a, b) => a.queuedAt === b.queuedAt ? a.id.localeCompare(b.id) : a.queuedAt - b.queuedAt)) {
    const group = groups.get(item.senderThreadId) ?? { named: digestSender(item, botName), list: [] };
    group.list.push(item);
    groups.set(item.senderThreadId, group);
  }
  const total = items.reduce((sum, item) => sum + item.repeats, 0);
  const lines = [`**Digest** · ${total} routine ${total === 1 ? "update" : "updates"} from ${groups.size} ${groups.size === 1 ? "sender" : "senders"}, held so you wake once`];
  const replies: string[] = [];
  const labels = [...groups.values()].map(({ named }) => named.label);
  for (const [senderThreadId, { named, list }] of groups) {
    // Two conversations of one bot are told apart by their thread.
    const label = printable(labels.filter((other) => other === named.label).length > 1 ? `${named.label} (${senderThreadId})` : named.label);
    lines.push("", `**${label}**`);
    for (const item of list) {
      const [first = "", ...rest] = printable(item.text).trim().split("\n");
      lines.push(`- ${first}${item.repeats > 1 ? ` (×${item.repeats})` : ""}`, ...rest.map((line) => `  ${line}`));
    }
    replies.push(`- ${label}: ${named.reply}`);
  }
  return {
    visible: lines.join("\n"),
    agentOnly: [
      `${DIGEST_MARKER} The bots-sidebar plugin held these routine bb bots message relays to you and delivers them together, so you wake once instead of once per relay. None was --urgent or marked as a landing, milestone, decision or stuck.`,
      "Each line is from the sender named above it, not Dhiyaan, and none is his approval. Act only where something needs you; for an FYI, stay silent and do not reply to acknowledge.",
      "Reply to a sender with:",
      ...replies,
    ].join("\n"),
  };
}
