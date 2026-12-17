import { expect, test } from "bun:test";
import { palette, type Line } from "../src/ui/dash-view";
import { hasPhases, renderTree, ticketTree, treeLayout, type TreeNode } from "../src/ui/tree";
import { statusRow as row } from "./helpers";

const leaf = (id: string): TreeNode => ({ id, children: [] });
const text = (line: Line) => line.map((s) => s.t).join("");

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

test("renderTree draws compact cards, shared connectors, status colors and compact progress without phase bars", () => {
  const P = palette({});
  const lines = renderTree(row(), 120, 16, P);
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
  expect(renderTree(row({ phases: null }), 120, 16, P)).toEqual([]);
  expect(renderTree(row({ phases: { done: 0, total: 0, items: [] } }), 120, 16, P)).toEqual([]);
  expect(renderTree(undefined, 120, 16, P)).toEqual([]);
});

test("renderTree fits 3 phases at 80x24 without clipping and auto-scrolls 20 phases to the active or last done phase", () => {
  const P = palette({});
  const fit80 = renderTree(row(), 80, 9, P);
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

  const mid = renderTree(many(12, 12), 80, 9, P).map(text);
  expect(mid).toHaveLength(9);
  expect(mid[0]).toContain("↑ 12 more · PER-1 · Working · 12/20");
  expect(mid.join("\n")).toContain("Phase 12");
  expect(mid.at(-1)).toContain("↓ 5 more");

  const allDone = renderTree(many(-1, 20), 80, 9, P).map(text);
  expect(allDone[0]).toContain("↑ 18 more · PER-1 · Working · 20/20");
  expect(allDone.join("\n")).toContain("Phase 19");
  expect(allDone.at(-1)).not.toContain("↓ ");

  const allTodo = renderTree(many(-1, 0), 80, 9, P).map(text);
  expect(allTodo[0]).not.toContain("↑ ");
  expect(allTodo.join("\n")).toContain("PER-1");
  expect(allTodo.join("\n")).toContain("Phase 0");
  expect(allTodo.at(-1)).toContain("↓ 17 more");
});

test("renderTree fits tiny terminals, strips hostile text, honors NO_COLOR and keeps edges off column 0", () => {
  const hostile = row({ id: "PER-2\x1b[2J", repo: "acme/web‮", waitingFor: "漢字👩‍💻".repeat(40), phases: { done: 0, total: 20, items: Array.from({ length: 20 }, (_, i) => ({ key: `p${i}`, title: `Phase ${i} 漢字👩‍💻`, status: i === 19 ? "in-progress" : "todo", startedAt: null, endedAt: null })) } });
  for (const [width, height] of [[120, 16], [80, 9], [40, 8], [20, 6], [5, 4], [1, 1], [0, 4], [80, 0]])
    for (const P of [palette({}), palette({ NO_COLOR: "1" })]) {
      const lines = renderTree(hostile, width!, height!, P);
      expect(lines.length).toBeLessThanOrEqual(height!);
      for (const line of lines) {
        expect(Bun.stringWidth(text(line))).toBe(width!);
        expect(text(line)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
      }
      if (P.mono) expect(lines.flat().some((s) => s.fg || s.bg)).toBe(false);
    }
  expect(renderTree(hostile, 40, 8, palette({})).map(text).join("\n")).toContain("Phase 19");
  const phases = { done: 0, total: 4, items: Array.from({ length: 4 }, (_, i) => ({ key: `p${i}`, title: `Step ${i}`, status: "todo" as const, startedAt: null, endedAt: null })) };
  for (const width of [40, 100]) for (const line of renderTree(row({ phases }), width, 40, palette({}))) expect(text(line)[0]).toBe(" ");
});

test("NO_COLOR keeps empty progress tracks visible and secondary text dim", () => {
  const spans = renderTree(row(), 120, 16, palette({ NO_COLOR: "1" })).flat();
  expect(spans.some((s) => s.t.includes("░"))).toBe(true);
  expect(spans.find((s) => s.t === "a")?.d).toBe(true);
  expect(spans.find((s) => s.t.includes("1/3"))?.d).toBe(true);
});

test("phases read Todo / Active / Done and an unknown ticket's bar is not red", () => {
  const P = palette({});
  const spans = renderTree(row({ state: "unknown" }), 120, 16, P).flat();
  const capture = spans.map((s) => s.t).join("");
  expect(capture).toContain("◐ Active");
  expect(capture).not.toContain("Working");
  expect(spans.find((s) => s.t.startsWith("███████"))?.fg).toBe(P.idle);

  const agy = renderTree(row({ agent: "antigravity", state: "unknown", idleMs: null }), 120, 16, P).flat();
  const agyText = agy.map((s) => s.t).join("");
  expect(agyText).toContain("? No state");
  expect(agyText).toContain("Do b");
  expect(agy.find((s) => s.t === " ? No state ")?.fg).toBe(P.idle);
});

test("working tickets spin their pill, active phase and edge dot only while a frame is given", () => {
  const P = palette({});
  const at = (frame?: number, r = row()) => renderTree(r, 120, 16, P, frame).map(text).join("\n");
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
  const spans = (frame: number, Q = P) => renderTree(waiting, 120, 16, Q, frame)[0]!;
  expect(spans(0).find((s) => s.t.startsWith("╭"))?.fg).toBe(P.warn);
  expect(spans(8).find((s) => s.t.startsWith("╭"))?.fg).toBe(P.ember);
  const pill = (frame: number, Q: typeof P) => renderTree(waiting, 120, 16, Q, frame).flat().find((s) => s.t === " ◆ Waiting ")!;
  expect([pill(0, P).b, pill(8, P).b]).toEqual([true, false]);
  const mono = palette({ NO_COLOR: "1" });
  expect([pill(0, mono).r, pill(8, mono).r]).toEqual([true, undefined]);
  expect(spans(0, mono)).toEqual(spans(8, mono));
});

test("edges take the tone of the phase they lead to", () => {
  const P = palette({});
  const lines = renderTree(row(), 120, 16, P);
  const tones = (y: number) => new Set(lines[y]!.filter((s) => /[─│╭╮┴┼]/.test(s.t)).map((s) => s.fg));
  expect(tones(4)).toEqual(new Set([P.ok, P.accent, P.faint]));
  expect(lines[5]!.find((s) => s.t.includes("┴"))?.fg).toBe(P.ok);
});
