import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotAvatar } from "../lib/appearance";
import { useIdleExpression } from "../hooks/use-idle-expression";
import { isWorking } from "../lib/conversations";
import { BotIcon } from "./bot-icon";

/** A sidebar bot's face: failed, waiting or working from its threads, else an idle face that tires over time. */
export function SidebarBotIcon({ botId, avatar, threads, size = 30, paused = false }: {
  botId: string; avatar: BotAvatar; threads: readonly PluginSidebarThread[]; size?: number;
  /** A paused bot sleeps: Bloub's asleep face, whatever its threads were doing. */
  paused?: boolean;
}) {
  const current = threads.filter((thread) => !thread.isArchived);
  const working = current.some(isWorking);
  const waiting = current.some((thread) => thread.hasPendingInteraction || thread.indicator === "waiting-for-input");
  const failed = current.some((thread) => thread.isUnread && thread.indicator === "unread-error");
  const lastActivityAt = current.length > 0 ? current.reduce((latest, thread) => Math.max(latest, thread.updatedAt, thread.latestAttentionAt), 0) : null;
  const expression = useIdleExpression({ botId, expression: avatar.expression, motion: avatar.motion, awake: working || waiting || failed, lastActivityAt });
  if (paused) return <BotIcon avatar={avatar} size={size} mood="asleep" />;
  return <BotIcon avatar={expression === avatar.expression ? avatar : { ...avatar, expression }} size={size} mood={failed ? "failed" : waiting ? "waiting" : working ? "working" : "idle"} workingFaces />;
}
