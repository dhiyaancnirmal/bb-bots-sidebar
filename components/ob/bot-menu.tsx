// The bot row's menu (Wave 5): one list of items, drawn as the right-click menu and as the row's "…" button.
//
// Items come from contributors, each owning one group. A later wave adds its items by appending one contributor
// to BOT_MENU_CONTRIBUTORS (Wave 3's Pause/Resume goes in the reserved "state" group); nothing else changes.
import { Fragment } from "react";
import type { ReactNode } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, BotSection } from "../../contract";
import type { BotViewRow } from "../../lib/bot-view";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { botPauseActions, everyBotAction, type PauseAction } from "../../lib/pause-view";
import type { PauseState } from "../../contract";

/** Groups in menu order, separated by a line. "state" is reserved for Pause / Resume (Wave 3). */
export const BOT_MENU_GROUPS = ["organize", "open", "conversation", "state", "share", "danger"] as const;
export type BotMenuGroup = typeof BOT_MENU_GROUPS[number];

export type BotMenuChoice = { id: string; label: string; checked: boolean; run: () => void };
export type BotMenuItem = {
  id: string;
  group: BotMenuGroup;
  label: string;
  run?: () => void;
  /** A submenu of choices instead of an action. */
  choices?: BotMenuChoice[];
  danger?: boolean;
  disabled?: boolean;
};

/** What a contributor knows about the row and what it can do. */
export type BotMenuContext = {
  row: BotViewRow;
  sections: readonly BotSection[];
  pinned: boolean;
  /** Wave 3's pause holds, for the "state" group. */
  pause: PauseState;
  actions: {
    pause: (action: PauseAction) => void;
    edit: (bot: BotMetadata, tab?: "setup" | "context" | "projects") => void;
    memory: (bot: BotMetadata) => void;
    delete: (bot: BotMetadata) => void;
    markSeen: (bot: BotMetadata) => void;
    pin: (bot: BotMetadata, pinned: boolean) => void;
    moveToSection: (bot: BotMetadata, sectionId: string | null) => void;
    markRead: (row: BotViewRow) => void;
    markUnread: (thread: PluginSidebarThread) => void;
    branch: (bot: BotMetadata, thread: PluginSidebarThread) => void;
    duplicate: (bot: BotMetadata) => void;
    copy: (text: string) => void;
  };
};
export type BotMenuContributor = (context: BotMenuContext) => BotMenuItem[];

const organize: BotMenuContributor = ({ row, sections, pinned, actions }) => {
  const { bot } = row;
  const items: BotMenuItem[] = [{ id: "pin", group: "organize", label: pinned ? "Unpin bot" : "Pin bot", run: () => actions.pin(bot, !pinned) }];
  if (sections.length > 0) {
    items.push({
      id: "section", group: "organize", label: "Move to section",
      choices: [{ id: "", label: "Main", checked: bot.sectionId === null, run: () => actions.moveToSection(bot, null) },
        ...sections.map((section) => ({ id: section.id, label: section.name, checked: bot.sectionId === section.id, run: () => actions.moveToSection(bot, section.id) }))],
    });
  }
  if (row.unread > 0) items.push({ id: "read", group: "organize", label: "Mark as read", run: () => actions.markRead(row) });
  else if (row.primary) { const primary = row.primary; items.push({ id: "unread", group: "organize", label: "Mark as unread", run: () => actions.markUnread(primary) }); }
  if (row.markable) items.push({ id: "seen", group: "organize", label: "Mark seen", run: () => actions.markSeen(bot) });
  return items;
};
const open: BotMenuContributor = ({ row: { bot }, actions }) => [
  { id: "edit", group: "open", label: "Edit bot…", run: () => actions.edit(bot) },
  { id: "memory", group: "open", label: "Memory & journal…", run: () => actions.memory(bot) },
  { id: "projects", group: "open", label: "Add / manage projects…", run: () => actions.edit(bot, "projects") },
];
const conversation: BotMenuContributor = ({ row: { bot, primary }, actions }) => primary
  ? [{ id: "branch", group: "conversation", label: "Branch conversation", run: () => actions.branch(bot, primary) }] : [];
/** Wave 3: Pause / Resume bot and routines, plus the global hold. A hold set elsewhere shows as a disabled, explained entry. */
const state: BotMenuContributor = ({ row: { bot }, pause, actions }) => {
  const toItem = (action: PauseAction): BotMenuItem => ({ id: `pause-${action.key}`, group: "state", label: action.label, disabled: action.disabled === true, run: () => actions.pause(action) });
  return [...botPauseActions(pause, bot.id, bot.sectionId).map(toItem), toItem(everyBotAction(pause))];
};
const share: BotMenuContributor = ({ row: { bot, primary }, actions }) => [
  { id: "copy-id", group: "share", label: "Copy bot ID", run: () => actions.copy(bot.id) },
  ...(primary ? [{ id: "copy-conversation-id", group: "share" as const, label: "Copy conversation ID", run: () => actions.copy(primary.id) }] : []),
  { id: "duplicate", group: "share", label: "Duplicate bot", run: () => actions.duplicate(bot) },
];
const danger: BotMenuContributor = ({ row: { bot }, actions }) => [{ id: "delete", group: "danger", label: "Delete bot…", danger: true, run: () => actions.delete(bot) }];

/** Append a contributor here to add items; its group decides where they sit. */
export const BOT_MENU_CONTRIBUTORS: readonly BotMenuContributor[] = [organize, open, conversation, state, share, danger];

/** Every item for one row, grouped in BOT_MENU_GROUPS order; contributors keep their own order within a group. */
export function botMenuItems(context: BotMenuContext, contributors: readonly BotMenuContributor[] = BOT_MENU_CONTRIBUTORS): BotMenuItem[][] {
  const items = contributors.flatMap((contribute) => contribute(context));
  return BOT_MENU_GROUPS.map((group) => items.filter((item) => item.group === group)).filter((group) => group.length > 0);
}

/** The menu parts both Radix menus share; the right-click and "…" menus draw the same items. */
type Primitives = Pick<typeof DropdownMenu, "Separator" | "Sub" | "SubTrigger" | "Portal" | "SubContent" | "CheckboxItem" | "Item">;
function MenuItems({ groups, primitives: P }: { groups: BotMenuItem[][]; primitives: Primitives }) {
  const portalScope = usePortalScopeProps();
  return <>{groups.map((group, index) => <Fragment key={group.at(0)?.group}>
    {index > 0 ? <P.Separator className="ob-menu-separator" /> : null}
    {group.map((item) => item.choices
      ? <P.Sub key={item.id}>
        <P.SubTrigger className="ob-menu-item ob-menu-sub-trigger" disabled={item.disabled}>{item.label}<span className="ob-menu-sub-caret" aria-hidden="true">›</span></P.SubTrigger>
        <P.Portal><P.SubContent {...portalScope} className="ob-menu" sideOffset={4} collisionPadding={8}>
          {item.choices.map((choice) => <P.CheckboxItem key={choice.id === "" ? "main" : choice.id} className="ob-menu-item ob-menu-check" checked={choice.checked} onSelect={choice.run}>
            <span className="ob-menu-check-mark" aria-hidden="true">{choice.checked ? "✓" : ""}</span>{choice.label}
          </P.CheckboxItem>)}
        </P.SubContent></P.Portal>
      </P.Sub>
      : <P.Item key={item.id} className={`ob-menu-item${item.danger === true ? " ob-menu-item-danger" : ""}`} disabled={item.disabled} onSelect={item.run}>{item.label}</P.Item>)}
  </Fragment>)}</>;
}

/** The row's right-click menu. */
export function BotContextMenu({ groups, label, children }: { groups: BotMenuItem[][]; label: string; children: ReactNode }) {
  const portalScope = usePortalScopeProps();
  return <ContextMenu.Root>
    <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content {...portalScope} className="ob-menu" aria-label={label} collisionPadding={8}>
      <MenuItems groups={groups} primitives={ContextMenu} />
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu.Root>;
}

/** The row's "…" button: the same menu, for keyboards and touch. */
export function BotOverflowMenu({ groups, label, onOpenChange }: { groups: BotMenuItem[][]; label: string; onOpenChange?: (open: boolean) => void }) {
  const portalScope = usePortalScopeProps();
  return <DropdownMenu.Root modal={false} onOpenChange={onOpenChange}>
    <DropdownMenu.Trigger asChild>
      <button type="button" className="agent-row-more" aria-label={label} title="More actions">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="12.5" cy="8" r="1.25" /></svg>
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} className="ob-menu" aria-label={label} align="end" sideOffset={4} collisionPadding={8}>
      <MenuItems groups={groups} primitives={DropdownMenu} />
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
