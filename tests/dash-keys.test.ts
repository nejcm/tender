import { expect, test } from "bun:test";
import { action, reduce, refreshed, type View } from "../src/ui/dash";
import type { Row } from "../src/ui/status";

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

test("a state change does not reorder tickets while the tree is open", () => {
  const row = (id: string, state: string) => ({ id, repo: "acme/web", state, session: "running" }) as unknown as Row;
  const before = [row("A", "waiting"), row("B", "working"), row("C", "unknown")];
  const after = [row("A", "unknown"), row("B", "working"), row("C", "unknown"), row("D", "waiting")];
  const tree = refreshed({ ...v, tree: { sel: 0, detail: false } }, before, after);
  expect(tree.rs.map((r) => r.id)).toEqual(["A", "B", "C", "D"]);
  expect(reduce(tree.view, "tab", tree.rs.length).sel).toBe(1);
  expect(refreshed(v, before, after).rs.map((r) => r.id)).toEqual(["D", "B", "A", "C"]);
});

test("right keeps a maximised transcript; left in intake closes help first", () => {
  const max = { ...v, max: true, pane: "tail" as const };
  expect(reduce(max, "right", 3)).toEqual(max);
  const help = { ...v, help: true, intake: { sel: 0 } };
  expect(reduce(help, "left", 3, 0, [], 2)).toEqual({ ...help, help: false });
});

test("leaving the tree re-sorts the kept order", () => {
  const row = (id: string, state: string) => ({ id, repo: "acme/web", state, session: "running" }) as unknown as Row;
  const kept = [row("A", "unknown"), row("B", "waiting")];
  expect(refreshed(v, kept, kept).rs.map((r) => r.id)).toEqual(["B", "A"]);
});
