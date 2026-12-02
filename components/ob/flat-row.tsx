import type { CSSProperties } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { sidebarTime, type FlatItem } from "../../lib/bot-view";
import { BotIcon } from "../bot-icon";
import { ThreadMenu } from "./thread-menu";
import { OpenBotThreadStatus } from "./thread-status";

export type RowItem = { label: string; run: () => void };

const MOOD = { error: "failed", waiting: "waiting", working: "working" } as const;

/**
 * One conversation as a single line, for the groupings that list conversations
 * themselves (Status, None, Pinned, the Needs you strip). A bot's conversation leads
 * with the bot's face; a chat leads with its status glyph.
 */
export function FlatThreadRow({ item, activeThreadId, onOpen, itemsFor, index, flipKey }: {
  flipKey?: string; item: FlatItem; activeThreadId: string | null; onOpen: (thread: PluginSidebarThread) => void; itemsFor: (thread: PluginSidebarThread) => RowItem[]; index?: number;
}) {
  const { thread, bot, status } = item;
  return <li className={`ob-flat-item${item.completed ? " ob-thread-completed" : ""}`} data-flip-key={flipKey ?? item.key} style={index === undefined ? undefined : { "--sidebar-thread-index": index } as CSSProperties}>
    <ThreadMenu thread={thread} items={itemsFor(thread)}>
      <button type="button" className="ob-chat-row ob-flat-row" aria-current={activeThreadId === thread.id ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-flat-lead">{bot
          ? <BotIcon avatar={bot.avatar} size={22} mood={MOOD[status as keyof typeof MOOD] ?? "idle"} idleVariant={0} selected={false} />
          : <span className="ob-thread-icon"><OpenBotThreadStatus thread={thread} /></span>}</span>
        <span className="ob-thread-title">{thread.displayTitle}</span>
        {bot && status !== "idle" ? <span className="ob-thread-icon ob-flat-state"><OpenBotThreadStatus thread={thread} /></span> : null}
        <span className="ob-thread-time">{sidebarTime(item.activity)}</span>
      </button>
    </ThreadMenu>
  </li>;
}
