import { expect, test } from "bun:test";
import { action, inert, KEYS, reduce, refreshed, type View } from "../src/ui/dash";
import { helpOverlay, palette } from "../src/ui/dash-view";
import type { Row } from "../src/ui/status";

const v: View = { sel: 0, pane: "list", max: false, tree: true, help: false, back: 0 };

test("shift+tab is prev and toggles focus like tab", () => {
  expect(action({ name: "tab", shift: true })).toBe("prev");
  expect(action({ name: "tab" })).toBe("tab");
  expect(reduce(v, "prev", 3)).toEqual({ ...v, pane: "tail" });
  expect(reduce({ ...v, max: true, pane: "tail" }, "prev", 3)).toEqual({ ...v, max: false, pane: "list" });
});

test("left/right pick the list or transcript pane", () => {
  expect(reduce(v, "right", 3).pane).toBe("tail");
  expect(reduce({ ...v, pane: "tail" }, "left", 3).pane).toBe("list");
});

test("in intake, left closes it and right opens an errored rule", () => {
  const i = { ...v, intake: { sel: 0 } };
  expect(reduce(i, "left", 3, 0, 2).intake).toBeUndefined();
  expect(reduce(i, "right", 3, 0, 2, "acme/web:x").intake?.detail).toBe(0);
  expect(reduce({ ...v, intake: { sel: 0, detail: 0, of: "acme/web:x" } }, "left", 3, 0, 2, "acme/web:x").intake).toEqual({ sel: 0 });
});

test("t toggles the embedded tree only in the maximised view and never closes intake or team", () => {
  expect(reduce(v, "tree", 3)).toEqual(v);
  expect(reduce({ ...v, pane: "tail" }, "tree", 3)).toEqual({ ...v, pane: "tail" });
  const max = { ...v, max: true, pane: "tail" as const };
  const hidden = reduce(max, "tree", 3);
  expect(hidden).toEqual({ ...max, tree: false });
  expect(reduce(hidden, "tree", 3)).toEqual(max);
  expect(reduce(hidden, "focus", 3).tree).toBe(false);
  const inTeam = { ...max, team: { sel: 0 } };
  expect(reduce(inTeam, "tree", 3)).toEqual(inTeam);
  const inIntake = { ...max, intake: { sel: 0 } };
  expect(reduce(inIntake, "tree", 3)).toEqual(inIntake);
});

test("right keeps a maximised transcript; left in intake closes help first", () => {
  const max = { ...v, max: true, pane: "tail" as const };
  expect(reduce(max, "right", 3)).toEqual(max);
  const help = { ...v, help: true, intake: { sel: 0 } };
  expect(reduce(help, "left", 3, 0, 2)).toEqual({ ...help, help: false });
});

test("refreshed always sorts tickets by state and keeps the tree flag", () => {
  const row = (id: string, state: string) => ({ id, repo: "acme/web", state, session: "running" }) as unknown as Row;
  const before = [row("A", "waiting"), row("B", "working"), row("C", "unknown")];
  const after = [row("A", "unknown"), row("B", "working"), row("C", "unknown"), row("D", "waiting")];
  const out = refreshed({ ...v, max: true, tree: false }, before, after);
  expect(out.rs.map((r) => r.id)).toEqual(["D", "B", "A", "C"]);
  expect(out.view.tree).toBe(false);
});

test("w switches to the team view and back, exclusive with intake", () => {
  expect(action({ name: "w" })).toBe("team");
  const w = reduce(v, "team", 3);
  expect(w.team).toEqual({ sel: 0 });
  expect(reduce(w, "team", 3).team).toBeUndefined();
  expect(reduce(w, "back", 3).team).toBeUndefined();
  expect(reduce(w, "left", 3).team).toBeUndefined();
  expect(reduce({ ...w, help: true }, "back", 3)).toEqual(w);
  const o = reduce(w, "intake", 3);
  expect([o.team, !!o.intake]).toEqual([undefined, true]);
  const back = reduce(o, "team", 3);
  expect([back.team, back.intake]).toEqual([{ sel: 0 }, undefined]);
  const out = reduce(reduce(o, "back", 3), "back", 3);
  expect([out.team, out.intake, out.pane]).toEqual([undefined, undefined, "list"]);
});

test("in the team view j/k move within the rows and a/o are inert", () => {
  const w = { ...v, team: { sel: 0 } };
  expect(reduce(w, "down", 9, 0, 2).team).toEqual({ sel: 1 });
  expect(reduce(w, "last", 9, 0, 4).team).toEqual({ sel: 3 });
  expect(reduce(w, "up", 9, 0, 4).team).toEqual({ sel: 0 });
  expect(reduce({ ...v, team: { sel: 5 } }, "up", 9, 0, 3).team).toEqual({ sel: 1 });
  expect(reduce(w, "down", 9, 0, 0).team).toEqual({ sel: 0 });
  expect(reduce(w, "down", 9, 0, 2).sel).toBe(0);
  for (const a of ["attach", "open", "copyId", "copyPr", "copyBranch", "copyWorktree"] as const) {
    expect(inert(w, a)).toBe(true);
    expect(inert(v, a)).toBe(false);
    expect(reduce(w, a, 9)).toEqual(w);
  }
});

test("copy keys map without clashes, are inert in team and intake, and appear in help", () => {
  for (const [k, a] of KEYS) expect(action({ name: k })).toBe(a);
  expect([action({ name: "y" }), action({ name: "u" }), action({ name: "b" }), action({ name: "p" })]).toEqual(["copyId", "copyPr", "copyBranch", "copyWorktree"]);
  const max = { ...v, max: true, pane: "tail" as const };
  const inTeam = { ...v, team: { sel: 0 } };
  const inIntake = { ...v, intake: { sel: 0 } };
  const inDetail = { ...v, intake: { sel: 0, detail: 0, of: "acme/web:x" } };
  for (const a of ["attach", "open", "copyId", "copyPr", "copyBranch", "copyWorktree"] as const) {
    expect(inert(v, a)).toBe(false);
    expect(inert(max, a)).toBe(false);
    expect(inert(inTeam, a)).toBe(true);
    expect(inert(inIntake, a)).toBe(true);
    expect(inert(inDetail, a)).toBe(true);
    expect(reduce(v, a, 3)).toEqual(v);
    expect(reduce(max, a, 3)).toEqual(max);
  }
  const blank = Array.from({ length: 24 }, () => [{ t: " ".repeat(80) }]);
  const help = helpOverlay(blank, 80, palette({ NO_COLOR: "1" }))
    .map((l) => l.map((x) => x.t).join(""))
    .join("\n");
  for (const line of ["y          copy ticket ID", "u          copy PR URL", "b          copy branch", "p          copy worktree path"]) expect(help).toContain(line);
});
