import * as ContextMenu from "@radix-ui/react-context-menu";
import type { BotMetadata } from "../../contract";
import { countsLabel, hasRed, sidebarTime, type BotViewRow } from "../../lib/bot-view";
import type { NeedsBotItem } from "../../lib/bot-view-groups";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { BotIcon } from "../bot-icon";
import type { RowItem } from "./flat-row";

const KINDS = [["decide", "decision"], ["stuck", "stuck"], ["questions", "question"], ["done", "done"]] as const;
const TITLES: Record<(typeof KINDS)[number][1], [string, string]> = { decision: ["decision needed", "decisions needed"], stuck: ["stuck", "stuck"], question: ["question", "questions"], done: ["done", "done"] };

/**
 * A bot's non-zero counts, each a small marker with its number: red (stuck), orange
 * (questions), green (done). The row's accessible name reads them out; each marker's
 * tooltip names it, so the colour is never the only cue.
 */
export function CountMarkers({ counts }: { counts: BotViewRow["counts"] }) {
  const shown = KINDS.flatMap(([key, kind]) => { const count = counts[key] ?? 0; return count > 0 ? [{ key, kind, count }] : []; });
  if (!shown.length) return null;
  return <span className="ob-counts" aria-hidden="true">
    {shown.map(({ key, kind, count }) => <span key={key} className="ob-count" data-kind={kind} title={`${count} ${TITLES[kind][count === 1 ? 0 : 1]}`}><i className="ob-count-dot" />{count > 99 ? "99+" : count}</span>)}
  </span>;
}

/** Where a bot in the strip opens: its conversation for red, else its newest question, else its conversation. */
export function stripTarget(row: BotViewRow) {
  if (!hasRed(row.counts) && row.asking.length) return row.asking[0]!;
  return row.primary;
}

/** "Mark seen" clears the bot's greens and reds from its row; reviewed items stay in the Chief's queue. */
export function markSeenItems(row: BotViewRow, onMarkSeen: (bot: BotMetadata) => void): RowItem[] {
  return row.markable ? [{ label: "Mark seen", run: () => onMarkSeen(row.bot) }] : [];
}

/** A bot in the Needs you strip: one line like the conversations around it, with its counts. */
export function NeedsBotRow({ item, flipKey, current, onOpen, onMarkSeen }: {
  item: NeedsBotItem; flipKey: string; current: boolean; onOpen: (row: BotViewRow) => void; onMarkSeen: (bot: BotMetadata) => void;
}) {
  const portalScope = usePortalScopeProps();
  const { row } = item;
  const label = countsLabel(row.counts);
  const menu = markSeenItems(row, onMarkSeen);
  const button = <button type="button" className="ob-chat-row ob-flat-row ob-needs-bot" aria-current={current ? "page" : undefined} aria-label={`${row.bot.name}. ${label}`} onClick={() => onOpen(row)}>
    <span className="ob-flat-lead"><BotIcon avatar={row.bot.avatar} size={22} mood={hasRed(row.counts) ? "failed" : row.counts.questions ? "waiting" : "idle"} idleVariant={0} selected={false} /></span>
    <span className="ob-thread-title" dir="auto" title={row.bot.name}>{row.bot.name}</span>
    <span className="ob-needs-bot-end"><CountMarkers counts={row.counts} /><span className="ob-thread-time">{sidebarTime(item.activity)}</span></span>
  </button>;
  return <li className="ob-flat-item" data-flip-key={flipKey}>
    {menu.length ? <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{button}</ContextMenu.Trigger>
      <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={`${row.bot.name} actions`}>
        {menu.map((entry) => <ContextMenu.Item key={entry.label} className="ob-menu-item" onSelect={entry.run}>{entry.label}</ContextMenu.Item>)}
      </ContextMenu.Content></ContextMenu.Portal>
    </ContextMenu.Root> : button}
  </li>;
}
