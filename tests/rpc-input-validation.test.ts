import { describe, expect, it } from "vitest";
import { z } from "zod";
import { avatarSchema, metadataSchema, rpcContract, stateMutationToolSchema, type BotMetadata } from "../contract";
import { hostContract } from "../host-contract";
import { applyState } from "../lib/private-state";
import { parseFavoriteKey, toggleFavorite } from "../lib/switchable/rail";
import { avatar } from "./backend-fixture";

const VALID_HASH = "a".repeat(64);
const BASE_HASHES = { "SOUL.md": null, "AGENTS.md": null, "MEMORY.md": null, "settings.json": null };

const baseCreate = () => ({
  name: "Atlas",
  role: "Research",
  hostId: "host-home",
  avatar: avatarSchema.parse(avatar),
  sectionId: null,
  linkedProjectIds: [],
  soul: "You are Atlas.",
});

const baseBot = (): BotMetadata => ({
  id: "bot_test",
  name: "Atlas",
  role: "Research",
  avatar: avatarSchema.parse(avatar),
  hostId: "host-home",
  stateReady: true,
  legacyHomeProjectId: null,
  linkedProjectIds: [],
  mainThreadId: null,
  hiddenUntilActivity: false,
  hiddenAt: null,
  sectionId: null,
  order: 0,
  soul: "",
  agents: "",
  memory: "",
  settings: {},
  stateHashes: { ...BASE_HASHES },
  updatedAt: 1,
  legacyProjectId: null,
});

describe("RPC & host-contract input validation", () => {
  it("rejects reserved prototype keys across bot_create, bot_update, state_apply, and applyState(settings.json)", () => {
    for (const key of ["__proto__", "prototype", "constructor"]) {
      for (const jsonText of [`{"${key}": {"polluted": true}}`, `{"${key}": {"polluted": true}, "reviewQueue": true}`]) {
        const payload = JSON.parse(jsonText) as Record<string, unknown>;
        expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), settings: payload }).success, `bot_create:${jsonText}`).toBe(false);
        expect(rpcContract.bot_update.input.safeParse({
          ...baseCreate(), botId: "bot_1", expectedUpdatedAt: 1, expectedStateHashes: BASE_HASHES, settings: payload,
        }).success, `bot_update:${jsonText}`).toBe(false);
        expect(rpcContract.state_apply.input.safeParse({
          botId: "bot_1", change: { target: "settings", action: "set", values: payload },
        }).success, `state_apply:${jsonText}`).toBe(false);
        expect(stateMutationToolSchema.safeParse({
          target: "settings", action: "set", values: payload,
        }).success, `stateMutationToolSchema:${jsonText}`).toBe(false);
        expect(() => applyState(baseBot(), "settings.json", jsonText), `applyState:${jsonText}`).toThrow();
        // Legacy imports stay readable so old data never blocks startup.
        expect(() => applyState(baseBot(), "settings.json", jsonText, true), `legacy:${jsonText}`).not.toThrow();
      }
    }
    expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), settings: { reviewQueue: true } }).success).toBe(true);
    expect(stateMutationToolSchema.safeParse({ target: "settings", action: "set", values: { reviewQueue: true } }).success).toBe(true);
    expect(stateMutationToolSchema.safeParse({ target: "settings", action: "set", values: { bad: () => 1 } }).success).toBe(false);
    // BB exports registered tool schemas with z.toJSONSchema(schema, { io: "input" }) without unrepresentable fallback.
    const toolJsonSchema = z.toJSONSchema(stateMutationToolSchema, { io: "input" });
    expect(toolJsonSchema.type).toBe("object");
    expect(JSON.stringify(toolJsonSchema)).not.toContain('"$ref"');
  });

  it("rejects blank, NUL/control-char, and oversized identifiers across RPC schemas", () => {
    for (const badId of ["", "   ", "bot\0x", "bot\nx", "bot\rx", "bot\x7fx", "b".repeat(257)]) {
      expect(rpcContract.bot_delete.input.safeParse({ botId: badId }).success, `botId:${JSON.stringify(badId)}`).toBe(false);
      expect(rpcContract.thread_bot.input.safeParse({ threadId: badId }).success, `threadId:${JSON.stringify(badId)}`).toBe(false);
    }
    for (const badSkillId of ["", "   ", "skill\0x", "skill\nx", "s".repeat(513)]) {
      expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), skillIds: [badSkillId] }).success, `skillId:${JSON.stringify(badSkillId)}`).toBe(false);
    }
    // 300–512-char opaque skill IDs are accepted consistently across bot_create and bot_skill_catalog.
    for (const longId of ["s".repeat(300), "s".repeat(512)]) {
      expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), skillIds: [longId] }).success).toBe(true);
      expect(rpcContract.bot_skill_catalog.output.safeParse([
        { id: longId, name: "long", description: null, provider: null },
      ]).success, `catalog:${longId.length}`).toBe(true);
    }
    expect(rpcContract.bot_skill_catalog.output.safeParse([
      { id: "s".repeat(513), name: "too-long", description: null, provider: null },
    ]).success).toBe(false);
    expect(rpcContract.memory_file_read.input.safeParse({ botId: "bot_1", path: "MEMORY.md\0" }).success).toBe(false);
  });

  it("rejects non-finite numbers, malformed favoriteModels on write, and unknown keys on state_update", () => {
    for (const num of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(rpcContract.bot_update.input.safeParse({
        ...baseCreate(), botId: "bot_1", expectedUpdatedAt: num, expectedStateHashes: BASE_HASHES,
      }).success).toBe(false);
      expect(rpcContract.thread_last_messages.input.safeParse({
        threads: [{ threadId: "thr_1", updatedAt: num }],
      }).success).toBe(false);
      expect(rpcContract.routine_update.input.safeParse({
        botId: "bot_1", automationId: "auto_1", name: "r", prompt: "p",
        trigger: { triggerType: "once", runAt: 10 }, target: "main", quietEnabled: true, expectedRevision: num,
      }).success).toBe(false);
    }
    for (const badFav of ["no-pipe", "|model", "provider|", " | ", "codex|   ", "   |gpt-6.2-sol", "codex|gpt\n6"]) {
      expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), favoriteModels: [badFav] }).success, `create:${JSON.stringify(badFav)}`).toBe(false);
      expect(rpcContract.bot_update.input.safeParse({
        ...baseCreate(), botId: "bot_1", expectedUpdatedAt: 1, expectedStateHashes: BASE_HASHES, favoriteModels: [badFav],
      }).success, `update:${JSON.stringify(badFav)}`).toBe(false);
    }
    for (const badFav of ["no-pipe", "|model", "provider|", " | ", "codex|   ", "   |gpt-6.2-sol"]) {
      expect(parseFavoriteKey(badFav), `parseFavoriteKey:${JSON.stringify(badFav)}`).toBeNull();
      expect(() => toggleFavorite([], badFav, true), `toggleFavorite:${JSON.stringify(badFav)}`).toThrow(/Choose a model/);
    }
    expect(parseFavoriteKey(" codex | gpt-6.2-sol ")).toEqual({ providerId: "codex", model: "gpt-6.2-sol" });
    expect(rpcContract.bot_create.input.safeParse({ ...baseCreate(), favoriteModels: ["codex|gpt-6.2-sol"] }).success).toBe(true);
    // Stored metadataSchema remains tolerant of legacy rows.
    expect(metadataSchema.safeParse({ ...baseBot(), favoriteModels: ["legacy-entry"] }).success).toBe(true);
    // state_update stays strict after safeExtend.
    expect(rpcContract.state_update.input.safeParse({
      botId: "bot_1", file: "SOUL.md", content: "hi", expectedSha256: VALID_HASH, extra: true,
    }).success).toBe(false);
  });

  it("validates hostContract prepareSkillHome and adoptSessions inputs strictly", () => {
    for (const badSkill of ["", "   ", ".", "..", " .. ", ".hidden", "a/b", "a\\b", "a\0b", "a\nb", "x".repeat(241)]) {
      expect(hostContract.prepareSkillHome.input.safeParse({ botId: "bot_1", skillNames: [badSkill] }).success, badSkill).toBe(false);
    }
    expect(hostContract.prepareSkillHome.input.safeParse({ botId: "bot_1", skillNames: ["worker", "ui-smells"] }).success).toBe(true);
    expect(hostContract.prepareSkillHome.input.safeParse({ botId: "workers", skillNames: ["worker"] }).success).toBe(false);
    for (const badSkill of ["", "   ", ".", "..", ".hidden", "a/b", "a\\b", "a\0b", "x".repeat(241)]) {
      expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: [badSkill] }).success, `worker:${badSkill}`).toBe(false);
    }
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: [] }).success).toBe(false);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: [], requireMatch: false }).success).toBe(true);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: [], presetName: "code" }).success).toBe(true);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: ["worker"], keepHashes: ["a".repeat(32)] }).success).toBe(true);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: ["worker"], keepHashes: ["bad-hash"] }).success).toBe(false);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: ["worker"], keepHashes: Array.from({ length: 513 }, () => "a".repeat(32)) }).success).toBe(false);
    for (const badPreset of ["", "Code", "../etc", "a/b", "code\0", "a".repeat(161)]) {
      expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: [], presetName: badPreset }).success, `preset:${badPreset}`).toBe(false);
    }
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: Array.from({ length: 51 }, (_, i) => `s${i}`) }).success).toBe(false);
    expect(hostContract.prepareWorkerSkillHome.input.safeParse({ skillNames: ["worker"], extra: true }).success).toBe(false);
    for (const badPath of ["", "   ", "/skill-homes/bot_1/claude\0evil"]) {
      expect(hostContract.adoptSessions.input.safeParse({ providerId: "claude-code", homePath: badPath }).success, badPath).toBe(false);
    }
    expect(hostContract.adoptSessions.input.safeParse({ providerId: "claude-code", homePath: "/skill-homes/bot_1/claude" }).success).toBe(true);
  });
});
