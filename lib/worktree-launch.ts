import type { NewThreadRequest, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { BotMetadata, ProjectOwner } from "../contract";

// Host NewThreadComposer only seeds the environment picker when hostId is set
// (`newThreadEnvironmentArgsToSeed` returns null otherwise). This action always
// creates a fresh managed worktree; never reuse an existing environment.

export function worktreeLaunchHostId(
  bot: BotMetadata,
  origin?: PluginSidebarThread | null,
  main?: PluginSidebarThread | null,
): string {
  return origin?.host?.id ?? main?.host?.id ?? bot.hostId;
}

export function worktreeLaunchEnvironment(hostId: string): Extract<NewThreadRequest["environment"], { type: "host" }> {
  return { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } };
}

export function projectLaunchEnvironment(hostId: string): Extract<NewThreadRequest["environment"], { type: "host" }> {
  return { type: "host", hostId, workspace: { type: "unmanaged", path: null } };
}

// Pick an initial work context; the native popup already has its own project
// picker. The caller supplies linked projects first, never personal/legacy homes.
export function conversationLaunchProjectId(
  workProjects: ReadonlyArray<{ id: string }>,
  origin?: PluginSidebarThread | null,
  preferredMain?: PluginSidebarThread | null,
): string | null {
  for (const context of [origin, preferredMain]) {
    if (context && workProjects.some((project) => project.id === context.projectId)) return context.projectId;
  }
  return workProjects[0]?.id ?? null;
}

// The owned project for a new chat, ignoring whichever project happens to be active.
// Multiple owned projects use main context, then link order.
export function ownedConversationProjectId({ bot, projects, owners, personalProjectId, main }: {
  bot: Pick<BotMetadata, "id" | "linkedProjectIds" | "legacyHomeProjectId">;
  projects: ReadonlyArray<{ id: string }>;
  owners: readonly ProjectOwner[];
  personalProjectId: string | null;
  main?: Pick<PluginSidebarThread, "projectId"> | null;
}): string | null {
  const available = new Set(projects.filter(project => project.id !== personalProjectId && project.id !== bot.legacyHomeProjectId).map(project => project.id));
  const owned = new Set(owners.filter(owner => owner.botId === bot.id && available.has(owner.projectId)).map(owner => owner.projectId));
  if (main && owned.has(main.projectId)) return main.projectId;
  return bot.linkedProjectIds.find(id => owned.has(id)) ?? projects.find(project => owned.has(project.id))?.id ?? null;
}

// Where a new chat with a bot starts: the project group it was clicked in, then a
// project it owns, then one it is a member of (its main conversation's first), else
// none (the caller falls back to Personal). Never personal or legacy homes.
export function conversationSeedProjectId({ bot, projects, owners, personalProjectId, main, preferredProjectId }: {
  bot: Pick<BotMetadata, "id" | "linkedProjectIds" | "legacyHomeProjectId">;
  projects: ReadonlyArray<{ id: string }>;
  owners: readonly ProjectOwner[];
  personalProjectId: string | null;
  main?: Pick<PluginSidebarThread, "projectId"> | null;
  preferredProjectId?: string | null;
}): string | null {
  const available = new Set(projects.filter(project => project.id !== personalProjectId && project.id !== bot.legacyHomeProjectId).map(project => project.id));
  if (preferredProjectId && available.has(preferredProjectId)) return preferredProjectId;
  const owned = ownedConversationProjectId({ bot, projects, owners, personalProjectId, main });
  if (owned) return owned;
  const linked = bot.linkedProjectIds.filter(id => available.has(id));
  if (main && linked.includes(main.projectId)) return main.projectId;
  return linked[0] ?? null;
}

// The machines with a checkout of a project, its default source first.
export function projectHostIds(sources: ReadonlyArray<{ hostId: string; isDefault: boolean }>): string[] {
  return [...new Set([...sources.filter(source => source.isDefault), ...sources].map(source => source.hostId))];
}

// The composer only honours a seeded machine that has a checkout of the project; on any other
// it silently drops to BB's primary machine, or to none. So seed the bot's machine when the
// project lives there, else a connected machine with a checkout (the default source first),
// else the project's default machine. Unknown sources keep the bot's.
export function projectLaunchHostId(project: { hostIds?: readonly string[] } | undefined, botHostId: string, hosts: ReadonlyArray<{ id: string; connected: boolean }> = []): string {
  const hostIds = project?.hostIds ?? [];
  if (hostIds.length === 0 || hostIds.includes(botHostId)) return botHostId;
  return hostIds.find(id => hosts.some(host => host.id === id && host.connected)) ?? hostIds[0]!;
}

export function conversationDraftKey(input: {
  botId: string;
  kind: "bot" | "project" | "worktree" | "fork";
  makeMain: boolean;
  projectId: string;
  environment: NewThreadRequest["environment"];
}): string {
  const scope = input.makeMain ? "main" : input.kind;
  const environment = input.environment.type === "reuse"
    ? input.environment.environmentId
    : input.kind === "worktree" && input.environment.type === "host"
      ? `worktree:${input.environment.hostId ?? "unspecified"}`
      : "new";
  // This is a stable draft key, not the runtime plugin ID. Preserve old drafts.
  return `bots:${input.botId}:${scope}:${input.projectId}:${environment}`;
}
