// Bot identity, validation, project membership, and structured state read/mutation operations.
import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { BotMetadata, BotStateMutation, rpcContract, stateMutationResultSchema, stateReadSchema } from "../contract";
import { nextTimestamp, type BotStore } from "./bot-store";
import { errorText } from "./boundary";
import { MEMORY_FILE_MAX_BYTES, MEMORY_MAX_CHARS, validateMemory } from "./memory-limit";
import { applyState, BotStateConflictError, stateContent, type PrivateBotState } from "./private-state";
import { botProjectContext } from "./project-context";
import { memoryFacts, mutateSettings } from "./state-actions";

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

type StateResult = z.infer<typeof stateMutationResultSchema>;
type StateView = Omit<StateResult, "changed">;

export interface BotStateServerDeps {
  store: BotStore;
  state: PrivateBotState;
  serial: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  personalProjectId: () => Promise<string>;
  publish: () => void;
  pausedBotIds: () => string[];
  afterSectionChange: (botIds: readonly string[], before: ReadonlySet<string>) => Promise<unknown>;
  invalidateSkillHome: (botId: string) => void;
}

export function createBotStateServer(bb: BbPluginApi, deps: BotStateServerDeps) {
  const { store, state, serial, personalProjectId, publish, pausedBotIds, afterSectionChange, invalidateSkillHome } = deps;

  /** A bot as the UI sees it: MEMORY.md and its hash from the file, never saved into the row. */
  function present(bot: BotMetadata): BotMetadata {
    let live: { text: string; hash: string | null };
    try { live = state.memory.index(bot); } catch { live = { text: bot.memory, hash: null }; }
    // A file over the cap (edited by hand on the server) shows empty, with no hash, so a save over it conflicts.
    if (live.text.length > MEMORY_FILE_MAX_BYTES) live = { text: "", hash: null };
    return { ...bot, memory: live.text, stateHashes: { ...bot.stateHashes, "MEMORY.md": live.hash } };
  }

  async function validateLinks(ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new Error("A project can only be linked once");
    const projects = await bb.sdk.projects.list();
    const legacyHomes = new Set(store.list().map((bot) => bot.legacyHomeProjectId));
    for (const id of ids) {
      if (!projects.some((project) => project.id === id && project.kind === "standard") || legacyHomes.has(id)) {
        throw new Error("Link an existing work project, not a legacy bot home");
      }
    }
  }

  function validateSection(id: string | null) {
    if (id !== null && !store.sections().some((section) => section.id === id)) throw new Error("Section no longer exists");
  }

  async function validateConversationProject(bot: BotMetadata, projectId: string) {
    if (projectId === await personalProjectId()) return;
    if (projectId === bot.legacyHomeProjectId) throw new Error("Link an existing work project, not a legacy bot home");
    await validateLinks([projectId]);
  }

  async function validateConversationMembership(bot: BotMetadata, projectId: string) {
    if (projectId !== await personalProjectId() && !bot.linkedProjectIds.includes(projectId)) {
      throw new Error("Choose a projectless conversation or link this project to the bot first");
    }
  }

  function saveBotIdentity({ botId, expectedUpdatedAt, expectedStateHashes, ownedProjectIds, memory, settings, ...fields }: z.infer<typeof rpcContract.bot_update.input>) {
    return serial("registry", () => serial(botId, async () => {
      const bot = await state.prepare(botId);
      if (bot.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Reopen the editor or read identity again to avoid overwriting newer changes.");
      const pausedBefore = new Set(pausedBotIds());
      if (JSON.stringify(fields.linkedProjectIds) !== JSON.stringify(bot.linkedProjectIds)) await validateLinks(fields.linkedProjectIds);
      if (ownedProjectIds) {
        const existingOwned = new Set(store.ownedProjects(botId));
        await validateLinks(ownedProjectIds.filter((id) => !existingOwned.has(id)));
      }
      if (fields.hostId !== undefined && fields.hostId !== bot.hostId && !(await bb.sdk.hosts.list()).some((host) => host.id === fields.hostId)) {
        throw new Error("Choose an enrolled execution machine");
      }
      validateSection(fields.sectionId);
      // MEMORY.md is its file, not the row: check it against the hash the editor read before either write.
      let memoryChange: string | null = null;
      if (memory !== undefined) {
        validateMemory(memory);
        const live = state.memory.index(bot);
        if (memory !== live.text) {
          if (live.hash !== expectedStateHashes["MEMORY.md"]) throw new BotStateConflictError("MEMORY.md changed while editing. Read the current state before saving.");
          // Refuse before the row write, so a memory that cannot be saved never leaves the other fields saved alone.
          state.memory.assertWritable(botId, memory);
          memoryChange = memory;
        }
      }
      // One transaction for the row and MEMORY.md: a failed file write rolls the row back, so Save is all or nothing.
      const next = bb.storage.database().transaction(() => {
        const saved = store.mutateWithProjects(botId, (current) => {
          if (current.updatedAt !== expectedUpdatedAt) throw new Error("Bot changed while editing. Read the current identity before saving.");
          let updated = { ...current, ...fields };
          if (settings !== undefined) updated = applyState(updated, "settings.json", stateContent({ ...updated, settings }, "settings.json"));
          for (const file of ["SOUL.md", "settings.json"] as const) {
            if (stateContent(updated, file) === stateContent(current, file)) continue;
            if (current.stateHashes[file] !== expectedStateHashes[file]) throw new BotStateConflictError(`${file} changed while editing. Read the current state before saving.`);
          }
          return {
            ...updated,
            stateHashes: {
              ...current.stateHashes,
              "SOUL.md": sha256(updated.soul),
              ...(settings !== undefined ? { "settings.json": sha256(stateContent(updated, "settings.json")) } : {}),
            },
            updatedAt: nextTimestamp(current.updatedAt),
          };
        }, ownedProjectIds);
        // No await since the check above, so no other write reached MEMORY.md in between.
        if (memoryChange !== null) state.memory.overwrite(botId, memoryChange, expectedStateHashes["MEMORY.md"] ?? undefined, { actor: "person", via: "editor" });
        return saved;
      }).immediate();
      if (fields.skillIds !== undefined) invalidateSkillHome(botId);
      await state.mirror(next);
      publish();
      // Moving the bot into a paused section pauses it; out of one, resumes it (Wave 3).
      if (bot.sectionId !== next.sectionId) {
        await afterSectionChange([botId], pausedBefore).catch((error) => bb.log.warn(`Pause after a section move failed: ${errorText(error)}`));
      }
      return present(next);
    }));
  }

  async function updateProjectRole(botId: string, action: "join" | "leave" | "own" | "release", projectId: string) {
    return serial("registry", () => serial(botId, async () => {
      store.require(botId);
      if (action === "join" || action === "own") await validateLinks([projectId]);
      const result = store.changeProjectRole(botId, projectId, action);
      if (result.changed) { await state.mirror(result.bot); publish(); }
      return result;
    }));
  }

  function identityView(bot: BotMetadata): StateView {
    return { botId: bot.id, target: "identity", revision: bot.updatedAt, state: { name: bot.name, role: bot.role, soul: bot.soul } };
  }

  async function projectView(bot: BotMetadata, currentProjectId?: string): Promise<StateView> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const legacyHomes = new Set(store.list().map((entry) => entry.legacyHomeProjectId));
    const ownership = (id: string) => { const entry = store.projectOwner(id); return { ownerBotId: entry?.botId ?? null, ownerName: entry ? store.require(entry.botId).name : null }; };
    const available = projects.filter((project) => project.kind === "standard" && !legacyHomes.has(project.id)).map((project) => ({ id: project.id, name: project.name, ...ownership(project.id) }));
    const current = projects.find((project) => project.id === currentProjectId);
    return {
      botId: bot.id, target: "project", revision: bot.updatedAt,
      state: {
        ...(currentProjectId ? { currentProject: current ? botProjectContext(bot, current, store) : null } : {}),
        linked: bot.linkedProjectIds.map((id) => ({ id, name: projects.find((project) => project.id === id)?.name ?? "Unavailable project", role: store.projectOwner(id)?.botId === bot.id ? "owner" : "member", ...ownership(id) })),
        available: available.slice(0, 200), availableCount: available.length,
      },
    };
  }

  function documentView(bot: BotMetadata, target: "memory" | "settings", document: { content: string; sha256: string }): StateView {
    return {
      botId: bot.id, target, revision: bot.updatedAt,
      state: target === "memory"
        ? { ...document, facts: memoryFacts(document.content), characters: document.content.length, maxCharacters: MEMORY_MAX_CHARS }
        : { sha256: document.sha256, values: JSON.parse(document.content) },
    };
  }

  async function readBotState(botId: string, input: z.infer<typeof stateReadSchema>, currentProjectId?: string) {
    return serial(botId, async () => {
      if (input.target === "project") return projectView(store.require(botId), currentProjectId);
      const bot = await state.prepare(botId);
      if (input.target === "identity") return identityView(bot);
      return documentView(bot, input.target, await state.read(bot, input.target === "memory" ? "MEMORY.md" : "settings.json"));
    });
  }

  async function applyBotState(botId: string, change: BotStateMutation, threadId?: string): Promise<StateResult> {
    if (change.target === "identity") {
      const bot = await serial(botId, () => state.prepare(botId));
      if (bot.updatedAt !== change.expectedRevision) throw new Error("Identity changed. Read identity again and merge your update.");
      const fields = { name: change.name ?? bot.name, role: change.role ?? bot.role, soul: change.soul ?? bot.soul };
      if (fields.name === bot.name && fields.role === bot.role && fields.soul === bot.soul) {
        return { ...identityView(bot), changed: false };
      }
      const next = await saveBotIdentity({ ...fields, botId, avatar: bot.avatar, sectionId: bot.sectionId, linkedProjectIds: bot.linkedProjectIds, expectedUpdatedAt: change.expectedRevision, expectedStateHashes: bot.stateHashes });
      return { ...identityView(next), changed: true };
    }
    if (change.target === "project") {
      const result = await updateProjectRole(botId, change.action, change.projectId);
      return { ...await projectView(result.bot), changed: result.changed };
    }
    return serial(botId, async () => {
      await state.prepare(botId);
      if (change.target === "memory") {
        const who = { actor: "bot" as const, via: "bot_update_state", ...(threadId ? { threadId } : {}) };
        const current = await state.read(store.require(botId), "MEMORY.md");
        if (change.action === "overwrite") {
          // Whole-document replacements must never retry against a newer hash.
          validateMemory(change.content);
          if (current.sha256 !== change.expectedSha256) throw new BotStateConflictError('Memory changed. Read it again with bot_read_state({"target":"memory"}) or memory_read, then overwrite using its sha256, or change one entry with memory_update.');
          if (change.content === current.content) return { ...documentView(store.require(botId), "memory", current), changed: false };
          const written = await state.update(botId, "MEMORY.md", change.content, change.expectedSha256, who);
          return { ...documentView(store.require(botId), "memory", written), changed: true };
        }
        if (change.action === "append") {
          if (memoryFacts(current.content).includes(change.fact)) return { ...documentView(store.require(botId), "memory", current), changed: false };
          state.memory.appendFact(botId, change.fact, { ...who, ...(threadId ? { source: `thread ${threadId}` } : {}) });
        } else if (!state.memory.forget(botId, change.fact, who).changed) return { ...documentView(store.require(botId), "memory", current), changed: false };
        publish();
        return { ...documentView(store.require(botId), "memory", await state.read(store.require(botId), "MEMORY.md")), changed: true };
      }
      const file = "settings.json";
      for (let attempt = 0; attempt < 3; attempt++) {
        const bot = store.require(botId);
        const current = await state.read(bot, file);
        const content = mutateSettings(current.content, change);
        if (content === current.content) return { ...documentView(bot, change.target, current), changed: false };
        try {
          const written = await state.update(botId, file, content, current.sha256);
          return { ...documentView(store.require(botId), change.target, written), changed: true };
        } catch (error) {
          if (!(error instanceof BotStateConflictError) || attempt === 2) throw error;
        }
      }
      throw new Error("State changed too often; read it again and retry");
    });
  }

  return {
    present,
    validateLinks,
    validateSection,
    validateConversationProject,
    validateConversationMembership,
    saveBotIdentity,
    updateProjectRole,
    readBotState,
    applyBotState,
  };
}
