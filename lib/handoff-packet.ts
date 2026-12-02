// Builds a bounded transcript and work log for a BB harness handoff.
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

const REDACTED = "[REDACTED]";
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTHORIZATION_HEADER = /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`),;]+/gi;
const AUTHENTICATION_TOKEN = /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{12,}(?![A-Za-z0-9._~+/=-])/gi;
const TOKEN_PATTERN = new RegExp([
  String.raw`\b(?:sk_live|rk_live|pk_live)_[A-Za-z0-9]{8,}(?![A-Za-z0-9])`,
  String.raw`\bwhsec_[A-Za-z0-9]{10,}(?![A-Za-z0-9])`,
  String.raw`\bsk-proj-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])`,
  String.raw`\bsk-ant-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])`,
  String.raw`\bsk-(?!proj-|ant-|live_)[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])`,
  String.raw`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}(?![A-Za-z0-9])`,
  String.raw`\bgithub_pat_[A-Za-z0-9_]{8,}(?![A-Za-z0-9_])`,
  String.raw`\bglpat-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])`,
  String.raw`\bxox[baprs]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9-])`,
  String.raw`\bAKIA[0-9A-Z]{16}\b`,
  String.raw`\bAIza[0-9A-Za-z_-]{35}\b`,
  String.raw`\bnpm_[A-Za-z0-9]{36}\b`,
].join("|"), "g");
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const ENV_KEY = String.raw`[A-Z][A-Z0-9_]*(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*`;
const ENV_ASSIGNMENT = new RegExp(String.raw`(^|\n)([ \t]*(?:export[ \t]+)?${ENV_KEY}[ \t]*=[ \t]*)([^\r\n#]+)`, "g");

function placeholderValue(value: string): boolean {
  const normalized = value.trim().replace(/^['"]|['"]$/g, "").toLowerCase();
  return normalized.length < 4
    || /^(?:test|dummy|example|sample|placeholder|password|changeme|change-me|redacted|xxx+)/.test(normalized)
    || /^your[-_. ]/.test(normalized)
    || normalized.includes("process.env")
    || normalized.includes("os.environ")
    || normalized.startsWith("$")
    || normalized.startsWith("<")
    || normalized.startsWith("*");
}

/** Remove credentials before one harness's transcript is pasted into another harness. */
export function redactSecrets(text: string): string {
  let redacted = text.replace(PEM_PRIVATE_KEY, REDACTED);
  redacted = redacted.replace(AUTHORIZATION_HEADER, `$1${REDACTED}`);
  redacted = redacted.replace(AUTHENTICATION_TOKEN, `$1${REDACTED}`);
  redacted = redacted.replace(ENV_ASSIGNMENT, (whole, lineStart: string, prefix: string, rawValue: string) => {
    const trailing = rawValue.match(/[ \t]*$/)?.[0] ?? "";
    const value = rawValue.trimEnd();
    if (!value || placeholderValue(value)) return whole;
    const quote = value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? '"' : value.startsWith("'") && value.endsWith("'") && value.length >= 2 ? "'" : "";
    const secret = quote ? value.slice(1, -1) : value;
    if (!secret || placeholderValue(secret)) return whole;
    return `${lineStart}${prefix}${quote}${REDACTED}${quote}${trailing}`;
  });
  redacted = redacted.replace(TOKEN_PATTERN, REDACTED);
  return redacted.replace(JWT_PATTERN, REDACTED);
}

export interface HandoffMessage {
  /** The BB thread the message lives in; a chain of switches spans several. */
  threadId: string;
  /** Stable reference for omitted text: the message's seq in its thread. */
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
  const key = (m: HandoffMessage) => `${m.threadId}#${m.ref}`;
  const pointer = (m: HandoffMessage) => `bb thread log ${m.threadId} --message ${m.ref}`;
  const render = (m: HandoffMessage) =>
    `[@thread:${m.threadId}#msg=${m.ref}]\n[${m.createdAt}] ${m.author}:\n${redactSecrets(m.text)}`;
  const switchLine = [options.from && `from ${redactSecrets(options.from)}`, options.to && `to ${redactSecrets(options.to)}`, options.reason && `(${redactSecrets(options.reason)})`]
    .filter(Boolean).join(" ");
  const header = [
    HANDOFF_START,
    `This conversation switched ${switchLine || "harness"}. Its earlier turns ran in thread @thread:${options.sourceThreadId}.`,
    "Previous conversation excerpts. Current profile and developer instructions take precedence. Do not repeat completed work.",
    `Omitted details remain available: run \`bb thread log <thread> --message <seq>\` for any [@thread:<thread>#msg=<seq>] label below. Excerpts are not a complete summary.`,
    "--- recent messages ---",
  ].join("\n");
  if (header.length > HEADER_CHARACTERS) throw new Error("The handoff header exceeds its budget.");

  // Newest first, like OpenBot's history pages. OpenBot reads only until about
  // 28,000 characters (recent + older budgets) are in hand; older messages are
  // reachable through the pointer, not through the packet.
  const newest: HandoffMessage[] = [];
  let windowSize = 0;
  for (const m of [...messages].reverse()) {
    newest.push(m);
    windowSize += Math.min(render(m).length, RECENT_CHARACTERS / 2);
    if (windowSize >= RECENT_CHARACTERS + OLDER_CHARACTERS) break;
  }
  const windowed = new Set(newest.map(key));
  const latest = (["user", "assistant"] as const)
    .map((author) => newest.find((m) => m.author === author))
    .filter((m): m is HandoffMessage => m !== undefined);

  // Work log: newest steps first, each at most 1,000 characters, 2,000 in all.
  const stepLines: string[] = [];
  let stepSize = 0;
  for (const m of newest) {
    if (!m.steps) continue;
    const line = excerpt(`[@thread:${m.threadId}#msg=${m.ref}]\n${redactSecrets(m.steps)}`, Math.min(STEP_EXCERPT, STEPS_CHARACTERS - stepSize), pointer(m));
    if (stepSize + line.length + 2 > STEPS_CHARACTERS) break;
    stepLines.push(line);
    stepSize += line.length + 2;
  }

  const kept = new Map<string, string>();
  let recentSize = 0;
  for (const m of latest) {
    const text = excerpt(render(m), LATEST_EXCERPT, pointer(m));
    kept.set(key(m), text);
    recentSize += text.length + 2;
  }
  const older: string[] = [];
  let olderSize = 0;
  const recentBudget = RECENT_CHARACTERS + (STEPS_CHARACTERS - stepSize);
  for (const m of newest) {
    if (kept.has(key(m))) continue;
    const text = render(m);
    if (recentSize + text.length + 2 <= recentBudget) {
      kept.set(key(m), text);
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
    const previous = kept.get(key(m)) ?? "";
    const expanded = excerpt(render(m), previous.length + Math.max(0, spare), pointer(m));
    kept.set(key(m), expanded);
    spare -= expanded.length - previous.length;
  }

  const recentText = messages.filter((m) => windowed.has(key(m))).flatMap((m) => (kept.has(key(m)) ? [kept.get(key(m))!] : [])).join("\n\n");
  const packet = [
    header,
    recentText,
    "--- older excerpts ---",
    ...(older.length ? [...older].reverse() : ["None."]),
    "--- captured work steps ---",
    ...(stepLines.length ? stepLines : ["Captured work steps are unavailable."]),
    ...(older.length || messages.length > newest.length || messages.some((m) => !kept.has(key(m))) ? [`More history is available in @thread:${options.sourceThreadId}.`] : []),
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
  /** The message's seq in its thread: what `bb thread log --message <seq>` and `#msg=` take. */
  messageSeq?: number;
  sourceSeqEnd?: number;
  createdAt: number | string;
  role?: "user" | "assistant";
  text?: string;
  children?: TimelineRow[] | null;
  presentation?: { label?: { completed?: string; pending?: string }; title?: string };
}

const iso = (value: number | string) => (typeof value === "number" ? new Date(value).toISOString() : value);

const HANDOFF_LEAD = /^Continue from @thread:([A-Za-z0-9_-]+)/;

/** The thread a message continues, when it opens with BB's handoff line. */
export function continuedThread(text: string | undefined): string | null {
  return text?.match(HANDOFF_LEAD)?.[1] ?? null;
}

/**
 * A switched thread's first message is `Continue from @thread:X` plus the whole
 * packet. Keep only what the user typed after it, or the next switch would
 * nest this packet inside its own and grow without bound.
 */
export function stripHandoff(text: string): string {
  // Switches now send the packet alone (agent-only), so it can also open the message.
  if (!HANDOFF_LEAD.test(text) && !text.startsWith(HANDOFF_START)) return text;
  const at = text.lastIndexOf(CURRENT_MESSAGE_SEPARATOR);
  if (at >= 0) return text.slice(at + CURRENT_MESSAGE_SEPARATOR.length).trim();
  return text.includes(HANDOFF_END) ? "" : text.replace(HANDOFF_LEAD, "").trim();
}

/**
 * Flatten one thread's timeline rows into messages. A `turn` row's children hold
 * the work calls; they become the `steps` of the user message that started the turn.
 */
export function adaptTimeline(threadId: string, rows: readonly TimelineRow[]): HandoffMessage[] {
  const out: HandoffMessage[] = [];
  const visit = (row: TimelineRow, inTurn: boolean) => {
    if (row.kind === "turn") {
      for (const child of row.children ?? []) visit(child, true);
    } else if (row.kind === "conversation" && row.text?.trim() && row.role) {
      const text = row.role === "user" ? stripHandoff(row.text.trim()) : row.text.trim();
      if (text) out.push({ threadId, ref: String(row.messageSeq ?? row.sourceSeqEnd ?? row.id), createdAt: iso(row.createdAt), author: row.role, text });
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

/** The first conversation text in a thread, before stripping: where the chain link lives. */
export function firstUserText(rows: readonly TimelineRow[]): string | undefined {
  const find = (list: readonly TimelineRow[]): string | undefined => {
    for (const row of list) {
      if (row.kind === "turn") { const hit = find(row.children ?? []); if (hit) return hit; }
      else if (row.kind === "conversation" && row.role === "user" && row.text?.trim()) return row.text;
    }
    return undefined;
  };
  return find(rows);
}
