// The pause controls the sidebar, the section menu and the bot editor show, from one pause state.
import type { PauseScope, PauseState } from "../contract";

export type PauseAction = { key: string; label: string; scope: PauseScope; targetId: string | null; paused: boolean; disabled?: boolean };
export const EMPTY_PAUSE: PauseState = { holds: [], pausedBotIds: [], routinesPausedBotIds: [] };

const has = (state: PauseState, kind: PauseScope, targetId: string) => state.holds.some((hold) => hold.kind === kind && hold.targetId === targetId);
export const allPaused = (state: PauseState) => has(state, "all", "*");
export const sectionPaused = (state: PauseState, sectionId: string) => has(state, "section", sectionId);

/** Why a bot is paused, for its row and the editor: its own hold first, then its section's, then everyone's. */
export function pauseReason(state: PauseState, botId: string, sectionId: string | null): "bot" | "section" | "all" | null {
  if (has(state, "bot", botId)) return "bot";
  if (sectionId && has(state, "section", sectionId)) return "section";
  if (allPaused(state)) return "all";
  return null;
}

/** Pause bot / routines for one bot. A bot held by its section or by Pause every bot says so instead of offering Resume. */
export function botPauseActions(state: PauseState, botId: string, sectionId: string | null): PauseAction[] {
  const reason = pauseReason(state, botId, sectionId);
  const own = reason === "bot";
  const actions: PauseAction[] = [];
  if (own) actions.push({ key: "bot", label: "Resume bot", scope: "bot", targetId: botId, paused: false });
  else if (reason) actions.push({ key: "bot", label: reason === "section" ? "Paused with its section" : "Every bot is paused", scope: "bot", targetId: botId, paused: true, disabled: true });
  else actions.push({ key: "bot", label: "Pause bot", scope: "bot", targetId: botId, paused: true });
  // A paused bot's routines are already held; the routines hold is still shown so it can be lifted.
  const routines = has(state, "routines", botId);
  if (routines) actions.push({ key: "routines", label: "Resume routines", scope: "routines", targetId: botId, paused: false });
  else if (!reason) actions.push({ key: "routines", label: "Pause routines", scope: "routines", targetId: botId, paused: true });
  return actions;
}

export function sectionPauseAction(state: PauseState, sectionId: string): PauseAction {
  return sectionPaused(state, sectionId)
    ? { key: "section", label: "Resume section", scope: "section", targetId: sectionId, paused: false }
    : { key: "section", label: "Pause section", scope: "section", targetId: sectionId, paused: true };
}

export function everyBotAction(state: PauseState): PauseAction {
  return allPaused(state)
    ? { key: "all", label: "Resume every bot", scope: "all", targetId: null, paused: false }
    : { key: "all", label: "Pause every bot", scope: "all", targetId: null, paused: true };
}
