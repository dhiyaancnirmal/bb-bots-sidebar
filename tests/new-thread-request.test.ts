import { describe, expect, it } from "vitest";
import { newThreadRequestSchema } from "../lib/new-thread-request";
import { request } from "./fixtures";

describe("provider environment request validation", () => {
  it("defaults omitted provider inputs to null like the host contract", () => {
    const environment = { type: "provider", environmentProviderId: "workspace", machine: { type: "new", machineProviderId: "machines" } };
    expect(newThreadRequestSchema.parse({ ...request, environment }).environment).toEqual({
      ...environment, inputs: null, machine: { ...environment.machine, inputs: null },
    });
  });

  it.each([
    { type: "existing" },
    { type: "existing", hostId: "" },
    { type: "new", inputs: null },
    { type: "unexpected", hostId: "host" },
  ])("still rejects malformed machine selections (%j)", (machine) => {
    expect(newThreadRequestSchema.safeParse({ ...request, environment: {
      type: "provider", environmentProviderId: "workspace", inputs: null, machine,
    } }).success).toBe(false);
  });
});

describe("BB 0.50.1 composer request compatibility", () => {
  it("accepts and preserves sourceProjectId and hostId on local attachments", () => {
    const input = [
      { type: "localImage", path: "attachments/pasted.png", sourceProjectId: "project", hostId: "host" },
      { type: "localFile", path: "attachments/spec.pdf", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 200, sourceProjectId: "project", hostId: "host" },
    ];
    expect(newThreadRequestSchema.parse({ ...request, input }).input).toEqual(input);
  });

  it("preserves plugin submissions and additive composer fields intact", () => {
    const input = [{ type: "localFile", path: "attachments/spec.pdf", sourceProjectId: "project", futureAttachmentField: { keep: true } }];
    const parsed = newThreadRequestSchema.parse({
      ...request, input, futureRequestField: "keep",
      pluginSubmission: { pluginId: "drafts", data: { save: true } },
    });
    expect(parsed.input).toEqual(input);
    expect((parsed as unknown as Record<string, unknown>).futureRequestField).toBe("keep");
    expect((parsed as unknown as Record<string, unknown>).pluginSubmission).toEqual({ pluginId: "drafts", data: { save: true } });
  });

  it("accepts the current mention resource shapes", () => {
    const input = [{ type: "text", text: "Open $review and attachment", mentions: [
      { start: 0, end: 7, resource: { kind: "command", label: "review", name: "review", argumentHint: null, origin: "project", source: "skill", trigger: "$" } },
      { start: 12, end: 27, resource: { kind: "attachment", label: "spec.pdf", path: "attachments/spec.pdf" } },
    ] }];
    expect(newThreadRequestSchema.parse({ ...request, input }).input).toEqual(input);
  });

  it.each([
    { type: "localImage", path: "attachments/pasted.png", sourceProjectId: 7 },
    { type: "localImage", path: "attachments/pasted.png", sourceProjectId: "" },
    { type: "localFile", sourceProjectId: "project" },
    { type: "localFile", path: "attachments/spec.pdf", sizeBytes: -1 },
    { type: "image" },
    { type: "text" },
    { type: "unknown", path: "attachments/spec.pdf" },
  ])("still rejects malformed input items (%j)", (input) => {
    expect(newThreadRequestSchema.safeParse({ ...request, input: [input] }).success).toBe(false);
  });
});
