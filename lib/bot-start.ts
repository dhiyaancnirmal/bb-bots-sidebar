import type { BotMetadata } from "../contract";

type Project = { id: string };

export function isPersonalOrLegacyHome(projectId: string, bot: Pick<BotMetadata, "legacyHomeProjectId">, personalProjectId: string | null): boolean {
  return projectId === personalProjectId || projectId === bot.legacyHomeProjectId;
}

/** Work projects only, the bot's linked ones first. Never the personal or legacy home. */
export function availableWorkProjects<P extends Project>(projects: P[], bot: Pick<BotMetadata, "linkedProjectIds" | "legacyHomeProjectId">, personalProjectId: string | null): P[] {
  const linked = new Set(bot.linkedProjectIds);
  const work = projects.filter((project) => !isPersonalOrLegacyHome(project.id, bot, personalProjectId));
  return [...work.filter((project) => linked.has(project.id)), ...work.filter((project) => !linked.has(project.id))];
}

export function allowsConversationProject(projectId: string, bot: Pick<BotMetadata, "linkedProjectIds" | "legacyHomeProjectId">, personalProjectId: string | null, projects: Project[]): boolean {
  if (projectId === personalProjectId) return true;
  if (isPersonalOrLegacyHome(projectId, bot, personalProjectId)) return false;
  return bot.linkedProjectIds.includes(projectId) || projects.some((project) => project.id === projectId);
}
