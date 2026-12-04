import { describe, expect, it } from "vitest";
import { normalizeTaskKey, reviewerBot, taskKeysIn } from "../lib/raises";

const bot = (id: string, name: string, settings: Record<string, unknown> = {}) => ({ id, name, settings: settings as never });

describe("the reviewer", () => {
  it("is the one bot named Chief of Staff, unless one bot's settings claim the queue", () => {
    expect(reviewerBot([bot("a", "Design Lead"), bot("b", "chief of staff ")])?.id).toBe("b");
    expect(reviewerBot([bot("a", "Chief of Staff"), bot("b", "Bartholomew", { reviewQueue: true })])?.id).toBe("b");
    // Two candidates name nobody rather than guess.
    expect(reviewerBot([bot("a", "Chief of Staff"), bot("b", "Chief of Staff")])).toBeNull();
    expect(reviewerBot([bot("a", "Ops", { reviewQueue: true }), bot("b", "Eng", { reviewQueue: true })])).toBeNull();
    expect(reviewerBot([bot("a", "Chief")])).toBeNull();
  });
});

describe("task keys", () => {
  it("accepts BB Task keys only and finds every key a message names", () => {
    expect(normalizeTaskKey(" grail-712 ")).toBe("GRAIL-712");
    expect(normalizeTaskKey("fix the webhook")).toBeNull();
    expect(taskKeysIn("GRAIL-712 and BOT-48, again GRAIL-712; not grail-9")).toEqual(["GRAIL-712", "BOT-48"]);
  });
});
