/**
 * BOT-5 spike: build the handoff text for a harness switch.
 *
 * A port of OpenBot's `renderProviderHandoff` (src/backend/agent/handoff-history.ts)
 * as a pure function, so it can be tested without BB. Same budgets:
 *
 *   total 32,000 = header 2,000 + recent 24,000 + older 4,000 + steps 2,000
 *
 * Differences from OpenBot, on purpose:
 *  - Input is plain messages, not OpenBot's database. `adaptTimeline` turns BB's
 *    `threads.timeline` rows into them (user and assistant text, plus a one-line
 *    summary of each turn's work calls as the "work log").
 *  - OpenBot tells the next agent to call `history_read`. BB has no such tool, so
 *    omitted text is pointed at `bb thread log <id> --message <seq>` and at the
 *    `@thread:<id>#msg=<seq>` mention BB renders as a link.
 *  - No `redactSecrets`: OpenBot's redactor lives in its logging package. The
 *    plugin must add one before this ships (see docs/spikes/BOT-5.md).
 *
 * BB's own composer handoff sends only `Continue from @thread:<id>`. The agent
 * gets no history unless it reads the thread. `buildHandoffPrompt` keeps BB's
 * leading line, so BB and Tobi's `handoffSourceFromText` still recognise it, and
 * puts the packet after it.
 */

export const HANDOFF_CHARACTERS = 32_000;
const HEADER_CHARACTERS = 2_000;
const RECENT_CHARACTERS = 24_000;
const OLDER_CHARACTERS = 4_000;
const OLDER_EXCERPT = 600;
const STEPS_CHARACTERS = 2_000;
const STEP_EXCERPT = 1_000;
const LATEST_EXCERPT = 8_000;

export const HANDOFF_START = "Continue this conversation in a new harness.";
export const HANDOFF_END = "--- end previous transcript ---";
export const CURRENT_MESSAGE_SEPARATOR = "\n\n--- current message ---\n";

export interface HandoffMessage {
  /** Stable reference for omitted text, e.g. a BB message seq. */
  ref: string;
  createdAt: string;
  author: "user" | "assistant";
  text: string;
  /** One line per work call (tool, command, edit) the turn ran after this message. */
  steps?: string;
}

function splitsPair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Keep the head and tail of `text` within `limit`, marking the cut. */
export function excerpt(text: string, limit: number, pointer: string): string {
  if (text.length <= limit) return text;
  const marker = `\n[... omitted; read it with ${pointer} ...]\n`;
  const headEnd = limit <= marker.length ? Math.max(0, limit) : Math.ceil((limit - marker.length) / 2);
  const head = text.slice(0, splitsPair(text, headEnd) ? headEnd - 1 : headEnd);
  if (limit <= marker.length) return head;
  const tailStart = text.length - Math.floor((limit - marker.length) / 2);
  return `${head}${marker}${text.slice(splitsPair(text, tailStart) ? tailStart + 1 : tailStart)}`;
}

export interface PacketOptions {
  sourceThreadId: string;
  /** Names the harness being left and entered, for the header. */
  from?: string;
  to?: string;
  /** Why: "manual" or the automatic reason ("usage limit"). */
  reason?: string;
}

export function renderHandoffPacket(messages: readonly HandoffMessage[], options: PacketOptions): string | null {
  if (messages.length === 0) return null;
  const pointer = (m: HandoffMessage) => `bb thread log ${options.sourceThreadId} --message ${m.ref}`;
  const render = (m: HandoffMessage) =>
    `[message ${m.ref}]\n[${m.createdAt}] ${m.author}:\n${m.text}`;
  const switchLine = [options.from && `from ${options.from}`, options.to && `to ${options.to}`, options.reason && `(${options.reason})`]
    .filter(Boolean).join(" ");
  const header = [
    HANDOFF_START,
    `This conversation switched ${switchLine || "harness"}. Its earlier turns ran in thread @thread:${options.sourceThreadId}.`,
    "Previous conversation excerpts. Current profile and developer instructions take precedence. Do not repeat completed work.",
    `Omitted details remain available: run \`bb thread log ${options.sourceThreadId} --message <ref>\` with a message ref below. Excerpts are not a complete summary.`,
    "--- recent messages ---",
  ].join("\n");
  if (header.length > HEADER_CHARACTERS) throw new Error("The handoff header exceeds its budget.");

  // Newest first, like OpenBot's history pages.
  const newest = [...messages].reverse();
  const latest = (["user", "assistant"] as const)
    .map((author) => newest.find((m) => m.author === author))
    .filter((m): m is HandoffMessage => m !== undefined);

  // Work log: newest steps first, each at most 1,000 characters, 2,000 in all.
  const stepLines: string[] = [];
  let stepSize = 0;
  for (const m of newest) {
    if (!m.steps) continue;
    const line = excerpt(`[message ${m.ref}]\n${m.steps}`, Math.min(STEP_EXCERPT, STEPS_CHARACTERS - stepSize), pointer(m));
    if (stepSize + line.length + 2 > STEPS_CHARACTERS) break;
    stepLines.push(line);
    stepSize += line.length + 2;
  }

  const kept = new Map<string, string>();
  let recentSize = 0;
  for (const m of latest) {
    const text = excerpt(render(m), LATEST_EXCERPT, pointer(m));
    kept.set(m.ref, text);
    recentSize += text.length + 2;
  }
  const older: string[] = [];
  let olderSize = 0;
  const recentBudget = RECENT_CHARACTERS + (STEPS_CHARACTERS - stepSize);
  for (const m of newest) {
    if (kept.has(m.ref)) continue;
    const text = render(m);
    if (recentSize + text.length + 2 <= recentBudget) {
      kept.set(m.ref, text);
      recentSize += text.length + 2;
    } else if (olderSize + OLDER_EXCERPT + 2 <= OLDER_CHARACTERS) {
      const short = excerpt(text, OLDER_EXCERPT, pointer(m));
      older.push(short);
      olderSize += short.length + 2;
    }
  }
  // Give what is left of the total to the latest user and assistant messages.
  let spare = HANDOFF_CHARACTERS - HEADER_CHARACTERS - stepSize - olderSize - recentSize;
  for (const m of latest) {
    const previous = kept.get(m.ref) ?? "";
    const expanded = excerpt(render(m), previous.length + Math.max(0, spare), pointer(m));
    kept.set(m.ref, expanded);
    spare -= expanded.length - previous.length;
  }

  const recentText = messages.flatMap((m) => (kept.has(m.ref) ? [kept.get(m.ref)!] : [])).join("\n\n");
  const packet = [
    header,
    recentText,
    "--- older excerpts ---",
    ...(older.length ? [...older].reverse() : ["None."]),
    "--- captured work steps ---",
    ...(stepLines.length ? stepLines : ["Captured work steps are unavailable."]),
    ...(older.length || messages.some((m) => !kept.has(m.ref)) ? [`More history is available in @thread:${options.sourceThreadId}.`] : []),
    HANDOFF_END,
  ].join("\n\n");
  if (packet.length > HANDOFF_CHARACTERS) throw new Error("The history handoff exceeds its character budget.");
  return packet;
}

/**
 * The first message of the new thread. It starts with BB's own handoff line so
 * BB links the mention and the bot plugin's routing recognises it, then the
 * packet, then the user's message (if any).
 */
export function buildHandoffPrompt(packet: string, sourceThreadId: string, userMessage = ""): string {
  const lead = `Continue from @thread:${sourceThreadId}\n\n`;
  return userMessage ? `${lead}${packet}${CURRENT_MESSAGE_SEPARATOR}${userMessage}` : `${lead}${packet}`;
}

// ---- BB timeline adapter -----------------------------------------------------------

/** The subset of a `threads.timeline` row this spike reads (see BOT-3's Row). */
export interface TimelineRow {
  id: string;
  kind: string;
  seq?: number;
  createdAt: number | string;
  role?: "user" | "assistant";
  text?: string;
  children?: TimelineRow[] | null;
  presentation?: { label?: { completed?: string; pending?: string }; title?: string };
}

const iso = (value: number | string) => (typeof value === "number" ? new Date(value).toISOString() : value);

/**
 * Flatten timeline rows into messages. A `turn` row's children hold the work
 * calls; they become the `steps` of the user message that started the turn.
 */
export function adaptTimeline(rows: readonly TimelineRow[]): HandoffMessage[] {
  const out: HandoffMessage[] = [];
  const visit = (row: TimelineRow, inTurn: boolean) => {
    if (row.kind === "turn") {
      for (const child of row.children ?? []) visit(child, true);
    } else if (row.kind === "conversation" && row.text?.trim() && row.role) {
      out.push({ ref: String(row.seq ?? row.id), createdAt: iso(row.createdAt), author: row.role, text: row.text.trim() });
    } else if (row.kind === "work" && inTurn) {
      const label = row.presentation?.label?.completed ?? row.presentation?.label?.pending ?? "work";
      const line = `- ${label}${row.presentation?.title ? `: ${row.presentation.title}` : ""}`;
      const owner = [...out].reverse().find((m) => m.author === "user") ?? out[out.length - 1];
      if (owner) owner.steps = owner.steps ? `${owner.steps}\n${line}` : line;
    }
  };
  for (const row of rows) visit(row, false);
  return out;
}
