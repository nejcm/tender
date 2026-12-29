import { expect, test } from "bun:test";
import { appendTail, headerChips, type TailState } from "../src/ui/dash";
import { type Action, action, filtered, filterKey, inert, KEYS, reduce, refreshed, refused, reselectFilter, unsplit, type View } from "../src/ui/dash/state";
import { HELP_ROWS, helpOverlay, type HelpView, tailView } from "../src/ui/dash/view";
import { palette } from "../src/ui/spans";
import { teamScreen } from "../src/ui/hub";
import { intakeScreen } from "../src/ui/intake";
import type { Row } from "../src/ui/status";
import { boardTask, statusRow } from "./helpers";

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
  const inDetail = { ...v, intake: { sel: 0, detail: 0, of: "acme/web:x" } };
  expect(reduce(inDetail, "left", 3, 0, 2, "acme/web:x").intake).toEqual({ sel: 0 });
  const detailHelp = reduce(inDetail, "help", 3, 0, 2, "acme/web:x");
  expect(detailHelp.help).toBe(true);
  expect(reduce(detailHelp, "back", 3, 0, 2, "acme/web:x")).toEqual(inDetail);
  expect(reduce(detailHelp, "left", 3, 0, 2, "acme/web:x")).toEqual(inDetail);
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
  for (const line of ["y          copy ticket ID", "u          copy PR URL", "b          copy branch", "p          copy worktree path", "/          filter tickets (enter/esc)"]) expect(help).toContain(line);
});

test("filtered matches ID, repo and agent case-insensitively and empty text returns all", () => {
  const rs = [
    statusRow({ id: "PER-1", repo: "acme/web", agent: "claude" }),
    statusRow({ id: "API-2", repo: "acme/api", agent: "codex" }),
    statusRow({ id: "PER-3", repo: "acme/web", agent: "antigravity" }),
  ];
  expect(filtered(rs, undefined)).toBe(rs);
  expect(filtered(rs, "")).toBe(rs);
  expect(filtered(rs, "per").map((r) => r.id)).toEqual(["PER-1", "PER-3"]);
  expect(filtered(rs, "API").map((r) => r.id)).toEqual(["API-2"]);
  expect(filtered(rs, "CODEX").map((r) => r.id)).toEqual(["API-2"]);
  expect(filtered(rs, "anti").map((r) => r.id)).toEqual(["PER-3"]);
  expect(filtered(rs, "zzz")).toEqual([]);
  // A queued or finished task answers to its hub ID as a clone's row does.
  expect(filtered([statusRow({ id: "gh-1", task: "T-12" }), boardTask({ id: "gh-37", task: "T-12" })], "t-12").map((r) => r.id)).toEqual(["gh-1", "gh-37"]);
});

test("filter opens only in list view, swallows action keys while typing, and keeps selection via reselect", () => {
  const rs = [
    statusRow({ id: "PER-1", repo: "acme/web", agent: "claude" }),
    statusRow({ id: "API-2", repo: "acme/api", agent: "codex" }),
    statusRow({ id: "PER-3", repo: "acme/web", agent: "codex" }),
  ];
  expect(action({ name: "/" })).toBe("filter");
  const inTeam = { ...v, team: { sel: 0 } };
  const inIntake = { ...v, intake: { sel: 0 } };
  const inHelp = { ...v, help: true };
  const inMax = { ...v, max: true, pane: "tail" as const };
  expect(inert(inTeam, "filter")).toBe(true);
  expect(inert(inIntake, "filter")).toBe(true);
  expect(inert(v, "filter")).toBe(false);
  expect(reduce(inTeam, "filter", 3)).toEqual(inTeam);
  expect(reduce(inIntake, "filter", 3)).toEqual(inIntake);
  expect(reduce(inHelp, "filter", 3)).toEqual(inHelp);
  expect(reduce(inMax, "filter", 3)).toEqual(inMax);

  let cur = reduce({ ...v, sel: 2, back: 4, pane: "tail" }, "filter", 3);
  expect(cur).toEqual({ ...v, sel: 2, back: 4, pane: "list", filter: { text: "", editing: true } });

  for (const k of [{ name: "q" }, { name: "?" }, { name: "t" }, { name: "a" }, { name: "space" }, { name: "w", shift: true }]) {
    cur = filterKey(cur, k, rs);
  }
  expect(cur.filter).toEqual({ text: "q?ta W", editing: true });
  cur = filterKey(cur, { name: "up" }, rs);
  cur = filterKey(cur, { name: "c", ctrl: true, sequence: "\x03" }, rs);
  cur = filterKey(cur, { name: "q", meta: true }, rs);
  expect(cur.filter).toEqual({ text: "q?ta W", editing: true });

  for (let i = 0; i < 8; i++) cur = filterKey(cur, { name: "backspace" }, rs);
  expect(cur.filter).toEqual({ text: "", editing: true });

  cur = { ...v, sel: 2, back: 4, filter: { text: "", editing: true } };
  for (const ch of ["w", "e", "b"]) cur = filterKey(cur, { name: ch, sequence: ch }, rs);
  expect(cur.filter).toEqual({ text: "web", editing: true });
  expect(cur.sel).toBe(1);
  expect(cur.back).toBe(4);

  const applied = filterKey(cur, { name: "return" }, rs);
  expect(applied.filter).toEqual({ text: "web", editing: false });
  expect(applied.sel).toBe(1);
  expect(reduce(applied, "up", 2).sel).toBe(0);

  const clearedFromNormal = reselectFilter(applied, reduce(applied, "back", 2), rs);
  expect(clearedFromNormal.filter).toBeUndefined();
  expect(clearedFromNormal.sel).toBe(2);
  expect(clearedFromNormal.back).toBe(4);

  const maxWithFilter = reduce(applied, "focus", 2);
  expect(maxWithFilter.max).toBe(true);
  expect(maxWithFilter.filter).toEqual({ text: "web", editing: false });
  const restored = reduce(maxWithFilter, "back", 2);
  expect(restored.max).toBe(false);
  expect(restored.filter).toEqual({ text: "web", editing: false });

  const clearedFromEdit = filterKey(cur, { name: "escape" }, rs);
  expect(clearedFromEdit.filter).toBeUndefined();
  expect(clearedFromEdit.sel).toBe(2);

  const emptyEnter = filterKey({ ...v, filter: { text: "", editing: true } }, { name: "return" }, rs);
  expect(emptyEnter.filter).toBeUndefined();

  const noMatch = filterKey({ ...v, sel: 1, back: 3, filter: { text: "", editing: true } }, { name: "z" }, rs);
  expect(noMatch.sel).toBe(0);
  expect(noMatch.back).toBe(0);

  const afterRefresh = refreshed(applied, rs, [...rs, statusRow({ id: "PER-0", repo: "acme/web", agent: "claude" })]);
  expect(afterRefresh.view.filter).toEqual({ text: "web", editing: false });
  expect(afterRefresh.view.sel).toBe(2);
  expect(afterRefresh.view.back).toBe(4);
  expect(afterRefresh.rs).toHaveLength(4);
});

test("appendTail anchors scrolled-back view across wrapped events and MAX_TAIL trims, and resets on G or ticket change", () => {
  const P = palette({ NO_COLOR: "1" });
  const text = (ls: ReturnType<typeof tailView>["lines"]) => ls.map((l) => l.map((x) => x.t).join(""));
  const ev = (i: number, body = `msg ${i}`) => `12:00:${String(i % 60).padStart(2, "0")} say    ${body}`;
  const tailW = 50;
  const tailH = 4;

  const base = Array.from({ length: 12 }, (_, i) => ev(i));
  const following = appendTail({ path: "/a", lines: base }, v, "/a", false, [ev(12)], tailW, tailH, P);
  expect(following.view.back).toBe(0);
  expect(following.view.unseen).toBeUndefined();
  expect(following.tail.lines).toHaveLength(13);

  let tail: TailState = { path: "/a", lines: base };
  let view: View = { ...v, pane: "tail", back: 4 };
  const beforeRows = text(tailView(tail.lines, tailW, tailH, view.back, P).lines);
  expect(beforeRows).toEqual(["12:00:04 say    msg 4", "12:00:05 say    msg 5", "12:00:06 say    msg 6", "12:00:07 say    msg 7"]);

  const wrapped = ev(12, "word ".repeat(20).trim());
  ({ tail, view } = appendTail(tail, view, "/a", false, [wrapped, ev(13)], tailW, tailH, P));
  expect(text(tailView(tail.lines, tailW, tailH, view.back, P).lines)).toEqual(beforeRows);
  expect(view.unseen).toBe(2);
  expect(view.back).toBeGreaterThan(6);

  ({ tail, view } = appendTail(tail, view, "/a", false, [ev(14)], tailW, tailH, P));
  expect(text(tailView(tail.lines, tailW, tailH, view.back, P).lines)).toEqual(beforeRows);
  expect(view.unseen).toBe(3);

  const downOnce = reduce(view, "down", 3, 100);
  expect(downOnce.back).toBe(view.back - 1);
  expect(downOnce.unseen).toBe(3);

  const jumped = reduce(view, "last", 3, 100);
  expect(jumped.back).toBe(0);
  expect(jumped.unseen).toBeUndefined();

  const stepToZero = reduce({ ...view, back: 1, unseen: 3 }, "down", 3, 100);
  expect(stepToZero.back).toBe(0);
  expect(stepToZero.unseen).toBeUndefined();

  const movedTicket = reduce({ ...v, sel: 0, back: 3, unseen: 5 }, "down", 3, 100);
  expect(movedTicket.sel).toBe(1);
  expect(movedTicket.back).toBe(0);
  expect(movedTicket.unseen).toBeUndefined();

  const rs = [statusRow({ id: "A" }), statusRow({ id: "B" })];
  const kept = refreshed({ ...v, sel: 0, back: 3, unseen: 5 }, rs, rs);
  expect(kept.view.back).toBe(3);
  expect(kept.view.unseen).toBe(5);
  const dropped = refreshed({ ...v, sel: 0, back: 3, unseen: 5 }, rs, [rs[1]!]);
  expect(dropped.view.back).toBe(0);
  expect(dropped.view.unseen).toBeUndefined();

  const switched = appendTail(tail, view, "/b", true, [ev(0)], tailW, tailH, P);
  expect(switched.tail).toEqual({ path: "/b", lines: [ev(0)] });
  expect(switched.view.back).toBe(0);
  expect(switched.view.unseen).toBeUndefined();

  // Trim case: dropping multi-row events above the viewport keeps the visible rows anchored.
  const trimInit = [ev(0, "long ".repeat(20).trim()), ...Array.from({ length: 9 }, (_, i) => ev(i + 1))];
  let trimTail: TailState = { path: "/a", lines: trimInit };
  let trimView: View = { ...v, pane: "tail", back: 3 };
  const trimBefore = text(tailView(trimTail.lines, tailW, tailH, trimView.back, P).lines);
  ({ tail: trimTail, view: trimView } = appendTail(trimTail, trimView, "/a", false, [ev(10, "wrap ".repeat(15).trim()), ev(11)], tailW, tailH, P, undefined, 10));
  expect(trimTail.lines).toHaveLength(10);
  expect(text(tailView(trimTail.lines, tailW, tailH, trimView.back, P).lines)).toEqual(trimBefore);
  expect(trimView.unseen).toBe(2);

  // Trim past the viewed rows clamps back to maxBack so the viewport shows the oldest surviving rows.
  const topView: View = { ...v, pane: "tail", back: 100 };
  const clamped = appendTail({ path: "/a", lines: Array.from({ length: 10 }, (_, i) => ev(i)) }, topView, "/a", false, [ev(10), ev(11)], tailW, tailH, P, undefined, 10);
  expect(clamped.view.back).toBe(6);
  expect(clamped.view.unseen).toBe(2);
  expect(text(tailView(clamped.tail.lines, tailW, tailH, clamped.view.back, P).lines)).toEqual(["12:00:02 say    msg 2", "12:00:03 say    msg 3", "12:00:04 say    msg 4", "12:00:05 say    msg 5"]);
});

test("D6: help rows match action() over KEYS plus g/G/Shift-Tab and / filter, are view-aware, and fit 80x24", () => {
  const produced = new Set<Action>();
  for (const name of KEYS.keys()) {
    const a = action({ name });
    expect(a).toBeDefined();
    produced.add(a!);
  }
  for (const k of [{ name: "g" }, { name: "g", shift: true }, { name: "tab", shift: true }, { name: "/" }, { name: "u", ctrl: true }, { name: "d", ctrl: true }]) {
    const a = action(k);
    expect(a).toBeDefined();
    produced.add(a!);
  }

  for (const view of ["tickets", "team", "intake"] as HelpView[]) {
    const flat = HELP_ROWS[view].flatMap((r) => r.actions);
    expect(new Set(flat).size).toBe(flat.length);
  }

  expect(new Set(HELP_ROWS.tickets.flatMap((r) => r.actions))).toEqual(produced);
  const filterRow = HELP_ROWS.tickets.find((r) => r.actions.includes("filter"));
  expect(filterRow?.key).toContain("/");
  expect(filterRow?.what).toContain("enter");
  expect(filterRow?.what).toContain("esc");

  const rs = [statusRow({ id: "PER-1" })];
  const open = reduce(v, "filter", 1);
  expect(filterKey(open, { name: "a" }, rs).filter).toEqual({ text: "a", editing: true });
  expect(filterKey(filterKey(open, { name: "a" }, rs), { name: "backspace" }, rs).filter).toEqual({ text: "", editing: true });
  expect(filterKey(filterKey(open, { name: "a" }, rs), { name: "return" }, rs).filter).toEqual({ text: "a", editing: false });
  expect(filterKey(filterKey(open, { name: "a" }, rs), { name: "escape" }, rs).filter).toBeUndefined();

  const worksIn = (states: View[], errored?: string) =>
    new Set(
      [...produced].filter(
        (a) =>
          !inert(states[0]!, a) &&
          (a === "quit" || a === "refresh" || states.some((st) => JSON.stringify(reduce(st, a, 3, 5, 3, errored)) !== JSON.stringify(st))),
      ),
    );

  const teamStates: View[] = [{ ...v, team: { sel: 0 } }, { ...v, team: { sel: 1 } }, { ...v, team: { sel: 0 }, help: true }];
  expect(new Set(HELP_ROWS.team.flatMap((r) => r.actions))).toEqual(worksIn(teamStates));

  const intakeStates: View[] = [{ ...v, intake: { sel: 0 } }, { ...v, intake: { sel: 1 } }, { ...v, intake: { sel: 0 }, help: true }];
  expect(new Set(HELP_ROWS.intake.flatMap((r) => r.actions))).toEqual(worksIn(intakeStates, "acme/web:errs"));

  const P = palette({ NO_COLOR: "1" });
  const bases: Record<HelpView, ReturnType<typeof teamScreen>> = {
    tickets: Array.from({ length: 24 }, () => [{ t: " ".repeat(80) }]),
    team: teamScreen({ sessions: [], claims: [], more: false }, 0, "", 0, 80, 24, P),
    intake: intakeScreen(undefined, 0, "", 0, 80, 24, P).lines,
  };
  for (const view of ["tickets", "team", "intake"] as HelpView[]) {
    const rendered = helpOverlay(bases[view], 80, P, view);
    expect(rendered).toHaveLength(24);
    for (const line of rendered) expect(Bun.stringWidth(line.map((x) => x.t).join(""))).toBe(80);
    const body = rendered.map((l) => l.map((x) => x.t).join("")).join("\n");
    expect(rendered.at(-1)!.map((x) => x.t).join("")).toContain("?/esc close help");
    expect(rendered.at(-1)!.map((x) => x.t).join("")).toContain("q quit");
    for (const row of HELP_ROWS[view]) expect(body).toContain(row.what);
    if (view !== "tickets") {
      expect(body).not.toContain("copy ticket ID");
      expect(body).not.toContain("filter tickets");
      expect(body).not.toContain("phase tree");
    }
    const withFlash = helpOverlay(bases[view], 80, P, view, "copied PER-1");
    expect(withFlash.at(-1)!.map((x) => x.t).join("")).toContain("copied PER-1");
    expect(withFlash.at(-1)!.map((x) => x.t).join("")).toContain("?/esc close help");
    expect(withFlash.at(-1)!.map((x) => x.t).join("")).toContain("q quit");
  }
  const errIntake = { timer: "ok" as const, rules: [], errors: 1 };
  const okIntake = { timer: "ok" as const, rules: [], errors: 0 };
  expect(headerChips(undefined, errIntake, undefined, 0, P).short.map((x) => x.t).join("")).toContain("intake ✕1");
  expect(headerChips(undefined, okIntake, undefined, 0, P).short).toEqual([]);
});

test("treeScroll steps from auto-centred offset, clamps to range, and resets on ticket change, t toggle or no overflow", () => {
  expect(action({ name: "pageup" })).toBe("treeUp");
  expect(action({ name: "pagedown" })).toBe("treeDown");
  expect(action({ name: "u", ctrl: true })).toBe("treeUp");
  expect(action({ name: "d", ctrl: true })).toBe("treeDown");

  const max: View = { ...v, max: true, pane: "tail", tree: true };
  const range = { offset: 20, max: 39, step: 9 };

  expect(reduce(v, "treeDown", 3, 50, 0, undefined, range)).toEqual(v);
  expect(reduce({ ...max, tree: false }, "treeDown", 3, 50, 0, undefined, range).treeScroll).toBeUndefined();
  expect(reduce({ ...max, help: true }, "treeDown", 3, 50, 0, undefined, range).treeScroll).toBeUndefined();

  const down = reduce(max, "treeDown", 3, 50, 0, undefined, range);
  expect(down.treeScroll).toBe(29);
  const clampedHigh = reduce(reduce(down, "treeDown", 3, 50, 0, undefined, range), "treeDown", 3, 50, 0, undefined, range);
  expect(clampedHigh.treeScroll).toBe(39);

  const up = reduce(max, "treeUp", 3, 50, 0, undefined, range);
  expect(up.treeScroll).toBe(11);
  const clampedLow = reduce(reduce(up, "treeUp", 3, 50, 0, undefined, range), "treeUp", 3, 50, 0, undefined, range);
  expect(clampedLow.treeScroll).toBe(0);

  expect(reduce(down, "tree", 3).treeScroll).toBeUndefined();
  expect(reduce(down, "focus", 3).treeScroll).toBeUndefined();
  expect(reduce(down, "back", 3).treeScroll).toBeUndefined();
  expect(reduce(down, "tab", 3).treeScroll).toBeUndefined();
  expect(reduce(down, "left", 3).treeScroll).toBeUndefined();
  expect(reduce({ ...down, pane: "list" }, "down", 3).treeScroll).toBeUndefined();
  expect(reduce(down, "treeDown", 3, 50, 0, undefined, { offset: 0, max: 0, step: 9 }).treeScroll).toBeUndefined();

  const rs = [statusRow({ id: "A", repo: "acme/web" }), statusRow({ id: "B", repo: "acme/api" })];
  expect(refreshed(down, rs, rs).view.treeScroll).toBe(29);
  expect(refreshed(down, rs, [rs[1]!]).view.treeScroll).toBeUndefined();
  expect(reselectFilter(down, { ...down, filter: { text: "web", editing: false } }, rs).treeScroll).toBe(29);
  expect(reselectFilter(down, { ...down, filter: { text: "api", editing: false } }, rs).treeScroll).toBeUndefined();
});

const press = (view: View, a: Action, n = 3, past?: number) => reduce(view, a, n, Infinity, 0, undefined, undefined, past);

test("tab goes list, history, transcript and shift+tab back, skipping history where it is not shown", () => {
  const panes = (a: Action, past?: number) => {
    let view = v;
    return Array.from({ length: 3 }, () => (view = press(view, a, 3, past)).pane);
  };
  expect(panes("tab", 5)).toEqual(["history", "tail", "list"]);
  expect(panes("prev", 5)).toEqual(["tail", "history", "list"]);
  expect(panes("tab", 0)).toEqual(["history", "tail", "list"]);
  expect(panes("tab")).toEqual(["tail", "list", "tail"]);
  expect(panes("prev")).toEqual(["tail", "list", "tail"]);
});

test("j k g G move the focused list alone, and the transcript goes back to the active ticket", () => {
  let view = press(press({ ...v, sel: 1, back: 4, unseen: 2 }, "tab", 3, 5), "down", 3, 5);
  expect(view).toMatchObject({ sel: 1, hist: 1, pane: "history", from: "history", back: 0 });
  view = press(view, "last", 3, 5);
  expect([view.sel, view.hist, press(view, "down", 3, 5).hist]).toEqual([1, 4, 4]);
  view = press(view, "right", 3, 5);
  expect(view).toMatchObject({ pane: "tail", sel: 1, hist: 4 });
  expect(view.from).toBeUndefined();
  expect(press(view, "up", 3, 5)).toMatchObject({ sel: 1, hist: 4, back: 1 });
  view = press(view, "left", 3, 5);
  expect(view).toMatchObject({ pane: "history", from: "history" });
  expect(press(view, "filter", 3, 5)).toMatchObject({ pane: "history", from: "history" });
  view = press(press(view, "prev", 3, 5), "up", 3, 5);
  expect(view).toMatchObject({ sel: 0, hist: 4, pane: "list" });
  expect(view.from).toBeUndefined();
  expect(press(press(view, "right", 3, 5), "left", 3, 5).pane).toBe("list");
  expect(press(press(v, "tab", 3, 0), "focus", 3, 0).max).toBe(false);
});

test("losing the history list moves its focus to the tickets and the selection onto one still shown", () => {
  expect(unsplit({ ...v, sel: 1, pane: "history", from: "history", hist: 4, back: 3 }, 3)).toEqual({ ...v, sel: 1, hist: 4 });
  expect(unsplit({ ...v, pane: "tail", from: "history", back: 3 }, 3)).toEqual({ ...v, pane: "tail" });
  expect(unsplit({ ...v, sel: 9 }, 3).sel).toBe(2);
  expect(unsplit({ ...v, sel: 9 }, 0).sel).toBe(0);
  const kept: View = { ...v, sel: 2, pane: "tail", back: 5 };
  expect(unsplit(kept, 3)).toBe(kept);
});

test("a hub task refuses the keys that need its clone and takes the others", () => {
  const no = (i?: Parameters<typeof refused>[1]) => [...new Set(KEYS.values())].filter((a) => refused(a, i));
  expect(no(boardTask())).toEqual(["focus", "attach", "copyBranch", "copyWorktree"]);
  expect(refused("attach", boardTask({ id: "gh-7" }))).toBe("gh-7 has no clone on this machine");
  expect([no(statusRow()), no()]).toEqual([[], []]);
});
