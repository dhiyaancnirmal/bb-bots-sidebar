/**
 * Handoffs start a fresh top-level thread with no structural link to the thread
 * they continue (no parent or source id), so recognise the two shapes BB uses:
 *
 * - BB's native "Continue in new thread": the first message starts with
 *   `Continue from @thread:<id>` (client-core buildThreadHandoffPromptDraft).
 * - The `handoff` plugin (`bb handoff`): the first message attaches
 *   `handoff-<id>-<timestamps>.md`.
 *
 * Only the leading text is trusted; a mention later in a message is not a handoff.
 */
const NATIVE_PREFIX = /^\s*Continue from @thread:([A-Za-z0-9_-]+)/;
const HANDOFF_FILE = /^handoff-(.+?)-\d{10,}/;

type HandoffBlock = { type: string; text?: string | undefined; path?: string | undefined; name?: string | undefined };

export function handoffSourceFromText(text: string | null | undefined): string | null {
  return NATIVE_PREFIX.exec(text ?? "")?.[1] ?? null;
}

export function handoffSourceThreadId(blocks: readonly HandoffBlock[], originPluginId: string | null | undefined): string | null {
  const firstText = blocks.find((block) => block.type === "text" && (block.text?.trim() ?? "") !== "");
  const native = handoffSourceFromText(firstText?.text);
  if (native !== null || originPluginId !== "handoff") return native;
  for (const block of blocks) {
    const file = block.type === "localFile" ? (block.name ?? block.path ?? "").split("/").pop() ?? "" : "";
    const match = HANDOFF_FILE.exec(file)?.[1];
    if (match !== undefined) return match;
  }
  return null;
}
