import type { CSSProperties } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { sidebarTime, type FlatItem } from "../../lib/bot-view";
import { SidebarBotIcon } from "../sidebar-bot-icon";
import { ThreadMenu } from "./thread-menu";
import { ThreadIdentityTile } from "./thread-identity";
import { StatusBadge, statusLabel, TrailingThreadStatus } from "./thread-status";

export type RowItem = { label: string; run: () => void };

type FlatRowProps = {
  /** Every conversation of each bot, so a bot's face reflects the whole bot and not just the one conversation on this row. */
  botThreads?: ReadonlyMap<string, readonly PluginSidebarThread[]>;
  flipKey?: string; item: FlatItem; activeThreadId: string | null; compact?: boolean; onOpen: (thread: PluginSidebarThread) => void; itemsFor: (thread: PluginSidebarThread) => RowItem[]; index?: number;
};

/** A bot's conversation in a list of conversations: the bot's own row (46px face, name, role, time, status badge) with the conversation as its line. */
function FlatBotRow({ item, activeThreadId, compact, botThreads, onOpen, itemsFor, index, flipKey }: FlatRowProps) {
  const { thread, bot, status } = item;
  if (!bot) return null;
  const active = activeThreadId === thread.id;
  const state = statusLabel(status, thread.isUnread ? 1 : 0);
  return <li className={`ob-flat-item ob-flat-bot${item.completed ? " ob-thread-completed" : ""}`} data-flip-key={flipKey ?? item.key} style={index === undefined ? undefined : { "--sidebar-thread-index": index } as CSSProperties}>
    <div className="agent-row-top">
      <ThreadMenu thread={thread} items={itemsFor(thread)}>
        <button type="button" className={`agent-row${active ? " agent-row-active" : ""}`} aria-current={active ? "page" : undefined}
          aria-label={`${bot.name}${bot.role ? `, ${bot.role}` : ""}. ${thread.displayTitle}${state ? `. ${state}` : ""}`}
          onClick={() => onOpen(thread)}>
          <span className="agent-row-avatar">
            <SidebarBotIcon botId={bot.id} avatar={bot.avatar} threads={botThreads?.get(bot.id) ?? [thread]} idleVariant={0} selected={false} size={compact ? 48 : 46} />
            <StatusBadge status={status} unread={thread.isUnread ? 1 : 0} />
          </span>
          <span className="agent-row-copy">
            <span className="agent-row-heading">
              <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{bot.name}</strong></span>{bot.role ? <span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span> : null}</span>
              <span className="agent-row-time">{sidebarTime(item.activity)}</span>
            </span>
            <span className="agent-row-preview" dir="auto" title={thread.displayTitle}>{thread.displayTitle}</span>
          </span>
        </button>
      </ThreadMenu>
    </div>
  </li>;
}

/**
 * One conversation in the groupings that list conversations themselves (Status, None, Pinned, the Needs you strip).
 * A bot's conversation is the bot's full row. A chat leads with who it belongs to (project tile and harness mark)
 * and ends with its status, which stays out of the way while the conversation is idle.
 */
export function FlatThreadRow(props: FlatRowProps) {
  if (props.item.bot) return <FlatBotRow {...props} />;
  const { item, activeThreadId, onOpen, itemsFor, index, flipKey } = props;
  const { thread } = item;
  return <li className={`ob-flat-item${item.completed ? " ob-thread-completed" : ""}`} data-flip-key={flipKey ?? item.key} style={index === undefined ? undefined : { "--sidebar-thread-index": index } as CSSProperties}>
    <ThreadMenu thread={thread} items={itemsFor(thread)}>
      <button type="button" className="ob-chat-row ob-flat-row" aria-current={activeThreadId === thread.id ? "page" : undefined} onClick={() => onOpen(thread)}>
        <span className="ob-flat-lead"><ThreadIdentityTile thread={thread} /></span>
        <span className="ob-thread-title">{thread.displayTitle}</span>
        <TrailingThreadStatus thread={thread} />
        <span className="ob-thread-time">{sidebarTime(item.activity)}</span>
      </button>
    </ThreadMenu>
  </li>;
}
