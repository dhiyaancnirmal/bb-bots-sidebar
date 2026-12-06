import { describe, expect, it } from "vitest";
import { adaptTimeline, excerpt, HANDOFF_CHARACTERS, redactSecrets, renderHandoffPacket, stripHandoff, type HandoffMessage } from "../lib/handoff-packet";
import { fakeKey } from "./fake-keys";

/** The first message older builds sent a switched thread: BB's handoff line, the packet, then the user's words. */
const olderPrompt = (packet: string, userMessage = "") =>
  `Continue from @thread:thr_source\n\n${packet}${userMessage ? `\n\n--- current message ---\n${userMessage}` : ""}`;
const message = (patch: Partial<HandoffMessage>): HandoffMessage => ({
  threadId: "thr_source", ref: "1", createdAt: "2026-01-01T00:00:00.000Z", author: "user", text: "hello", ...patch,
});

describe("redactSecrets", () => {
  it("redacts every common credential shape", () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----`;
    const jwt = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart`;
    const awsKey = fakeKey("AKIA", "IOSFODNN7EXAMPLE");
    const input = [
      pem,
      `Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456`,
      `curl -H 'Authorization: Basic abcdefghijklmnopqrstuvwxyz123456'`,
      `Bearer abcdefghijklmnopqrstuvwxyz123456`,
      `OPENAI_API_KEY=${fakeKey("sk-proj-", "abcdefghijklmnopqrstuvwxyz")}`,
      `export GITHUB_TOKEN="ghp_abcdefghijklmnopqrstuvwxyz123456"`,
      `STRIPE_SECRET=${fakeKey("sk_live_", "abcdefghijklmnop")}`,
      `tokens: ${fakeKey("sk-ant-", "abcdefghijklmnopqrstuvwxyz")} gho_abcdefghijklmnopqrstuvwxyz123456 ${fakeKey("github_pat_", "abcdefghijklmnopqrstuvwxyz")}`,
      `${fakeKey("glpat-", "abcdefghijklmnopqrstuvwxyz")} ${fakeKey("xoxb-", "123456789012-abcdefghijkl")} ${awsKey}`,
      `${fakeKey("AIza", "SyABCDEFGHIJKLMNOPQRSTUVWXYZ1234567")} npm_${"a".repeat(36)}`,
      jwt,
    ].join("\n");
    const output = redactSecrets(input);
    expect(output).toContain("[REDACTED]");
    for (const secret of ["abc123", "abcdefghijklmnopqrstuvwxyz123456", "sk-proj-", "ghp_", "sk_live_", "sk-ant-", "gho_", "github_pat_", "glpat-", "xoxb-", awsKey, "AIza", "npm_", "eyJhbGci"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("Authorization: Bearer [REDACTED]");
    expect(output).toContain("Authorization: Basic [REDACTED]");
    expect(output).toContain("OPENAI_API_KEY=[REDACTED]");
    expect(output).toContain('export GITHUB_TOKEN="[REDACTED]"');
  });

  it("preserves normal code, paths, pointers, types, and safe placeholders", () => {
    const safe = [
      "const token: string = readConfig().token",
      "open ./src/components/harness-switch.tsx",
      "[@thread:thr_abc123#msg=42]",
      "API_KEY=process.env.API_KEY",
      "SECRET=test",
      "TOKEN=<set-me>",
      "PASSWORD=xxx",
      "run bb thread log thr_abc123 --message 42",
    ].join("\n");
    expect(redactSecrets(safe)).toBe(safe);
  });

  it("redacts multiline PEM material without removing surrounding prose", () => {
    const output = redactSecrets(`before\n-----BEGIN PRIVATE KEY-----\nline one\nline two\n-----END PRIVATE KEY-----\nafter`);
    expect(output).toBe("before\n[REDACTED]\nafter");
  });
});

describe("handoff packet", () => {
  it("redacts transcript text and work steps while preserving pointer labels", () => {
    const packet = renderHandoffPacket([
      message({ text: `Use OPENAI_API_KEY=${fakeKey("sk-proj-", "abcdefghijklmnopqrstuvwxyz")} please`, steps: "- ran command: Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" }),
      message({ ref: "2", author: "assistant", text: "Done. Token was ghp_abcdefghijklmnopqrstuvwxyz123456" }),
    ], { sourceThreadId: "thr_source", from: "codex", to: "claude-code", reason: "usage-limit" })!;
    expect(packet).toContain("[@thread:thr_source#msg=1]");
    expect(packet).toContain("[@thread:thr_source#msg=2]");
    expect(packet).toContain("OPENAI_API_KEY=[REDACTED]");
    expect(packet).toContain("Authorization: Bearer [REDACTED]");
    expect(packet).not.toContain("sk-proj-");
    expect(packet).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(packet).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(excerpt("x".repeat(160), 120, "bb thread log thr_source --message 1")).toContain("[... omitted; read it with bb thread log thr_source --message 1 ...]");
  });

  it("stays within the 32k packet budget for very long latest messages", () => {
    const packet = renderHandoffPacket([
      message({ text: `start ${"x".repeat(50_000)} end` }),
      message({ ref: "2", author: "assistant", text: `answer ${"y".repeat(50_000)} end` }),
    ], { sourceThreadId: "thr_source" })!;
    expect(packet.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
    expect(packet).toContain("[... omitted; read it with bb thread log thr_source --message 1 ...]");
  });

  it("strips nested handoff packets and preserves only the user's current message", () => {
    const first = renderHandoffPacket([message({ text: "original user message" })], { sourceThreadId: "thr_source" })!;
    const prompt = olderPrompt(first, "current user words");
    expect(stripHandoff(prompt)).toBe("current user words");
    expect(stripHandoff(olderPrompt(first))).toBe("");
    // A switch now sends the packet alone, agent-only: the next switch must not nest it either.
    expect(stripHandoff(first)).toBe("");
    const rows = [{ id: "row", kind: "conversation", role: "user" as const, text: prompt, createdAt: 1, messageSeq: 7 }];
    expect(adaptTimeline("thr_next", rows)).toEqual([expect.objectContaining({ threadId: "thr_next", ref: "7", text: "current user words" })]);
  });
});
