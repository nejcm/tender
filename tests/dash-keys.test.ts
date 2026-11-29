import { expect, test } from "bun:test";
import { action, reduce, type View } from "../src/ui/dash";

const v: View = { sel: 0, pane: "list", max: false, help: false, back: 0 };

test("shift+tab is prev; in the tree it steps back and wraps", () => {
  expect(action({ name: "tab", shift: true })).toBe("prev");
  expect(action({ name: "tab" })).toBe("tab");
  const tree = { ...v, tree: { sel: 2, detail: false } };
  expect(reduce(tree, "prev", 3).sel).toBe(2);
  expect(reduce({ ...tree, sel: 2 }, "tab", 3).sel).toBe(0);
});

test("left/right pick the list or transcript pane", () => {
  expect(reduce(v, "right", 3).pane).toBe("tail");
  expect(reduce({ ...v, pane: "tail" }, "left", 3).pane).toBe("list");
});

test("in intake, left closes it and right opens an errored rule", () => {
  const i = { ...v, intake: { sel: 0 } };
  expect(reduce(i, "left", 3, 0, [], 2).intake).toBeUndefined();
  expect(reduce(i, "right", 3, 0, [], 2, "acme/web:x").intake?.detail).toBe(0);
  expect(reduce({ ...v, intake: { sel: 0, detail: 0, of: "acme/web:x" } }, "left", 3, 0, [], 2, "acme/web:x").intake).toEqual({ sel: 0 });
});
