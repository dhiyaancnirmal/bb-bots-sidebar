// The thread header's Bot button shows the bot's own avatar. BB's header actions take an icon *name*,
// not a React node, so the plugin registers a small pool of named icons, one per thread header on
// screen, and each draws the avatar the header data published for its slot.
import { useLayoutEffect, useSyncExternalStore } from "react";
import type { BotAvatar } from "../lib/appearance";
import { BotIcon } from "./bot-icon";
import { NoBotGlyph, type ThreadBotActionData } from "./thread-bot-picker";

/** Thread headers on screen at once (split panes); a header past the pool falls back to BB's Bot icon. */
export const HEADER_AVATAR_SLOTS = 8;
export const headerAvatarIcon = (slot: number) => `bots-sidebar-header-bot-${slot}`;
export const NO_BOT_HEADER_ICON = "bots-sidebar-header-no-bot";
const HEADER_AVATAR_SIZE = 16;

let avatars: readonly (BotAvatar | null)[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function publish(next: readonly (BotAvatar | null)[]) {
  if (next.length === avatars.length && next.every((avatar, index) => avatar === avatars[index])) return;
  avatars = next;
  for (const listener of listeners) listener();
}

export type ThreadBotHeaderData = ThreadBotActionData & {
  /** The icon name for each header thread's bot; absent when it has no bot or the pool is full. */
  icons: Readonly<Record<string, string>>;
};

/** Bot state for the header action, plus each header's avatar published to its icon slot. */
export function useThreadBotHeaderIcons(threadIds: readonly string[], data: ThreadBotActionData): ThreadBotHeaderData {
  const icons: Record<string, string> = {};
  const next: (BotAvatar | null)[] = [];
  threadIds.slice(0, HEADER_AVATAR_SLOTS).forEach((threadId, slot) => {
    const value = data.entries[threadId];
    const bot = value?.botId ? value.bots.find((entry) => entry.id === value.botId) ?? null : null;
    next.push(bot ? bot.avatar : null);
    if (bot) icons[threadId] = headerAvatarIcon(slot);
  });
  // Before paint, so a header never draws one bot's name next to another bot's face.
  useLayoutEffect(() => { publish(next); });
  return { ...data, icons };
}

function HeaderAvatar({ slot, className }: { slot: number; className?: string }) {
  const avatar = useSyncExternalStore(subscribe, () => avatars[slot] ?? null, () => null);
  return (
    <span className={className} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: HEADER_AVATAR_SIZE, height: HEADER_AVATAR_SIZE }} aria-hidden="true">
      {avatar ? <BotIcon avatar={avatar} size={HEADER_AVATAR_SIZE} /> : null}
    </span>
  );
}

/** Registrations for `app.experimental_icons.register`. */
export const headerIconRegistrations = [
  ...Array.from({ length: HEADER_AVATAR_SLOTS }, (_, slot) => ({
    name: headerAvatarIcon(slot),
    component: ({ className }: { className?: string }) => <HeaderAvatar slot={slot} className={className} />,
  })),
  { name: NO_BOT_HEADER_ICON, component: ({ className }: { className?: string }) => <NoBotGlyph size={HEADER_AVATAR_SIZE} className={className} /> },
];
