import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { z } from "zod";

// Validate the public composer request at the RPC boundary. Keep provenance,
// mentions and attachments intact; the SDK owns execution/environment policy.
const id = z.string().min(1);
const resource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), label: z.string(), threadId: id, projectId: id.exactOptional() }).strict(),
  z.object({ kind: z.literal("project"), label: z.string(), projectId: id }).strict(),
  z.object({ kind: z.literal("section"), label: z.string(), sectionId: id }).strict(),
  z.object({ kind: z.literal("path"), label: z.string(), path: z.string(), entryKind: z.enum(["file", "directory"]), source: z.enum(["workspace", "thread-storage"]) }).strict(),
  z.object({ kind: z.literal("command"), label: z.string(), name: z.string(), argumentHint: z.string().nullable(), origin: z.enum(["builtin", "project", "user"]), source: z.enum(["command", "skill"]), trigger: z.enum(["/", "$"]) }).strict(),
  z.object({ kind: z.literal("plugin"), label: z.string(), pluginId: id, itemId: id, icon: z.string().nullable().exactOptional() }).strict(),
  z.object({ kind: z.literal("attachment"), label: z.string(), path: z.string() }).strict(),
]);
const visibility = z.literal("agent-only").exactOptional();
const mention = z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), resource }).strict();
const input = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("text"), text: z.string(), mentions: z.array(mention).default([]), visibility }),
  z.looseObject({ type: z.literal("image"), url: z.string(), visibility }),
  z.looseObject({ type: z.literal("localImage"), hostId: id.exactOptional(), path: z.string(), sourceProjectId: id.exactOptional(), visibility }),
  z.looseObject({ type: z.literal("localFile"), hostId: id.exactOptional(), path: z.string(), mimeType: z.string().exactOptional(), name: z.string().exactOptional(), sizeBytes: z.number().nonnegative().exactOptional(), sourceProjectId: id.exactOptional(), visibility }),
]);
const environment = z.discriminatedUnion("type", [
  // Native composers also use environment providers for existing remote
  // machines and newly provisioned machines. Preserve their opaque JSON inputs.
  z.object({
    type: z.literal("provider"), environmentProviderId: id,
    inputs: z.json().nullable().default(null),
    machine: z.discriminatedUnion("type", [
      z.object({ type: z.literal("existing"), hostId: id }).strict(),
      z.object({ type: z.literal("new"), machineProviderId: id, inputs: z.json().nullable().default(null) }).strict(),
    ]).exactOptional(),
  }).strict(),
  z.object({ type: z.literal("reuse"), environmentId: id }).strict(),
  z.object({ type: z.literal("project-default") }).strict(),
  z.object({
    type: z.literal("host"), hostId: id.exactOptional(),
    workspace: z.discriminatedUnion("type", [
      z.object({ type: z.literal("personal") }).strict(),
      z.object({ type: z.literal("unmanaged"), path: z.string().nullable(), branch: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("existing"), name: id }).strict(),
        z.object({ kind: z.literal("new"), baseBranch: id }).strict(),
      ]).exactOptional() }).strict(),
      z.object({ type: z.literal("managed-worktree"), baseBranch: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("default") }).strict(),
        z.object({ kind: z.literal("named"), name: id }).strict(),
      ]) }).strict(),
    ]),
  }).strict(),
]);
const source = z.enum(["explicit", "client-preference"]).exactOptional();
export const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);
export const newThreadRequestSchema: z.ZodType<NewThreadRequest> = z.looseObject({
  projectId: id, providerId: id, model: z.string(),
  reasoningLevel: z.string().min(1),
  permissionMode: permissionModeSchema,
  serviceTier: z.string().min(1).exactOptional(),
  sessionOptions: z.record(z.string(), z.union([z.string(), z.boolean()])).exactOptional(),
  executionInputSources: z.object({ providerId: source, model: source, reasoningLevel: source, permissionMode: source, serviceTier: source }).strict(),
  environment, input: z.array(input).min(1), sendAt: z.number().int().nonnegative().exactOptional(),
  pluginSubmission: z.object({ pluginId: id, data: z.json() }).strict().exactOptional(),
});
