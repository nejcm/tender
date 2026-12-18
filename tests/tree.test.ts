import { expect, test } from "bun:test";
import { palette, type Line } from "../src/ui/dash-view";
import { hasPhases, ticketTree, treeLayout, treeView, type TreeNode } from "../src/ui/tree";
import { statusRow as row } from "./helpers";

const leaf = (id: string): TreeNode => ({ id, children: [] });
const text = (line: Line) => line.map((s) => s.t).join("");
const render = (...args: Parameters<typeof treeView>) => treeView(...args).lines;

test("layout centers the root, uses compact 4-row cards, caps columns to siblings, and routes wrapped rows around cards", () => {
  const root = { id: "ticket", children: [{ id: "research", children: [leaf("search")] }, leaf("review"), leaf("docs")] };
  const wide = treeLayout(root, 120);
  expect(wide.cards).toEqual([
    { id: "ticket", x: 43, y: 0, width: 34, height: 4 },
    { id: "research", x: 6, y: 5, width: 34, height: 4 },
    { id: "review", x: 43, y: 5, width: 34, height: 4 },
    { id: "docs", x: 80, y: 5, width: 34, height: 4 },
    { id: "search", x: 43, y: 10, width: 34, height: 4 },
  ]);
  expect(wide.height).toBe(14);
  expect(wide.connectors.map(({ from, to }) => [from, to])).toEqual([["ticket", "research"], ["ticket", "review"], ["ticket", "docs"], ["research", "search"]]);
  expect(treeLayout(root, 200).cards.every((c) => c.width === 34)).toBe(true);
  expect(treeLayout({ id: "ticket", children: [leaf("a"), leaf("b")] }, 80).cards.every((c) => c.width === 34)).toBe(true);
  expect(treeLayout(root, 80).cards.every((c) => c.width === 24)).toBe(true);
  const narrow = treeLayout(root, 40);
  expect(narrow.connectors[1]!.points).toContainEqual({ x: 0, y: 9 });
  for (const layout of [wide, narrow, treeLayout(root, 80), treeLayout(root, 200), treeLayout(root, 12)]) {
    for (const path of layout.connectors) {
      const parent = layout.cards.find((r) => r.id === path.from)!;
      const child = layout.cards.find((r) => r.id === path.to)!;
      expect(path.points[0]).toEqual({ x: parent.x + Math.floor(parent.width / 2), y: parent.y + parent.height - 1 });
      expect(path.points.at(-1)).toEqual({ x: child.x + Math.floor(child.width / 2), y: child.y });
      for (let i = 1; i < path.points.length; i++) {
        const a = path.points[i - 1]!;
        const b = path.points[i]!;
        expect(a.x === b.x || a.y === b.y).toBe(true);
        for (const rect of layout.cards) {
          const hits = a.x === b.x
            ? a.x >= rect.x && a.x < rect.x + rect.width && Math.max(a.y, b.y) > rect.y && Math.min(a.y, b.y) < rect.y + rect.height - 1
            : a.y > rect.y && a.y < rect.y + rect.height - 1 && Math.max(a.x, b.x) >= rect.x && Math.min(a.x, b.x) < rect.x + rect.width;
          expect(hits).toBe(false);
        }
      }
    }
  }
});

test("ticket data preserves session states and reports phases rather than invented agents or tokens", () => {
  const root = ticketTree(row());
  expect(root).toMatchObject({ name: "PER-1", subtitle: "claude · ticket", status: "working", progress: { done: 1, total: 3 } });
  expect(root.children.map((n) => [n.name, n.subtitle, n.status])).toEqual([
    ["Do a", "a", "done"],
    ["Do b", "b", "working"],
    ["Do c", "c", "idle"],
  ]);
  expect(ticketTree(row({ phases: null, session: "ended", state: "ended" }))).toMatchObject({ status: "ended", progress: null, children: [] });
  expect(hasPhases(row())).toBe(true);
  expect(hasPhases(row({ phases: null }))).toBe(false);
  expect(hasPhases(row({ phases: { done: 0, total: 0, items: [] } }))).toBe(false);
  expect(hasPhases(undefined)).toBe(false);
});

test("treeView draws compact cards, shared connectors, status colors and compact progress without phase bars", () => {
  const P = palette({});
  const lines = render(row(), 120, 16, P);
  expect(lines).toHaveLength(9);
  const capture = lines.map(text).join("\n");
  expect(capture).toContain("PER-1");
  expect(capture).toContain("1/3");
  expect(capture).not.toContain("1 / 3");
  expect(capture).not.toContain("0 / 1");
  expect(capture).not.toContain("1 / 1");
  expect(capture).toContain("✓ Done");
  expect(capture).toContain("Working");
  expect(capture).toContain("Todo");
  expect(capture).toContain("╭");
  expect(capture).toContain("┬");
  expect(capture).toContain("┴");
  expect(capture).toContain("╰");
  expect(lines.flat().find((s) => s.t === " ● Working ")?.fg).toBe(P.accent);
  expect(lines.flat().find((s) => s.t === " ✓ Done ")?.fg).toBe(P.ok);
  expect(lines.flat().find((s) => s.t === " ○ Todo ")?.fg).toBe(P.dim);
  expect(render(row({ phases: null }), 120, 16, P)).toEqual([]);
  expect(render(row({ phases: { done: 0, total: 0, items: [] } }), 120, 16, P)).toEqual([]);
  expect(render(undefined, 120, 16, P)).toEqual([]);
});

test("treeView fits 3 phases at 80x24 without clipping and auto-scrolls 20 phases to the active or last done phase", () => {
  const P = palette({});
  const fit80 = render(row(), 80, 9, P);
  expect(fit80).toHaveLength(9);
  const text80 = fit80.map(text).join("\n");
  expect(text80).toContain("PER-1");
  expect(text80).toContain("Do a");
  expect(text80).toContain("Do b");
  expect(text80).toContain("Do c");
  expect(text80).not.toContain("↓ ");

  const many = (active: number, done: number) =>
    row({
      phases: {
        done,
        total: 20,
        items: Array.from({ length: 20 }, (_, i) => ({
          key: `p${i}`,
          title: `Phase ${i}`,
          status: i < done ? "done" : i === active ? "in-progress" : "todo",
          startedAt: null,
          endedAt: null,
        })),
      },
    });

  const mid = render(many(12, 12), 80, 9, P).map(text);
  expect(mid).toHaveLength(9);
  expect(mid[0]).toContain("↑ 12 more · PER-1 · Working · 12/20");
  expect(mid.join("\n")).toContain("Phase 12");
  expect(mid.at(-1)).toContain("↓ 5 more");

  const allDone = render(many(-1, 20), 80, 9, P).map(text);
  expect(allDone[0]).toContain("↑ 18 more · PER-1 · Working · 20/20");
  expect(allDone.join("\n")).toContain("Phase 19");
  expect(allDone.at(-1)).not.toContain("↓ ");

  const allTodo = render(many(-1, 0), 80, 9, P).map(text);
  expect(allTodo[0]).not.toContain("↑ ");
  expect(allTodo.join("\n")).toContain("PER-1");
  expect(allTodo.join("\n")).toContain("Phase 0");
  expect(allTodo.at(-1)).toContain("↓ 17 more");
});

test("treeView fits tiny terminals, strips hostile text, honors NO_COLOR and keeps edges off column 0", () => {
  const hostile = row({ id: "PER-2\x1b[2J", repo: "acme/web‮", waitingFor: "漢字👩‍💻".repeat(40), phases: { done: 0, total: 20, items: Array.from({ length: 20 }, (_, i) => ({ key: `p${i}`, title: `Phase ${i} 漢字👩‍💻`, status: i === 19 ? "in-progress" : "todo", startedAt: null, endedAt: null })) } });
  for (const [width, height] of [[120, 16], [80, 9], [40, 8], [20, 6], [5, 4], [1, 1], [0, 4], [80, 0]])
    for (const P of [palette({}), palette({ NO_COLOR: "1" })]) {
      const lines = render(hostile, width!, height!, P);
      expect(lines.length).toBeLessThanOrEqual(height!);
      for (const line of lines) {
        expect(Bun.stringWidth(text(line))).toBe(width!);
        expect(text(line)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
      }
      if (P.mono) expect(lines.flat().some((s) => s.fg || s.bg)).toBe(false);
    }
  expect(render(hostile, 40, 8, palette({})).map(text).join("\n")).toContain("Phase 19");
  const phases = { done: 0, total: 4, items: Array.from({ length: 4 }, (_, i) => ({ key: `p${i}`, title: `Step ${i}`, status: "todo" as const, startedAt: null, endedAt: null })) };
  for (const width of [40, 100]) for (const line of render(row({ phases }), width, 40, palette({}))) expect(text(line)[0]).toBe(" ");
});

test("NO_COLOR keeps empty progress tracks visible and secondary text dim", () => {
  const spans = render(row(), 120, 16, palette({ NO_COLOR: "1" })).flat();
  expect(spans.some((s) => s.t.includes("░"))).toBe(true);
  expect(spans.find((s) => s.t === "a")?.d).toBe(true);
  expect(spans.find((s) => s.t.includes("1/3"))?.d).toBe(true);
});

test("phases read Todo / Active / Done and an unknown ticket's bar is not red", () => {
  const P = palette({});
  const spans = render(row({ state: "unknown" }), 120, 16, P).flat();
  const capture = spans.map((s) => s.t).join("");
  expect(capture).toContain("◐ Active");
  expect(capture).not.toContain("Working");
  expect(spans.find((s) => s.t.startsWith("███████"))?.fg).toBe(P.idle);

  const agy = render(row({ agent: "antigravity", state: "unknown", idleMs: null }), 120, 16, P).flat();
  const agyText = agy.map((s) => s.t).join("");
  expect(agyText).toContain("? No state");
  expect(agyText).toContain("Do b");
  expect(agy.find((s) => s.t === " ? No state ")?.fg).toBe(P.idle);
});

test("working tickets spin their pill, active phase and edge dot only while a frame is given", () => {
  const P = palette({});
  const at = (frame?: number, r = row()) => render(r, 120, 16, P, frame).map(text).join("\n");
  expect(at(0)).toContain("⠋ Working");
  expect(at(0)).toContain("⠋ Active");
  expect(at(1)).toContain("⠙ Working");
  expect(at(0)).toContain("•");
  expect(at(0)).not.toBe(at(3));
  expect(at()).toContain("● Working");
  expect(at()).not.toContain("•");
  expect(at(0, row({ state: "idle" }))).toBe(at(5, row({ state: "idle" })));
});

test("waiting tickets pulse border and pill; NO_COLOR toggles only the pill", () => {
  const waiting = row({ state: "waiting", waitingFor: "permission" });
  const P = palette({});
  const spans = (frame: number, Q = P) => render(waiting, 120, 16, Q, frame)[0]!;
  expect(spans(0).find((s) => s.t.startsWith("╭"))?.fg).toBe(P.warn);
  expect(spans(8).find((s) => s.t.startsWith("╭"))?.fg).toBe(P.ember);
  const pill = (frame: number, Q: typeof P) => render(waiting, 120, 16, Q, frame).flat().find((s) => s.t === " ◆ Waiting ")!;
  expect([pill(0, P).b, pill(8, P).b]).toEqual([true, false]);
  const mono = palette({ NO_COLOR: "1" });
  expect([pill(0, mono).r, pill(8, mono).r]).toEqual([true, undefined]);
  expect(spans(0, mono)).toEqual(spans(8, mono));
});

test("edges take the tone of the phase they lead to", () => {
  const P = palette({});
  const lines = render(row(), 120, 16, P);
  const tones = (y: number) => new Set(lines[y]!.filter((s) => /[─│╭╮┴┼]/.test(s.t)).map((s) => s.fg));
  expect(tones(4)).toEqual(new Set([P.ok, P.accent, P.faint]));
  expect(lines[5]!.find((s) => s.t.includes("┴"))?.fg).toBe(P.ok);
});

test("roomy layout uses pre-#385 pitch-31 columns with 7-row cards and 3-row gaps, and stays 4-row when narrow", () => {
  const root = { id: "ticket", children: [{ id: "research", children: [leaf("search")] }, leaf("review"), leaf("docs")] };
  const wide = treeLayout(root, 120, true);
  expect(wide.cards).toEqual([
    { id: "ticket", x: 43, y: 0, width: 34, height: 7 },
    { id: "research", x: 6, y: 10, width: 34, height: 7 },
    { id: "review", x: 43, y: 10, width: 34, height: 7 },
    { id: "docs", x: 80, y: 10, width: 34, height: 7 },
    { id: "search", x: 43, y: 20, width: 34, height: 7 },
  ]);
  expect(wide.height).toBe(27);
  const five = { id: "ticket", children: Array.from({ length: 5 }, (_, i) => leaf(`p${i}`)) };
  const at158 = treeLayout(five, 158, true);
  expect(at158.height).toBe(17);
  expect(at158.cards.every((c) => c.width === 28 && c.height === 7)).toBe(true);
  const six = { id: "ticket", children: Array.from({ length: 6 }, (_, i) => leaf(`p${i}`)) };
  const at198 = treeLayout(six, 198, true);
  expect(at198.height).toBe(17);
  expect(at198.cards.every((c) => c.width === 29 && c.height === 7)).toBe(true);
  expect(treeLayout(root, 24, true).cards.every((c) => c.width === 20 && c.height === 4)).toBe(true);
  for (const layout of [wide, at158, at198, treeLayout(root, 160, true), treeLayout(root, 200, true), treeLayout(root, 40, true)]) {
    for (const path of layout.connectors) {
      const parent = layout.cards.find((r) => r.id === path.from)!;
      const child = layout.cards.find((r) => r.id === path.to)!;
      expect(path.points[0]).toEqual({ x: parent.x + Math.floor(parent.width / 2), y: parent.y + parent.height - 1 });
      expect(path.points.at(-1)).toEqual({ x: child.x + Math.floor(child.width / 2), y: child.y });
      for (let i = 1; i < path.points.length; i++) {
        const a = path.points[i - 1]!;
        const b = path.points[i]!;
        expect(a.x === b.x || a.y === b.y).toBe(true);
        for (const rect of layout.cards) {
          const hits = a.x === b.x
            ? a.x >= rect.x && a.x < rect.x + rect.width && Math.max(a.y, b.y) > rect.y && Math.min(a.y, b.y) < rect.y + rect.height - 1
            : a.y > rect.y && a.y < rect.y + rect.height - 1 && Math.max(a.x, b.x) >= rect.x && Math.min(a.x, b.x) < rect.x + rect.width;
          expect(hits).toBe(false);
        }
      }
    }
  }
});

test("treeView switches to roomy 7-row cards at exact boundary maxH >= 17 with subtitles, activity, phase bars, animation, NO_COLOR and auto-scroll", () => {
  const P = palette({});
  const M = palette({ NO_COLOR: "1" });
  const r = row({ pr: "https://github.com/acme/web/pull/42", merge: "held", type: { name: "planned", instructions: "x.md" } });
  const at16 = treeView(r, 160, 16, P);
  expect(at16.lines).toHaveLength(9);
  expect(at16.lines.map(text).join("\n")).not.toContain("1 / 3");
  const at17 = treeView(r, 160, 17, P);
  expect(at17.lines).toHaveLength(17);
  expect(at17.lines.map(text).join("\n")).toContain("1 / 3");
  for (const [w, maxH] of [[160, 18], [200, 20]] as const) {
    for (const Q of [P, M]) {
      const lines = render(r, w, maxH, Q);
      expect(lines).toHaveLength(17);
      for (const l of lines) expect(Bun.stringWidth(text(l))).toBe(w);
      if (Q.mono) expect(lines.flat().some((s) => s.fg || s.bg)).toBe(false);
      const out = lines.map(text).join("\n");
      expect(out).toContain("claude · planned");
      expect(out).toContain("#42 held");
      expect(out).toContain("1 / 3");
      expect(out).toContain("phase · a");
      expect(out).toContain("Completed");
      expect(out).toContain("In progress");
      expect(out).toContain("Not started");
      expect(out).toContain("1 / 1");
      expect(out).toContain("0 / 1");
    }
  }
  const animated = render(r, 160, 18, P, 0).map(text).join("\n");
  expect(animated).toContain("⠋ Working");
  expect(animated).toContain("⠋ Active");
  expect(animated).toContain("•");

  const many = row({
    phases: {
      done: 12,
      total: 20,
      items: Array.from({ length: 20 }, (_, i) => ({
        key: `p${i + 1}`,
        title: `Phase ${i + 1}`,
        status: i < 12 ? "done" : i === 12 ? "in-progress" : "todo",
        startedAt: null,
        endedAt: null,
      })),
    },
  });
  const auto = treeView(many, 160, 18, P);
  expect(auto.offset).toBe(25);
  expect(auto.maxScroll).toBe(29);
  const scrolled = auto.lines.map(text);
  expect(scrolled).toHaveLength(18);
  expect(scrolled[0]).toContain("↑ 10 more · PER-1 · Working · 12/20");
  expect(scrolled.join("\n")).toContain("Phase 13");
  expect(scrolled.at(-1)).toContain("↓ 5 more");

  const top = treeView(many, 160, 18, P, undefined, 0);
  expect(top.offset).toBe(0);
  expect(top.lines.map(text)[0]).not.toContain("↑ ");
  expect(top.lines.map(text).join("\n")).toContain("PER-1");
  expect(top.lines.map(text).join("\n")).toContain("Phase 1");
  expect(top.lines.map(text).at(-1)).toContain("↓ 15 more");

  const bottom = treeView(many, 160, 18, P, undefined, 999);
  expect(bottom.offset).toBe(29);
  expect(bottom.lines.map(text)[0]).toContain("↑ 10 more · PER-1 · Working · 12/20");
  expect(bottom.lines.map(text).join("\n")).toContain("Phase 20");
  expect(bottom.lines.map(text).at(-1)).not.toContain("↓ ");

  const clampedLow = treeView(many, 160, 18, P, undefined, -10);
  expect(clampedLow.offset).toBe(0);
});

const stepped = (steps: { title: string; status: "todo" | "in-progress" | "done" }[] | undefined, status: "todo" | "in-progress" | "done" = "in-progress") =>
  row({ phases: { done: status === "done" ? 1 : 0, total: 1, items: [{ key: "build", title: "Build", status, startedAt: null, endedAt: null, ...(steps && { steps }) }] } });

test("a phase with steps shows done steps out of all and the current step; a done phase shows them all complete", () => {
  const steps = [{ title: "Build", status: "done" as const }, { title: "Review", status: "in-progress" as const }, { title: "Fix", status: "todo" as const }];
  expect(ticketTree(stepped(steps)).children[0]).toMatchObject({ progress: { done: 1, total: 3 }, activity: "Review" });
  expect(ticketTree(stepped([steps[0]!, steps[2]!])).children[0]).toMatchObject({ progress: { done: 1, total: 2 }, activity: "Fix" });
  expect(ticketTree(stepped(steps, "done")).children[0]).toMatchObject({ progress: { done: 3, total: 3 }, activity: "Completed" });
  expect(ticketTree(stepped([{ title: "\u001b[2J\u009b31mFix\u202e", status: "todo" }])).children[0]!.activity).toBe("31mFix");
  const out = render(stepped(steps), 160, 18, palette({})).map(text).join("\n");
  expect(out).toContain("1 / 3");
  expect(out).toContain("Review");
  expect(render(stepped(steps, "done"), 160, 18, palette({})).map(text).join("\n")).toContain("3 / 3");
});

test("steps: [] renders like a phase without steps", () => {
  const P = palette({});
  for (const status of ["todo", "in-progress", "done"] as const) {
    expect(ticketTree(stepped([], status)).children).toEqual(ticketTree(stepped(undefined, status)).children);
    for (const h of [9, 18]) expect(render(stepped([], status), 160, h, P)).toEqual(render(stepped(undefined, status), 160, h, P));
  }
});
