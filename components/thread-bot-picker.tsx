import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_DetailRow as DetailRow, experimental_InfoSection as InfoSection, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadInfoProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract, ThreadBot } from "../contract";
import { BotIcon } from "./bot-icon";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger } from "./ui/select";
import { cn, errorText } from "../lib/utils";
import { liveValue, useBotsChanged, useLive } from "../hooks/use-live";
import { HarnessSwitch } from "./harness-switch";

export const NO_BOT_THREAD_CHOICE = "__no_bot__";

/** The thread's bot first among the shown bots; hidden bots last, unless one is the thread's. */
export function botChoices(value: ThreadBot) {
  const listed = (bot: ThreadBot["bots"][number]) => !bot.hidden || bot.id === value.botId;
  return { visible: value.bots.filter(listed), hidden: value.bots.filter((bot) => !listed(bot)) };
}

function toastMoved(threadIds: readonly string[], name: string | null) {
  if (threadIds.length === 0) return;
  const extra = threadIds.length > 1 ? ` with ${threadIds.length - 1} child conversation${threadIds.length === 2 ? "" : "s"}` : "";
  toast.success(name !== null && name !== "" ? `Moved to ${name}${extra}` : `Removed from bot${extra}`);
}

const NoBotGlyph = ({ size }: { size: number }) =>
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="shrink-0 opacity-60"><rect x="4" y="6" width="12" height="10" rx="3" strokeDasharray="2.2 2" /><path d="M10 6V3.5" /></svg>;

/** The Info tab's bot picker, kept live across bot and binding changes. A failed read keeps the last known bot. */
function ThreadBotSelect({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const { live, refresh } = useLive(useCallback(() => rpc.call("thread_bot", { threadId }), [rpc, threadId]));
  const [pending, setPending] = useState(false);
  const value = liveValue(live);
  if (!value) return null;
  const choose = async (botId: string | null) => {
    setPending(true);
    try {
      const result = await rpc.call("conversation_set_bot", { threadId, botId });
      await refresh();
      toastMoved(result.threadIds, botId !== null ? value.bots.find((bot) => bot.id === botId)?.name ?? "bot" : null);
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setPending(false);
    }
  };
  const current = value.bots.find((bot) => bot.id === value.botId) ?? null;
  const { visible, hidden } = botChoices(value);
  const item = (bot: ThreadBot["bots"][number]) => <SelectItem key={bot.id} value={bot.id} className="text-xs">
    <span className="flex min-w-0 items-center gap-2"><BotIcon avatar={bot.avatar} size={16} /><span className="truncate">{bot.name}</span>{bot.role !== "" ? <><span className="sr-only">, </span><span className="truncate text-muted-foreground">{bot.role}</span></> : null}</span>
  </SelectItem>;
  return <Select value={value.botId ?? NO_BOT_THREAD_CHOICE} disabled={pending} onValueChange={(next) => { void choose(next === NO_BOT_THREAD_CHOICE ? null : next); }}>
    <SelectTrigger aria-label={current ? `Bot: ${current.name}. Change bot` : "No bot. Assign to a bot"}
      title={current ? `${current.name}${value.explicit ? "" : " (inherited from the parent conversation)"}` : value.detached ? "Removed from its bot" : "Not assigned to a bot"}
      className={cn("thread-bot-trigger w-auto max-w-[14rem] gap-1.5 border-0 bg-transparent shadow-none focus:ring-0 focus-visible:ring-1 [&>svg:last-child]:size-3.5", "h-auto min-h-0 rounded-sm p-0 text-sm text-foreground hover:underline hover:underline-offset-2", !current && "text-muted-foreground")}>
      {/* A div: the trigger line-clamps direct span children, which breaks flex. */}
      <div className="flex min-w-0 items-center gap-1.5">
        {current ? <BotIcon avatar={current.avatar} size={14} label={current.name} /> : <NoBotGlyph size={14} />}
        <div className="truncate">{current ? current.name : "No bot"}</div>
      </div>
    </SelectTrigger>
    <SelectContent align="start" className="min-w-[12rem]">
      <SelectItem value={NO_BOT_THREAD_CHOICE} className="text-xs"><span className="flex items-center gap-2 text-muted-foreground"><NoBotGlyph size={16} />No bot</span></SelectItem>
      {visible.length > 0 ? <SelectSeparator /> : null}
      {visible.map(item)}
      {hidden.length > 0 ? <><SelectSeparator /><div className="px-2 py-1 text-[10px] uppercase tracking-wide text-muted-foreground">Hidden</div>{hidden.map(item)}</> : null}
    </SelectContent>
  </Select>;
}

export type ThreadBotActionData = {
  /** Missing until the thread's first read lands. */
  entries: Readonly<Partial<Record<string, ThreadBot>>>;
  pending: ReadonlySet<string>;
  choose(threadId: string, botId: string | null): Promise<void>;
};

/** Batched bot state for BB's thread-action registrations. A thread whose read fails drops out until the next read. */
export function useThreadBotActionData(threadIds: readonly string[]): ThreadBotActionData {
  const rpc = useRpc<typeof rpcContract>();
  const [entries, setEntries] = useState<Readonly<Partial<Record<string, ThreadBot>>>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshIndex, setRefreshIndex] = useState(0);
  const sequence = useRef(0);
  const idsKey = threadIds.join("\0");
  const refresh = useCallback(() => setRefreshIndex((index) => index + 1), []);
  useEffect(() => {
    const request = ++sequence.current;
    const ids = idsKey !== "" ? idsKey.split("\0") : [];
    if (ids.length === 0) { setEntries({}); return; }
    void Promise.all(ids.map((threadId) => rpc.call("thread_bot", { threadId }).then((value) => [threadId, value] as const, () => [threadId, null] as const))).then((rows) => {
      if (request !== sequence.current) return;
      setEntries((current) => {
        const next = Object.fromEntries(Object.entries(current).filter(([id]) => ids.includes(id)));
        for (const [threadId, value] of rows) {
          if (value) next[threadId] = value;
          else Reflect.deleteProperty(next, threadId);
        }
        return next;
      });
    });
  }, [rpc, idsKey, refreshIndex]);
  useEffect(() => () => { sequence.current++; }, []);
  useBotsChanged(refresh);
  const choose = useCallback(async (threadId: string, botId: string | null) => {
    setPending((current) => new Set([...current, threadId]));
    try {
      const name = botId !== null ? entries[threadId]?.bots.find((bot) => bot.id === botId)?.name ?? "bot" : null;
      const result = await rpc.call("conversation_set_bot", { threadId, botId });
      setEntries((current) => {
        const value = current[threadId];
        return value ? { ...current, [threadId]: { ...value, botId, explicit: botId !== null, detached: botId === null } } : current;
      });
      toastMoved(result.threadIds, name);
      refresh();
    } catch (cause) {
      toast.error(errorText(cause));
      throw cause;
    } finally {
      setPending((current) => new Set([...current].filter((id) => id !== threadId)));
    }
  }, [rpc, entries, refresh]);
  return { entries, pending, choose };
}

/** Select the thread surface's Info tab when BB exposes it in the side panel. */
export function openThreadInfoPanel(panel: { getTabs(): { tabs: readonly { key: string; detail: { kind: string } }[] }; selectTab(key: string): boolean }) {
  const info = panel.getTabs().tabs.find((tab) => tab.detail.kind === "info");
  return info ? panel.selectTab(info.key) : false;
}

/** Thread Info tab: the bot beside BB's own Parent row, plus harness handoff controls. */
export function ThreadBotInfoRow({ threadId }: ExperimentalThreadInfoProps) {
  return <DetailRow label="Bot" icon="Bot"><div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><ThreadBotSelect threadId={threadId} /><HarnessSwitch key={threadId} threadId={threadId} compact /></div></DetailRow>;
}

function PromptBlock({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false);
  return <div className="bot-prompt-block">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-1.5 rounded-sm py-1 text-left text-xs text-muted-foreground hover:text-foreground">
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" className={cn("shrink-0 transition-transform", open && "rotate-90")}><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      <span className="text-foreground">{title}</span>
      <span className="tabular-nums">{text.length.toLocaleString()} chars</span>
    </button>
    {open ? <pre className="mb-1 ml-[18px] max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-relaxed text-foreground">{text}</pre> : null}
  </div>;
}

/** Thread Info tab: the system-prompt additions from the thread's bot, each block folded, kept live like the picker. */
export function ThreadBotPromptSection({ threadId }: ExperimentalThreadInfoProps) {
  const rpc = useRpc<typeof rpcContract>();
  const value = liveValue(useLive(useCallback(() => rpc.call("thread_bot_prompt", { threadId }), [rpc, threadId]), false).live);
  // Nothing read yet, or the thread has no bot.
  if (value === null) return null;
  if (value.botId === null) return null;
  return <InfoSection label="Bot prompt">
    <div className="flex flex-col">
      {value.sections.map((section) => <PromptBlock key={section.id} title={section.title} text={section.text} />)}
      {value.agentOf !== undefined && value.agentOf !== "" ? <p className="text-xs text-muted-foreground">Agent of {value.agentOf}. It can read {value.agentOf}’s skills, and gets none of its instructions or memory.</p> : null}
      <p className="mt-1 text-[11px] text-muted-foreground">Tools: {value.tools.join(", ")}{value.skills.length > 0 ? ` · Skill: ${value.skills.join(", ")}` : ""}</p>
    </div>
  </InfoSection>;
}
