import { expect, it } from "vitest";
import { BOTS_LIST, CURSOR_LIST, THREAD_LIST_KEY, nextThreadList, toggleThreadList } from "../lib/sidebar-toggle";

it("switches to the other list on each click", () => {
  expect(nextThreadList(BOTS_LIST)).toBe(CURSOR_LIST);
  expect(nextThreadList(CURSOR_LIST)).toBe(BOTS_LIST);
});

it("counts automatic as Bots, so the first click hides it", () => {
  expect(nextThreadList("__automatic__")).toBe(CURSOR_LIST);
});

it("sets the other list with the revision it read", async () => {
  const sets: unknown[] = [];
  const preferences = {
    list: async () => ({ preferences: { [THREAD_LIST_KEY]: { value: CURSOR_LIST, revision: 7 } } }),
    set: async (args: unknown) => { sets.push(args); return args; },
  } as unknown as Parameters<typeof toggleThreadList>[0];
  await expect(toggleThreadList(preferences)).resolves.toEqual({ threadList: BOTS_LIST });
  expect(sets).toEqual([{ key: THREAD_LIST_KEY, value: BOTS_LIST, expectedRevision: 7 }]);
});
