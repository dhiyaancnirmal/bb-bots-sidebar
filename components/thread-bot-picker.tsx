import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_DetailRow as DetailRow, experimental_InfoSection as InfoSection, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadInfoProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract, ThreadBot, ThreadBotPrompt } from "../contract";
import { BotIcon } from "./bot-icon";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger } from "./ui/select";
import { cn } from "../lib/utils";
import { HarnessSwitch } from "./harness-switch";

export const NO_BOT_THREAD_CHOICE = "__no_bot__";
export const BOTS_CHANGED = "project-bots-changed";

/** Which bot a thread belongs to, kept live across bot and binding changes. */
export function useThreadBot(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [value, setValue] = useState<ThreadBot | null>(null);
  const [pending, setPending] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const current = ++sequence.current;
    return rpc.call("thread_bot", { threadId }).then(
      (result) => { if (current === sequence.current) setValue(result); },
      () => { /* Keep the last known bot; the sidebar reports real failures. */ },
    );
  }, [rpc, threadId]);
  useEffect(() => { setValue(null); void refresh(); return () => { sequence.current++; }; }, [refresh]);
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previous.current !== "connected") void refresh();
    previous.current = connection;
  }, [connection, refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  const choose = useCallback(async (botId: string | null) => {
    setPending(true);
    try {
      const result = await rpc.call("conversation_set_bot", { threadId, botId });
      await refresh();
      if (result.threadIds.length) {
        const name = botId ? value?.bots.find((bot) => bot.id === botId)?.name ?? "bot" : null;
        const extra = result.threadIds.length > 1 ? ` with ${result.threadIds.length - 1} child conversation${result.threadIds.length === 2 ? "" : "s"}` : "";
        toast.success(name ? `Moved to ${name}${extra}` : `Removed from bot${extra}`);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }, [rpc, threadId, refresh, value]);
  return { value, pending, choose };
}

export function NoBotGlyph({ size, className }: { size: number; className?: string }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className={cn("shrink-0 opacity-60", className)}><rect x="4" y="6" width="12" height="10" rx="3" strokeDasharray="2.2 2" /><path d="M10 6V3.5" /></svg>;
}

function ThreadBotSelect({ threadId, variant, compact = false }: { threadId: string; variant: "header" | "info"; compact?: boolean }) {
  const { value, pending, choose } = useThreadBot(threadId);
  if (!value) return null;
  const current = value.bots.find((bot) => bot.id === value.botId) ?? null;
  const size = variant === "header" ? 16 : 14;
  const label = current ? current.name : "No bot";
  const visible = value.bots.filter((bot) => !bot.hidden || bot.id === value.botId);
  const hidden = value.bots.filter((bot) => bot.hidden && bot.id !== value.botId);
  const item = (bot: ThreadBot["bots"][number]) => (
    <SelectItem key={bot.id} value={bot.id} className="text-xs">
      <span className="flex min-w-0 items-center gap-2"><BotIcon avatar={bot.avatar} size={16} /><span className="truncate">{bot.name}</span>{bot.role ? <><span className="sr-only">, </span><span className="truncate text-muted-foreground">{bot.role}</span></> : null}</span>
    </SelectItem>
  );
  return (
    <Select value={value.botId ?? NO_BOT_THREAD_CHOICE} disabled={pending} onValueChange={(next) => { void choose(next === NO_BOT_THREAD_CHOICE ? null : next); }}>
      <SelectTrigger
        aria-label={current ? `Bot: ${current.name}. Change bot` : "No bot. Assign to a bot"}
        title={current ? `${current.name}${value.explicit ? "" : " (inherited from the parent conversation)"}` : value.detached ? "Removed from its bot" : "Not assigned to a bot"}
        className={cn(
          "thread-bot-trigger w-auto min-w-0 max-w-[min(14rem,100%)] gap-1.5 border-0 bg-transparent shadow-none focus:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-ring [&>svg:last-child]:size-3.5",
          variant === "header" ? "h-7 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground" : "h-auto min-h-0 rounded-sm p-0 text-sm text-foreground hover:underline hover:underline-offset-2",
          !current && "text-muted-foreground",
        )}
      >
        {/* A div: the trigger line-clamps direct span children, which breaks flex. */}
        <div className="flex min-w-0 items-center gap-1.5">
          {current ? <BotIcon avatar={current.avatar} size={size} label={current.name} /> : <NoBotGlyph size={size} />}
          {compact ? null : <div className="truncate">{label}</div>}
        </div>
      </SelectTrigger>
      <SelectContent align={variant === "header" ? "end" : "start"} className="min-w-[12rem]">
        <SelectItem value={NO_BOT_THREAD_CHOICE} className="text-xs"><span className="flex items-center gap-2 text-muted-foreground"><NoBotGlyph size={16} />No bot</span></SelectItem>
        {visible.length ? <SelectSeparator /> : null}
        {visible.map(item)}
        {hidden.length ? <><SelectSeparator /><div className="px-2 py-1 text-[10px] uppercase tracking-wide text-muted-foreground">Hidden</div>{hidden.map(item)}</> : null}
      </SelectContent>
    </Select>
  );
}

export type ThreadBotActionData = {
  entries: Readonly<Record<string, ThreadBot | null>>;
  pending: ReadonlySet<string>;
  choose(threadId: string, botId: string | null): Promise<void>;
};

/** Batched bot state for BB's thread-action registrations. */
export function useThreadBotActionData(threadIds: readonly string[]): ThreadBotActionData {
  const rpc = useRpc<typeof rpcContract>();
  const [entries, setEntries] = useState<Readonly<Record<string, ThreadBot | null>>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshIndex, setRefreshIndex] = useState(0);
  const sequence = useRef(0);
  const idsKey = threadIds.join("\0");
  const refresh = useCallback(() => setRefreshIndex((index) => index + 1), []);
  useEffect(() => {
    const request = ++sequence.current;
    const ids = idsKey ? idsKey.split("\0") : [];
    if (!ids.length) { setEntries({}); return; }
    void Promise.all(ids.map(async (threadId) => {
      try { return [threadId, await rpc.call("thread_bot", { threadId })] as const; }
      catch { return [threadId, null] as const; }
    })).then((rows) => {
      if (request !== sequence.current) return;
      setEntries((current) => {
        const next = { ...current };
        for (const [threadId, value] of rows) {
          if (value) next[threadId] = value;
          else delete next[threadId];
        }
        for (const id of Object.keys(next)) if (!ids.includes(id)) delete next[id];
        return next;
      });
    });
  }, [rpc, idsKey, refreshIndex]);
  useEffect(() => () => { sequence.current++; }, []);
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previous.current !== "connected") refresh();
    previous.current = connection;
  }, [connection, refresh]);
  useRealtime(BOTS_CHANGED, refresh);
  const choose = useCallback(async (threadId: string, botId: string | null) => {
    setPending((current) => new Set([...current, threadId]));
    try {
      const name = botId ? entries[threadId]?.bots.find((bot) => bot.id === botId)?.name ?? "bot" : null;
      const result = await rpc.call("conversation_set_bot", { threadId, botId });
      setEntries((current) => {
        const value = current[threadId];
        if (!value) return current;
        return { ...current, [threadId]: { ...value, botId, explicit: Boolean(botId), detached: !botId } };
      });
      if (result.threadIds.length) {
        const extra = result.threadIds.length > 1 ? ` with ${result.threadIds.length - 1} child conversation${result.threadIds.length === 2 ? "" : "s"}` : "";
        toast.success(name ? `Moved to ${name}${extra}` : `Removed from bot${extra}`);
      }
      refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(threadId);
        return next;
      });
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
  return <DetailRow label="Bot" icon="Bot"><div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><ThreadBotSelect threadId={threadId} variant="info" /><HarnessSwitch key={threadId} threadId={threadId} compact /></div></DetailRow>;
}

/** What the thread's bot adds to the agent's system prompt, kept live like the picker. */
function useThreadBotPrompt(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [value, setValue] = useState<ThreadBotPrompt | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    const current = ++sequence.current;
    return rpc.call("thread_bot_prompt", { threadId }).then(
      (result) => { if (current === sequence.current) setValue(result); },
      () => { /* Keep the last known prompt. */ },
    );
  }, [rpc, threadId]);
  useEffect(() => { setValue(null); void refresh(); return () => { sequence.current++; }; }, [refresh]);
  useRealtime(BOTS_CHANGED, () => { void refresh(); });
  return value;
}

function PromptBlock({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="bot-prompt-block">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 rounded-sm py-1 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-ring">
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" className={cn("shrink-0 transition-transform", open && "rotate-90")}><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="text-foreground">{title}</span>
        <span className="tabular-nums">{text.length.toLocaleString()} chars</span>
      </button>
      {open ? <pre className="mb-1 ml-[18px] max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-relaxed text-foreground">{text}</pre> : null}
    </div>
  );
}

/** Thread Info tab: the system-prompt additions from the thread's bot, each block folded. */
export function ThreadBotPromptSection({ threadId }: ExperimentalThreadInfoProps) {
  const value = useThreadBotPrompt(threadId);
  if (!value?.botId) return null;
  return (
    <InfoSection label="Bot prompt">
      <div className="flex flex-col">
        {value.sections.map((section) => <PromptBlock key={section.id} title={section.title} text={section.text} />)}
        {value.agentOf ? <p className="min-w-0 break-words text-xs text-muted-foreground">Agent of {value.agentOf}. It can read {value.agentOf}’s skills, and gets none of its instructions or memory.</p> : null}
        <p className="mt-1 min-w-0 break-words text-[11px] text-muted-foreground">Tools: {value.tools.join(", ")}{value.skills.length ? ` · Skill: ${value.skills.join(", ")}` : ""}</p>
      </div>
    </InfoSection>
  );
}
