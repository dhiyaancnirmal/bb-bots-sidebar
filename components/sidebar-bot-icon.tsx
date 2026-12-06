import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotAvatar } from "../lib/appearance";
import { useIdleExpression } from "../hooks/use-idle-expression";
import { isWorking } from "../lib/conversations";
import { BotIcon } from "./bot-icon";

export function SidebarBotIcon({ botId, avatar, threads, idleVariant, selected, size = 30, paused = false }: {
  size?: number;
  /** A paused bot sleeps: Bloub's asleep face, whatever its threads were doing. */
  paused?: boolean;
  botId: string; avatar: BotAvatar; threads: readonly PluginSidebarThread[]; idleVariant: number; selected: boolean;
}) {
  const current = threads.filter(thread => !thread.isArchived);
  const working = current.some(isWorking);
  const waiting = current.some(thread => thread.hasPendingInteraction || thread.indicator === "waiting-for-input");
  const failed = current.some(thread => thread.isUnread && thread.indicator === "unread-error");
  const mood = failed ? "failed" : waiting ? "waiting" : working ? "working" : "idle";
  const needsAttention = waiting || failed;
  const lastActivityAt = current.length ? current.reduce((latest, thread) => Math.max(latest, thread.updatedAt, thread.latestAttentionAt), 0) : null;
  const expression = useIdleExpression({ botId, expression: avatar.expression, motion: avatar.motion, awake: working || needsAttention, lastActivityAt });
  if (paused) return <BotIcon avatar={avatar} size={size} mood="asleep" idleVariant={idleVariant} selected={selected} />;
  return <BotIcon avatar={expression === avatar.expression ? avatar : { ...avatar, expression }} size={size} mood={mood} workingFaces idleVariant={idleVariant} selected={selected} />;
}
