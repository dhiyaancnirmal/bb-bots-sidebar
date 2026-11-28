import { describe, expect, it } from "vitest";
import { adaptTimeline, buildHandoffPrompt, continuedThread, excerpt, firstUserText, stripHandoff, HANDOFF_CHARACTERS, renderHandoffPacket, type HandoffMessage } from "./handoff-packet";

const SRC = "thr_source1";
const opts = { sourceThreadId: SRC, from: "Claude", to: "Codex", reason: "manual" };

function conversation(count: number, size: number): HandoffMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    threadId: SRC,
    ref: String(i + 1),
    createdAt: new Date(Date.UTC(2026, 10, 28, 10, i)).toISOString(),
    author: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `message ${i + 1} `.padEnd(size, "x"),
    steps: i % 2 === 0 ? `- Ran command: npm test (${i})` : undefined,
  }));
}

describe("renderHandoffPacket", () => {
  it("returns null for an empty conversation", () => {
    expect(renderHandoffPacket([], opts)).toBeNull();
  });

  it("keeps a short conversation whole", () => {
    const packet = renderHandoffPacket(conversation(3, 40), opts)!;
    expect(packet).toContain("message 1 ");
    expect(packet).toContain("message 3 ");
    expect(packet).not.toContain("omitted");
    expect(packet).toContain("switched from Claude to Codex (manual)");
  });

  it("stays within 32,000 characters on a long conversation and keeps the newest messages", () => {
    const messages = conversation(120, 1_500); // 180,000 characters of history
    const packet = renderHandoffPacket(messages, opts)!;
    expect(packet.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
    expect(packet.length).toBeGreaterThan(24_000); // the budget is used, not just respected
    expect(packet).toContain("message 120 "); // latest assistant
    expect(packet).toContain("message 119 "); // latest user
    expect(packet).not.toContain("message 2 xxxx"); // the oldest is cut from the recent block
    expect(packet).toContain("--- older excerpts ---");
    expect(packet).toContain(`bb thread log ${SRC} --message`);
    expect(packet).toContain(`[@thread:${SRC}#msg=120]`);
  });

  it("truncates one huge latest message with a pointer, not the whole packet", () => {
    const messages = conversation(4, 100);
    messages[3] = { ...messages[3]!, text: "y".repeat(100_000) };
    const packet = renderHandoffPacket(messages, opts)!;
    expect(packet.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
    expect(packet).toContain(`bb thread log ${SRC} --message 4`);
  });

  it("does not split a surrogate pair when it cuts", () => {
    const cut = excerpt("😀".repeat(5_000), 1_001, "ptr");
    expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(cut).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});

it("reads only the newest ~28,000 characters, as OpenBot does", () => {
  const packet = renderHandoffPacket(conversation(200, 1_500), opts)!;
  expect(packet).not.toContain("message 1 x"); // the oldest never enters the window
  expect(packet).toContain("More history is available");
});

describe("buildHandoffPrompt", () => {
  it("starts with BB's own handoff line so BB and the bot router recognise it", () => {
    const prompt = buildHandoffPrompt("PACKET", SRC, "What next?");
    expect(prompt.startsWith(`Continue from @thread:${SRC}\n\n`)).toBe(true);
    expect(prompt.endsWith("--- current message ---\nWhat next?")).toBe(true);
  });
});

describe("adaptTimeline", () => {
  it("flattens turn rows, keeps conversation text and folds work calls into steps", () => {
    const rows = [
      { id: "r1", kind: "conversation", messageSeq: 3, createdAt: 1, role: "user" as const, text: "hello" },
      { id: "t1", kind: "turn", createdAt: 2, children: [{ id: "w1", kind: "work", createdAt: 2, presentation: { label: { completed: "Ran" }, title: "npm test" } }] },
      { id: "r2", kind: "conversation", messageSeq: 9, createdAt: 3, role: "assistant" as const, text: "done" },
      { id: "s1", kind: "system", createdAt: 0 },
    ];
    const messages = adaptTimeline("thr_t", rows);
    expect(messages.map((m) => [m.ref, m.author])).toEqual([["3", "user"], ["9", "assistant"]]);
    expect(messages[0]!.threadId).toBe("thr_t");
    expect(messages[0]!.steps).toBe("- Ran: npm test");
  });
});

describe("switch chains", () => {
  const prompt = buildHandoffPrompt(renderHandoffPacket(conversation(4, 50), opts)!, SRC, "Which code word?");

  it("keeps only the typed message of a handoff prompt, so packets never nest", () => {
    expect(stripHandoff(prompt)).toBe("Which code word?");
    expect(stripHandoff(buildHandoffPrompt(renderHandoffPacket(conversation(2, 20), opts)!, SRC))).toBe("");
    expect(stripHandoff("hello")).toBe("hello");
  });

  it("finds the thread a handoff continues, only at the start of the first message", () => {
    expect(continuedThread(prompt)).toBe(SRC);
    expect(continuedThread(`See Continue from @thread:${SRC}`)).toBeNull();
    const rows = [{ id: "r", kind: "conversation", seq: 1, createdAt: 1, role: "user" as const, text: prompt }];
    expect(continuedThread(firstUserText(rows))).toBe(SRC);
    expect(adaptTimeline("thr_next", rows)[0]!.text).toBe("Which code word?");
  });

  it("a packet built over a chain stays within budget", () => {
    const chain = [...conversation(60, 1_500), ...conversation(60, 1_500).map((m) => ({ ...m, threadId: "thr_next" }))];
    expect(renderHandoffPacket(chain, { ...opts, sourceThreadId: "thr_next" })!.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
  });
});
