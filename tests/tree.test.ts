import { expect, test } from "bun:test";
import { palette, type Line } from "../src/ui/dash-view";
import type { PhaseItem } from "../src/ui/status";
import { hasPhases, motionOf, treeView } from "../src/ui/tree";
import { statusRow as row } from "./helpers";

const P = palette({});
const M = palette({ NO_COLOR: "1" });
const text = (line: Line) => line.map((s) => s.t).join("");
const render = (...args: Parameters<typeof treeView>) => treeView(...args).lines;
const shown = (...args: Parameters<typeof treeView>) => render(...args).map((l) => text(l).trimEnd());
const phase = (title: string, status: PhaseItem["status"], over: Partial<PhaseItem> = {}): PhaseItem => ({ key: title, title, status, startedAt: null, endedAt: null, ...over });
const many = (active: number, done: number, title = "Phase") =>
  row({ phases: { done, total: 20, items: Array.from({ length: 20 }, (_, i) => phase(`${title} ${i}`, i < done ? "done" : i === active ? "in-progress" : "todo")) } });

test("the tree is one row per phase, each in its status tone, and empty without phases", () => {
  const lines = render(row(), 60, 16, P);
  expect(shown(row(), 60, 16, P)).toEqual(["├─ ✓ Do a", "├─ ◐ Do b", "╰─ ○ Do c"]);
  const tones = (y: number) => [...new Set(lines[y]!.filter((s) => /[├╰─✓◐○]/.test(s.t)).map((s) => s.fg))];
  expect([tones(0), tones(1), tones(2)]).toEqual([[P.ok], [P.accent], [P.faint]]);
  expect(lines[1]!.find((s) => s.t === "Do b")).toMatchObject({ fg: P.accent, b: true });
  for (const r of [undefined, row({ phases: null }), row({ phases: { done: 0, total: 0, items: [] } })]) {
    expect(render(r, 60, 16, P)).toEqual([]);
    expect(hasPhases(r)).toBe(false);
  }
  expect(hasPhases(row())).toBe(true);
});

test("a tree too tall for its rows scrolls to the active or last done phase and counts what is hidden", () => {
  const mid = shown(many(12, 12), 60, 9, P);
  expect(mid).toHaveLength(9);
  expect(mid[0]).toBe("│  ↑ 9 more");
  expect(mid).toContain("├─ ◐ Phase 12");
  expect(mid.at(-1)).toBe("│  ↓ 4 more");

  const allDone = shown(many(-1, 20), 60, 9, P);
  expect([allDone[0], allDone.at(-1)]).toEqual(["│  ↑ 12 more", "╰─ ✓ Phase 19"]);
  const allTodo = shown(many(-1, 0), 60, 9, P);
  expect([allTodo[0], allTodo.at(-1)]).toEqual(["├─ ○ Phase 0", "│  ↓ 12 more"]);
  for (let active = 0; active < 20; active++) for (const h of [1, 2, 3, 5, 9]) expect(shown(many(active, active), 60, h, P)).toContain(`${active === 19 ? "╰" : "├"}─ ◐ Phase ${active}`);

  expect(treeView(many(12, 12), 60, 9, P)).toMatchObject({ offset: 8, maxScroll: 11 });
  expect(treeView(many(12, 12), 60, 9, P, undefined, 999).offset).toBe(11);
  expect(treeView(many(12, 12), 60, 9, P, undefined, -10).offset).toBe(0);
  expect(shown(many(12, 12), 60, 9, P, undefined, 0)[0]).toBe("├─ ✓ Phase 0");
});

test("every tree row is exactly its width, free of control characters, and colourless under NO_COLOR", () => {
  const hostile = many(19, 0, "漢字👩‍💻\x1b[2J‮");
  hostile.phases!.items[19]!.steps = [{ title: "\u001b[2J\u009b31mFix\u202e", status: "todo" }];
  for (const [width, height] of [[120, 16], [40, 8], [20, 6], [5, 4], [1, 1], [0, 4], [80, 0]])
    for (const Q of [P, M])
      for (const frame of [undefined, 3]) {
        const lines = render(hostile, width!, height!, Q, frame);
        expect(lines.length).toBeLessThanOrEqual(height!);
        for (const line of lines) {
          expect(Bun.stringWidth(text(line))).toBe(width!);
          expect(text(line)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
        }
        if (Q.mono) expect(lines.flat().some((s) => s.fg || s.bg)).toBe(false);
      }
  const mono = render(row(), 60, 16, M).flat();
  expect(mono.find((s) => s.t === "Do b")?.b).toBe(true);
  expect(mono.find((s) => s.t === "Do c")?.d).toBe(true);
});

test("a working ticket spins its active phase and runs a dot down to it only while a frame is given", () => {
  const at = (frame?: number, r = row()) => shown(r, 60, 16, P, frame);
  expect(at()).toEqual(["├─ ✓ Do a", "├─ ◐ Do b", "╰─ ○ Do c"]);
  expect(at(0)).toEqual(["•─ ✓ Do a", "├─ ⠋ Do b", "╰─ ○ Do c"]);
  expect(at(1)).toEqual(["├─ ✓ Do a", "•─ ⠙ Do b", "╰─ ○ Do c"]);
  expect(at(2)).toEqual(["├─ ✓ Do a", "├• ⠹ Do b", "╰─ ○ Do c"]);
  for (const state of ["idle", "waiting"] as const) expect(at(0, row({ state }))).toEqual(at(undefined));
  expect([motionOf(row()), motionOf(row({ state: "waiting" })), motionOf(row({ state: "question" })), motionOf(row({ state: "idle" }))]).toEqual(["spin", "pulse", "pulse", undefined]);
});

test("a phase with steps shows done steps out of all and the current step; a done phase shows them all complete", () => {
  const steps = [{ title: "Build", status: "done" as const }, { title: "Review", status: "in-progress" as const }, { title: "Fix", status: "todo" as const }];
  const one = (status: PhaseItem["status"], s?: PhaseItem["steps"]) => shown(row({ phases: { done: 0, total: 1, items: [phase("Ship", status, s && { steps: s })] } }), 60, 9, P);
  expect(one("in-progress", steps)).toEqual(["╰─ ◐ Ship  1/3  Review"]);
  expect(one("in-progress", [steps[0]!, steps[2]!])).toEqual(["╰─ ◐ Ship  1/2  Fix"]);
  expect(one("done", steps)).toEqual(["╰─ ✓ Ship  3/3"]);
  for (const status of ["todo", "in-progress", "done"] as const) expect(one(status, [])).toEqual(one(status));
});
