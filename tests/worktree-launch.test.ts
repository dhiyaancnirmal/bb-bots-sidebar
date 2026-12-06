import { describe, expect, it } from "vitest";
import { bot, personalProjectId, thread } from "./fixtures";
import {
  conversationDraftKey,
  worktreeLaunchEnvironment,
  projectLaunchEnvironment,
  ownedConversationProjectId,
} from "../lib/worktree-launch";

const workProjects = [{ id: "project" }, { id: "second" }, { id: "unrelated" }];
const mainRemote = thread("main", 100, { host: { id: "main-host", name: "Main" } });
const personal = thread("personal-topic", 9, { projectId: personalProjectId, host: { id: "origin-host", name: "Origin" } });

describe("owned-project defaults", () => {
  const context = { bot: { ...bot, linkedProjectIds: ["second", "project"] }, projects: workProjects, personalProjectId };
  const owners = [{ botId: bot.id, projectId: "project" }, { botId: bot.id, projectId: "second" }];

  it("prefers an owned main project, otherwise stable linked-project order", () => {
    expect(ownedConversationProjectId({ ...context, owners, main: mainRemote })).toBe("project");
    expect(ownedConversationProjectId({ ...context, owners, main: personal })).toBe("second");
    expect(ownedConversationProjectId({ ...context, owners })).toBe("second");
  });

  it("does not treat membership, another bot's ownership, or active project as ownership", () => {
    expect(ownedConversationProjectId({ ...context, owners: [{ botId: "other", projectId: "project" }], main: mainRemote })).toBeNull();
    expect(ownedConversationProjectId({ ...context, owners: [] })).toBeNull();
  });

  it("ignores unavailable, personal and legacy-home projects", () => {
    const projects = [...workProjects, { id: personalProjectId }, { id: "legacy" }];
    expect(ownedConversationProjectId({ ...context, bot: { ...context.bot, legacyHomeProjectId: "legacy" }, projects,
      owners: ["missing", personalProjectId, "legacy"].map(projectId => ({ botId: bot.id, projectId })) })).toBeNull();
  });

  it("uses available ownership if the membership snapshot is incomplete", () => {
    expect(ownedConversationProjectId({ ...context, bot: { ...bot, linkedProjectIds: [] }, owners, personalProjectId: null })).toBe("project");
  });
});

describe("worktree launch", () => {
  it("never encodes reuse; always a fresh managed-worktree on the chosen host", () => {
    expect(worktreeLaunchEnvironment("remote")).toEqual({
      type: "host", hostId: "remote",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });
    expect(JSON.stringify(worktreeLaunchEnvironment("remote"))).not.toContain("reuse");
  });

  it("seeds project conversations into the host checkout, not an implicit remembered worktree", () => {
    expect(projectLaunchEnvironment("remote")).toEqual({ type: "host", hostId: "remote", workspace: { type: "unmanaged", path: null } });
  });

  it("scopes worktree drafts by host so a prior workspace choice cannot win", () => {
    const environment = worktreeLaunchEnvironment("remote");
    expect(conversationDraftKey({ botId: bot.id, kind: "worktree", makeMain: false, projectId: "project", environment }))
      .toBe("bots:bot:worktree:project:worktree:remote");
    expect(conversationDraftKey({ botId: bot.id, kind: "worktree", makeMain: false, projectId: "project", environment: worktreeLaunchEnvironment("host") }))
      .not.toBe(conversationDraftKey({ botId: bot.id, kind: "worktree", makeMain: false, projectId: "project", environment }));
    expect(conversationDraftKey({ botId: bot.id, kind: "bot", makeMain: false, projectId: personalProjectId, environment: { type: "host", hostId: "host", workspace: { type: "personal" } } }))
      .toBe("bots:bot:bot:personal:new");
  });
});
