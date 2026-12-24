import { expect, test } from "bun:test";
import { authChip, card, chips, clip, counts, cut, detail, event, layout, type Line, meter, type Model, palette, screen, scroll, segments, sortRows, tailView, wrap } from "../src/ui/dash-view";
import { hubChip } from "../src/ui/hub";
import { boardTask as task, statusRow as row } from "./helpers";
import { label, type PhaseItem } from "../src/ui/status";

const C = palette({});
const M = palette({ NO_COLOR: "1" });
const text = (l: Line) => l.map((x) => x.t).join("");
const W = (l: Line) => Bun.stringWidth(text(l));
const ctx = { now: Date.UTC(2026, 10, 12, 12), wt: "/home/u/agent-ws/acme/web/PER-1", home: "/home/u" };
const items = (n: number, done: number): PhaseItem[] => Array.from({ length: n }, (_, i) => ({ key: `p${i}`, title: `Phase ${i}`, status: i < done ? "done" : i === done ? "in-progress" : "todo", startedAt: null, endedAt: null }));
const cols = (id: number, pr = 0) => ({ id, pr });
const model = (over: Partial<Model> = {}): Model => ({ rs: [row()], sel: 0, pane: "list", max: false, tree: true, help: false, back: 0, host: "box", at: "12:00:00", every: 2, msg: "", events: [], empty: "no transcript yet", ctx, ...over });

test("NO_COLOR drops every colour", () => {
  expect(C.mono).toBe(false);
  expect(C.accent).toMatch(/^#[0-9a-f]{6}$/);
  expect(M).toEqual({ mono: true });
  expect(palette({ NO_COLOR: "" }).mono).toBe(false);
  const all = screen(model({ help: true }), 120, 30, M).lines.flat();
  expect(all.some((x) => x.fg || x.bg)).toBe(false);
  expect(all.some((x) => x.r) && all.some((x) => x.d) && all.some((x) => x.b)).toBe(true);
});

test("a meter always spans exactly the width, and only 0 and all read as empty and full", () => {
  const full = (d: number, n: number, w: number) => meter(C, "ok", d, n, w).find((x) => x.fg === C.ok)?.t.length ?? 0;
  expect([full(0, 5, 10), full(5, 5, 10), full(1, 3, 10), full(9, 3, 4), full(-1, 3, 4), full(0, 0, 6)]).toEqual([0, 10, 3, 4, 0, 0]);
  expect([full(1, 200, 10), full(199, 200, 10)]).toEqual([1, 9]);
  for (const P of [C, M]) for (const [d, n, w] of [[1, 3, 7], [2, 7, 13], [19, 20, 18], [0, 0, 3], [1, 2, 1], [3, 5, 0]]) expect(W(meter(P, "ok", d!, n!, w!))).toBe(w!);
  expect(text(meter(M, "ok", 1, 2, 4))).toBe("━━──");
});

test("clip, cut and wrap work in display columns", () => {
  const l: Line = [{ t: "ab", fg: "#111111" }, { t: "漢字テスト" }];
  expect(text(clip(l, 7))).toBe("ab漢字…");
  expect(W(clip(l, 7))).toBe(7);
  expect(text(clip(l, 20))).toBe("ab漢字テスト" + " ".repeat(8));
  expect(clip(l, 0)).toEqual([]);
  expect(cut(l, 3).map(text)).toEqual(["ab ", " 字テスト"]);
  expect(cut(l, 4).map(text)).toEqual(["ab漢", "字テスト"]);
  expect(wrap("one two three four", 9)).toEqual(["one two", "three", "four"]);
  expect(wrap("x".repeat(10), 4)).toEqual(["xxxx", "xxxx", "xx"]);
  expect(wrap("漢字テスト", 5)).toEqual(["漢字", "テス", "ト"]);
  expect(wrap("", 4)).toEqual([""]);
  expect(wrap("abc", 0)).toEqual([]);
});

test("sorting puts waiting then question first and orders by state then ID; counts label orphans apart", () => {
  const rs = [row({ id: "Q", state: "question" }), row({ id: "B", state: "ended", session: "ended" }), row({ id: "C", state: "ended", session: "orphan" }), row({ id: "Z", state: "waiting" }), row({ id: "A", state: "idle" }), row({ id: "B", state: "working" }), row({ id: "A", state: "working" }), row({ id: "U", state: "unknown" }), row({ id: "H", state: "ended", session: "handoff" })];
  expect(sortRows(rs).map((r) => `${r.id}:${label(r)}`)).toEqual(["Z:waiting", "Q:question", "A:working", "B:working", "A:idle", "U:unknown", "H:handoff", "C:orphan", "B:ended"]);
  expect(counts(rs)).toEqual({ waiting: 1, question: 1, parked: 0, working: 2, idle: 1, unknown: 1, handoff: 1, orphan: 1, ended: 1 });
  expect(text(chips(rs, C, false))).toBe(" ◆ 1 waiting  ◇ 1 question  ● 2 working  ○ 1 idle  ? 1 unknown  ◐ 1 handoff  ◌ 1 orphan  ✕ 1 ended ");
  expect(text(chips(rs.filter((r) => r.id !== "H"), C, false))).not.toContain("handoff");
  for (const compact of [true, false]) expect(chips([], C, compact)).toEqual([]);
  expect(text(chips([row({ state: "question" })], C, true))).toBe(" ◇1 ");
  const waiting = chips([row({ state: "waiting" })], C, false)[0]!;
  expect([waiting.bg, waiting.b]).toEqual([C.warn, true]);
});

test("cards are exactly the width in every variant, hostile text included", () => {
  const hostile = row({ id: "PER-2", repo: "\x1b]52;c;ZXZpbA==\x07acme/web‮", state: "waiting", waitingFor: "permission " + "漢".repeat(50) });
  const variants = [row(), hostile, row({ phases: null }), row({ session: "orphan", state: "ended" }), row({ session: "ended", state: "ended", phases: { done: 2, total: 2, items: items(2, 2) } }), row({ id: "漢字テスト漢字テスト漢字テスト" })];
  for (const r of variants)
    for (const n of [40, 36, 98, 20, 3])
      for (const two of [true, false])
        for (const sel of ["on", "quiet", false] as const) {
          const ls = card(r, n, two, sel, C, cols(8));
          expect(ls).toHaveLength(two ? 2 : 1);
          for (const l of ls) {
            expect(W(l)).toBe(n);
            expect(text(l)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
          }
        }
  const [a, b] = card(row(), 40, true, "on", C, cols(6));
  expect(text(a!)).toMatch(/^▌● PER-1   acme\/web\s+claude $/);
  expect(text(b!)).toMatch(/^▌  ━+ +1\/3 +5s +1h00m $/);
  expect(a!.every((x) => x.bg === C.sel)).toBe(true);
  expect(text(card(row({ session: "orphan", state: "ended" }), 40, false, false, C, cols(5))[0]!)).toStartWith(" ◌ PER-1");
  expect(text(card(row({ phases: null }), 40, false, false, C, cols(5))[0]!)).toMatch(/ - $/);
  expect(card(row(), 40, true, "on", M, cols(5)).flat().every((x) => !x.bg)).toBe(true);
});

test("card lines keep the exact pane width for every state and long idle/runtime strings", () => {
  const states = [{ state: "working" }, { state: "waiting", waitingFor: "permission" }, { state: "idle" }, { state: "unknown" }, { session: "orphan", state: "ended" }, { session: "ended", state: "ended" }] as const;
  const times = [[720_000, 7_200_000], [59_000, 360_000_000], [86_340_000, 8_639_000_000], [null, null]] as const;
  for (const st of states)
    for (const [idleMs, runtimeMs] of times)
      for (const n of [36, 37, 38, 39, 40, 98])
        for (const two of [true, false])
          for (const sel of ["on", "quiet", false] as const)
            for (const l of card(row({ ...st, idleMs, runtimeMs, phases: { done: 3, total: 3, items: items(3, 3) } }), n, two, sel, C, cols(6))) expect(W(l)).toBe(n);
  expect(text(card(row({ idleMs: 720_000, runtimeMs: 7_200_000, phases: { done: 3, total: 3, items: items(3, 3) } }), 39, true, false, C, cols(6))[1]!)).toBe("   ━━━━━━━━━━━━━━━   3/3    12m  2h00m ");
});

test("layout picks wide, narrow, tiny or max and never hands out more rows than the body", () => {
  expect(layout(160, 45, 7, false, 12)).toEqual({ mode: "wide", body: 43, listW: 51, listH: 43, histH: 0, detailH: 14, tailH: 29, cardH: 2 });
  expect(layout(200, 50, 7, false, 12)).toMatchObject({ mode: "wide", listW: 64 });
  expect(layout(120, 36, 7, false, 40)).toMatchObject({ mode: "wide", listW: 42, detailH: 20, tailH: 14 });
  expect(layout(120, 12, 7, false, 10).cardH).toBe(1);
  expect(layout(100, 30, 7, false, 12)).toMatchObject({ mode: "narrow", listH: 9, detailH: 12, tailH: 7 });
  expect(layout(40, 10, 7, false, 12)).toMatchObject({ mode: "tiny", listH: 4, tailH: 4 });
  expect(layout(160, 45, 7, true, 12)).toEqual({ mode: "max", body: 43, listW: 160, listH: 0, histH: 0, detailH: 12, tailH: 31, cardH: 1 });
  expect(layout(80, 24, 7, true, 30)).toEqual({ mode: "max", body: 22, listW: 80, listH: 0, histH: 0, detailH: 11, tailH: 11, cardH: 1 });
  for (const [w, h] of [[160, 45], [100, 30], [40, 10], [1, 1], [0, 0], [200, 3], [60, 13]]) {
    const l = layout(w!, h!, 3, false, 30);
    expect(l.mode === "wide" ? l.listH : l.listH + l.detailH + l.tailH).toBe(l.body);
    expect(Math.min(l.listH, l.detailH, l.tailH)).toBeGreaterThanOrEqual(0);
    const m = layout(w!, h!, 3, true, 30);
    expect(m.detailH + m.tailH).toBe(m.body);
    expect(Math.min(m.detailH, m.tailH)).toBeGreaterThanOrEqual(0);
  }
  expect(scroll(0, 5, 3)).toBe(0);
  expect(scroll(4, 5, 3)).toBe(2);
  expect(scroll(2, 10, 3)).toBe(1);
});

test("detail shows title, meta, phase strip and checklist, and degrades to fit", () => {
  const r = row({ state: "waiting", waitingFor: "permission: Bash", merge: "held", startedAt: ctx.now - 3_600_000 });
  const full = detail(r, 80, Infinity, ctx, C).map(text);
  expect(full[0]).toBe("PER-1  acme/web   claude   ◆ waiting  permission: Bash");
  expect(full.join("\n")).toContain("PR       #4 held");
  expect(full.join("\n")).toContain("worktree ~/agent-ws/acme/web/PER-1");
  expect(full.join("\n")).toContain("branch   agent/PER-1");
  expect(full.slice(-5)).toEqual(["PHASES  1/3  33%", expect.stringMatching(/^━+ ━+ ━+$/), "✓ Do a", "◐ Do b", "○ Do c"]);
  expect(detail(r, 120, Infinity, ctx, C).length).toBeLessThan(full.length);
  expect(full.join("\n")).not.toContain("type ");
  for (const n of [40, 80, 120]) expect(detail(row({ type: { name: "docs", instructions: "/home/u/agents/tender/instructions/docs.md" } }), n, Infinity, ctx, C).map(text)).toContain("type     docs  ~/agents/tender/instructions/docs.md");
  const small = detail(r, 80, 4, ctx, C).map(text);
  expect(small).toEqual([full[0], "PHASES  1/3  33%", expect.stringMatching(/^━/), "+3 more"]);
  expect(detail(r, 80, 0, ctx, C)).toEqual([]);
  expect(detail(undefined, 80, 5, ctx, C).map(text)).toEqual(["no ticket selected"]);
  expect(detail(row({ phases: null }), 80, Infinity, ctx, C).map(text).at(-1)).toBe("PHASES  none reported — agent writes .tender/run/phases.json");
  const one = detail(row({ phases: { done: 0, total: 1, items: items(1, 0) } }), 80, Infinity, ctx, C).map(text);
  expect(one.slice(-3)).toEqual(["PHASES  0/1  0%", "━".repeat(80), "◐ Phase 0"]);
  const orphan = detail(row({ session: "orphan", state: "ended" }), 80, 1, ctx, C).map(text);
  expect(orphan[0]).toContain("◌ orphan");
  const runningTool = detail(row({ state: "working", tool: { name: "Bash", since: ctx.now - 360_000, ageMs: 360_000 } }), 80, 1, ctx, C).map(text);
  expect(runningTool[0]).toBe("PER-1  acme/web   claude   ● working  tool running 6m");
});

test("the wide detail pane is as tall as its text at its own width, not the terminal's", () => {
  const r = row({ phases: { done: 2, total: 6, items: items(6, 2) } });
  for (const n of [110, 120, 138, 160]) {
    const lines = screen(model({ rs: [r] }), n, 50, C).lines.map(text);
    const top = lines.findIndex((l) => l.includes("╭─ detail "));
    const left = lines[top]!.indexOf("╭─ detail ");
    const end = lines.findIndex((l) => l.includes("╭─ transcript "));
    expect(lines.slice(top + 1, end - 1).map((l) => l.slice(left + 2, -2).trimEnd())).toEqual(detail(r, n - left - 4, Infinity, ctx, C).map((l) => text(l).trimEnd()));
  }
});

test("the reason leads the detail fields, a missing PR takes no cell, and fields share column edges", () => {
  const r = row({ session: "orphan", state: "ended", reason: "process gone", pr: null });
  for (const n of [142, 90, 60, 40]) {
    const ls = detail(r, n, Infinity, ctx, C).map(text);
    expect(ls[2]).toBe("why      process gone");
    expect(ls.join("\n")).not.toContain("PR ");
    expect(ls.join("\n")).not.toContain("started");
  }
  const [fields, paths] = detail(row({ startedAt: ctx.now }), 142, Infinity, ctx, C).map(text).filter((l) => /^(runtime|branch)/.test(l));
  expect(paths!.indexOf("worktree")).toBe(fields!.indexOf("started"));
});

test("20 phases scroll the checklist to the current one with +N more", () => {
  const r = row({ phases: { done: 12, total: 20, items: items(20, 12) } });
  const ls = detail(r, 60, 12, ctx, C).map(text);
  expect(ls).toHaveLength(12);
  expect(ls.slice(-5)).toEqual(["✓ Phase 11", "◐ Phase 12", "○ Phase 13", "○ Phase 14", "+16 more (11 above, 5 below)"]);
  expect(detail(r, 60, 20, ctx, C).map(text).slice(-2)).toEqual(["○ Phase 19", "+8 more (8 above)"]);
  expect(detail(r, 60, 30, ctx, C).map(text).at(-1)).toBe("○ Phase 19");
  const strip = segments(items(20, 12), 60, C);
  expect(W(strip)).toBe(60);
  expect(strip.filter((x) => x.fg === C.ok)).toHaveLength(12);
  expect(strip.filter((x) => x.fg === C.accent)).toHaveLength(1);
  expect(W(segments(items(20, 12), 10, C))).toBe(10);
  expect(W(segments([], 10, C))).toBe(10);
  expect(segments(items(3, 1), 0, C)).toEqual([]);
  const long = row({ phases: { done: 0, total: 1, items: [{ key: "a", title: "漢字テスト".repeat(30), status: "todo", startedAt: null, endedAt: null }] } });
  for (const l of detail(long, 41, Infinity, ctx, C)) expect(W(clip(l, 41))).toBe(41);
});

test("transcript events colour the kind column and wrap under the message", () => {
  const say = event("12:00:00 say    " + "word ".repeat(30).trim(), 60, C);
  expect(say.length).toBeGreaterThan(1);
  expect(text(say[1]!)).toStartWith(" ".repeat(16) + "word");
  for (const l of say) expect(W(l)).toBeLessThanOrEqual(60);
  const tool = event("12:00:00 exec_… ls -la", 60, C);
  expect(tool.map(text)).toEqual(["12:00:00 exec_… ls -la"]);
  expect(tool[0]![2]).toMatchObject({ t: "exec_…", fg: C.idle });
  expect(event("12:00:00 ERROR  boom", 60, C)[0]![2]).toMatchObject({ fg: C.bad, b: true });
  expect(event("12:00:00 漢字…  x", 60, C).map(text)).toEqual(["12:00:00 漢字…  x"]);
  expect(event("no events yet", 60, C).map(text)).toEqual(["no events yet"]);
  expect(event("12:00:00 say    " + "x".repeat(40), 30, C)).toHaveLength(1);
  const evs = Array.from({ length: 10 }, (_, i) => `12:00:0${i} say    m${i}`);
  expect(tailView(evs, 60, 3, 0, C).lines.map(text)).toEqual(["12:00:07 say    m7", "12:00:08 say    m8", "12:00:09 say    m9"]);
  expect(tailView(evs, 60, 3, 99, C)).toMatchObject({ maxBack: 7, back: 7 });
  expect(tailView([], 60, 3, 0, C)).toMatchObject({ lines: [], maxBack: 0 });
});

test("screen rows are exactly the terminal width at every size, including tiny and empty", () => {
  const rs = sortRows([row(), row({ id: "PER-2", state: "waiting", waitingFor: "x" }), row({ id: "PER-3", session: "orphan", state: "ended", phases: { done: 0, total: 20, items: items(20, 0) } })]);
  const evs = ["12:00:00 say    hello", "12:00:01 Bash   ls"];
  for (const [w, h] of [[160, 45], [120, 36], [100, 30], [40, 10], [20, 5], [1, 1], [5, 2], [80, 0]])
    for (const over of [{}, { max: true, pane: "tail" as const }, { max: true, pane: "tail" as const, tree: false }, { help: true }, { rs: [] }, { msg: "hello 漢字" }, { events: evs }]) {
      const ls = screen(model({ rs, ...over }), w!, h!, C).lines;
      expect(ls).toHaveLength(h!);
      for (const l of ls) expect(W(l)).toBe(w!);
    }
  const wide = screen(model({ rs, events: evs }), 160, 45, C).lines.map(text);
  expect(wide[0]).toMatch(/^ tender  box  ◆ 1 waiting .* 12:00:00 · every 2s $/);
  expect(wide[1]).toMatch(/^╭─ tickets 3 ─+╮╭─ detail ─+╮$/);
  expect(wide[2]).toMatch(/^│▌◆ PER-2 /);
  expect(wide.at(-1)).toMatch(/^ j\/k select  tab transcript  ⏎ maximise  a attach  o open PR  \/ filter  y\/u\/b\/p copy  i intake  w team  r refresh  \? help  q quit/);
  expect(wide.at(-1)).not.toContain("t tree");
  expect(text(screen(model({ rs: [] }), 160, 45, C).lines.at(-1)!)).not.toContain("y/u/b/p copy");
  expect(wide.join("\n")).toContain("12:00:01 Bash   ls");
  const narrow = screen(model({ rs }), 100, 30, C).lines.map(text);
  expect(narrow[1]).toMatch(/^╭─ tickets 3 ─+╮$/);
  expect(screen(model({ rs, pane: "tail" }), 160, 45, C).lines.at(-1)!.map((x) => x.t).join("")).toStartWith(" j/k scroll  g/G top/end  tab list");
  const maxFooter = text(screen(model({ rs, max: true, pane: "tail" }), 80, 24, C).lines.at(-1)!);
  expect(maxFooter).toContain("t tree");
  expect(text(screen(model({ rs, max: true, pane: "tail" }), 160, 45, C).lines.at(-1)!)).not.toContain("/ filter");
  const help = screen(model({ rs, help: true }), 100, 30, C).lines.map(text).join("\n");
  expect(help).toContain("╭─ keys ─");
  expect(help).toContain("next / previous pane");
  expect(help).toContain("show / hide phase tree");
  expect(help).not.toContain("select tree card");
  expect(help).not.toContain("tree card detail");
  expect(help).not.toContain("next ticket in tree view");
});

const maxed = (r: ReturnType<typeof row>, w: number, h: number, over: Partial<Model> = {}, P = C) => screen(model({ rs: [r], max: true, pane: "tail", events: ["12:00:00 say    hello", "12:00:01 Bash   ls"], ...over }), w, h, P);

test("the maximised view hangs the phase tree from one title row above a transcript that keeps half the body", () => {
  for (const [w, h] of [[80, 24], [120, 40], [160, 45], [200, 50]] as const)
    for (const total of [1, 3, 20])
      for (const P of [C, M]) {
        const done = total > 1 ? 1 : 0;
        const o = maxed(row({ phases: { done, total, items: items(total, done) } }), w, h, {}, P);
        expect(o.lines).toHaveLength(h);
        for (const l of o.lines) expect(W(l)).toBe(w);
        if (P.mono) expect(o.lines.flat().some((s) => s.fg || s.bg)).toBe(false);
        const rows = o.lines.map(text);
        const tail = rows.findIndex((l) => l.includes("╭─ transcript"));
        expect(rows[o.treeY - 1]).toContain("PER-1  acme/web");
        expect(rows[o.treeY - 1]).toContain(` ${done}/${total}`);
        expect(rows.join("\n").split("PER-1  acme/web")).toHaveLength(2);
        expect(o.treeH).toBe(Math.min(total, Math.ceil((h - 2) * 0.4)));
        expect(o.treeY + o.treeH).toBeLessThanOrEqual(tail);
        expect(h - 1 - tail).toBeGreaterThanOrEqual(Math.ceil((h - 2) / 2));
        const tree = rows.slice(o.treeY, o.treeY + o.treeH).join("\n");
        expect(tree).toContain(`◐ Phase ${done}`);
        expect(tree.includes("↓ ")).toBe(total > o.treeH);
        expect(rows.join("\n")).not.toContain("PHASES");
      }

  const hidden = maxed(row(), 120, 40, { tree: false }).lines.map(text).join("\n");
  expect(hidden).toContain("PHASES  1/3  33%");
  expect(hidden).toContain("◐ Do b");
  expect(hidden).not.toContain("├─");
  for (const phases of [null, { done: 0, total: 0, items: [] }]) {
    const o = maxed(row({ phases }), 120, 40);
    expect(o.treeH).toBe(0);
    expect(text(o.lines[2]!)).toContain("PER-1  acme/web");
    expect(o.lines.map(text).join("\n")).toContain(phases ? "PHASES  0/0  0%" : "PHASES  none reported");
  }
});

test("the maximised view is one centred page of at most 132 columns with one left edge at every width", () => {
  for (const [w, h] of [[80, 24], [100, 30], [140, 36], [180, 40], [220, 55], [300, 70]] as const)
    for (const tree of [true, false]) {
      const rows = maxed(row(), w, h, { tree }).lines.map(text);
      const tail = rows.findIndex((l) => l.includes("╭─ transcript"));
      const frame = rows[tail]!;
      const x = frame.indexOf("╭");
      expect(frame.trim()).toHaveLength(Math.min(w, 132));
      expect(Math.abs(w - 1 - frame.lastIndexOf("╮") - x)).toBeLessThanOrEqual(1);
      const edges = [rows.find((l) => l.includes("PER-1"))!.indexOf("PER-1"), rows.find((l) => l.includes("Do a"))!.search(/[├✓]/), rows[tail + 1]!.indexOf("12:00:00"), rows.at(-1)!.search(/\S/)];
      expect(edges).toEqual([x + 2, x + 2, x + 2, x + 2]);
      expect(rows.at(-1)!.trimEnd().length).toBeLessThanOrEqual(frame.trimEnd().length);
    }
});

test("the maximised fields sit beside the tree under the meter on a wide page, and below it on a narrow one", () => {
  const at = (w: number, h: number, r = row()) => maxed(r, w, h).lines.map(text);
  for (const w of [100, 220]) {
    const rows = at(w, 40);
    const beside = rows.find((l) => l.includes("Do a"))!;
    expect(beside).toContain("runtime");
    expect(rows.find((l) => l.includes("PER-1"))!.indexOf("━")).toBe(beside.indexOf("runtime"));
  }
  const rows = at(80, 40);
  expect(rows.findIndex((l) => l.includes("runtime"))).toBeGreaterThan(rows.findIndex((l) => l.includes("Do c")));
  const long = row({ id: "PER-123456789", repo: "acme/a-repository-with-a-long-name", state: "waiting", waitingFor: "permission: Bash git push --force-with-lease origin main" });
  for (const w of [80, 100]) expect(at(w, 40, long)[2]!.trimEnd()).toEndWith(" 1/3");
});

test("the maximised title's badge spins while working and pulses while waiting, and holds still without a frame", () => {
  const badge = (state: "working" | "waiting", frame?: number, P = C) => maxed(row({ state }), 120, 40, { frame }, P).lines.slice(1).flat().find((s) => s.t.includes(state))!;
  expect([badge("working", 0).t, badge("working", 1).t, badge("working").t]).toEqual([" ⠋ working ", " ⠙ working ", " ● working "]);
  expect([badge("waiting", 0), badge("waiting", 8)].map((s) => [s.fg, s.b])).toEqual([[C.warn, true], [C.ember, false]]);
  expect([badge("waiting", 0, M).r, badge("waiting", 8, M).r]).toEqual([true, undefined]);
});

test("the maxInReview note stays in the header at narrow widths", () => {
  const note = "maxInReview reached, no new starts: 5/5 on this host";
  for (const n of [160, 110]) {
    const top = text(screen(model({ note }), n, 30, C).lines[0]!);
    expect(top).toContain(note);
    expect(Bun.stringWidth(top)).toBe(n);
  }
  for (const n of [80, 60]) {
    const top = text(screen(model({ note }), n, 30, C).lines[0]!);
    expect(top).toContain("review cap 5/5");
    expect(top).toContain("12:00:00");
    expect(top).toContain("●1");
    expect(top).not.toContain("◆");
    expect(Bun.stringWidth(top)).toBe(n);
  }
  const mid = text(screen(model({ chip: [{ t: " ⏲ intake ~12:45 " }] }), 100, 30, C).lines[0]!);
  expect(Bun.stringWidth(mid)).toBe(100);
  expect(mid).toContain(" box ");
  expect(mid).toContain("· every 2s");
  expect(mid).toContain("⏲ intake ~12:45");
  expect(text(screen(model(), 80, 30, C).lines[0]!)).not.toContain("maxInReview");
});

test("the closed start window's note keeps its opening time in the header at narrow widths, also before a review cap", () => {
  const note = "new sessions start Mon 22:00 (Europe/Ljubljana)";
  const top = (n: number, note?: string) => text(screen(model({ note }), n, 30, C).lines[0]!);
  expect(top(110, note)).toContain(note);
  for (const both of [note, `${note}; maxInReview reached, no new starts: 5/5 on this host`])
    for (const n of [80, 60]) {
      expect(top(n, both)).toContain(" new sessions start Mon 22:00 ");
      expect(top(n, both)).not.toContain("(");
      expect(Bun.stringWidth(top(n, both))).toBe(n);
    }
  expect(top(110, "")).toBe(top(110));
});

test("card and detail show non-running unparked reasons, clean and cap them, and skip running or parked rows", () => {
  const whole = (r: Parameters<typeof detail>[0]) => detail(r, 120, 30, ctx, C).map(text);
  const kept = row({ session: "orphan", state: "ended", reason: "cleanup blocked: 2 local commits not on any remote branch" });
  for (const two of [true, false]) expect(text(card(kept, 98, two, false, C, cols(5))[0]!)).toContain("PER-1  cleanup blocked: 2 local  acme/web");
  expect(whole(kept)).toContain("why      cleanup blocked: 2 local commits not on any remote branch");

  const orphanPr = row({ session: "orphan", state: "ended", reason: "session gone, PR #42" });
  expect(text(card(orphanPr, 80, false, false, C, cols(5))[0]!)).toContain("PER-1  session gone, PR #42  acme/web");
  expect(whole(orphanPr)).toContain("why      session gone, PR #42");

  const plainEnded = row({ session: "ended", state: "ended", reason: null });
  expect(text(card(plainEnded, 80, false, false, C, cols(5))[0]!)).toContain("PER-1  acme/web");
  expect(whole(plainEnded).join("\n")).not.toContain("why ");

  const runningKept = row({ session: "running", state: "working", reason: "cleanup blocked: 2 local commits" });
  expect(text(card(runningKept, 80, false, false, C, cols(5))[0]!)).not.toContain("cleanup blocked");
  expect(whole(runningKept).join("\n")).not.toContain("cleanup blocked");

  const parkedKept = row({ session: "orphan", state: "ended", parked: { reason: "stall", since: ctx.now - 60_000 }, reason: "cleanup blocked: 2 local commits" });
  expect(text(card(parkedKept, 80, false, false, C, cols(5))[0]!)).toContain("PER-1  stall  acme/web");
  expect(whole(parkedKept).join("\n")).not.toContain("cleanup blocked");

  const hostile = row({ session: "ended", state: "ended", reason: `\x1b]52;c;ZXZpbA==\x07cleanup blocked: ${"y".repeat(200)}‮` });
  for (const n of [36, 40, 98])
    for (const two of [true, false])
      for (const l of card(hostile, n, two, false, C, cols(6))) {
        expect(W(l)).toBe(n);
        expect(text(l)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
      }
  const why = whole(hostile).find((l) => l.startsWith("why "))!;
  expect(why).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
  expect(why.slice(9).length).toBeLessThanOrEqual(100);
});

test("filter renders editing and applied states, listed header counts, and empty match state at 80/120/200", () => {
  const web = row({ id: "PER-1", repo: "acme/web", state: "working" });
  for (const [w, h] of [[80, 24], [120, 40], [200, 50]] as const) {
    const editing = screen(model({ rs: [web], total: 5, filter: { text: "web", editing: true } }), w, h, C).lines;
    expect(editing).toHaveLength(h);
    for (const l of editing) expect(W(l)).toBe(w);
    const editText = editing.map(text);
    expect(editText[0]).toContain("●");
    expect(editText[0]).not.toContain("◆ 1");
    expect(editText[1]).toContain("tickets 1/5");
    expect(editText[1]).toContain("/web");
    expect(editText.at(-1)).toStartWith(" /web▌  ⏎ apply  esc clear");

    const applied = screen(model({ rs: [web], total: 5, filter: { text: "web", editing: false } }), w, h, C).lines;
    for (const l of applied) expect(W(l)).toBe(w);
    expect(text(applied.at(-1)!)).toStartWith(" /web  esc clear │ j/k select");

    const empty = screen(model({ rs: [], total: 5, filter: { text: "zzz", editing: false } }), w, h, C).lines;
    expect(empty).toHaveLength(h);
    for (const l of empty) expect(W(l)).toBe(w);
    const emptyBody = empty.map(text).join("\n");
    expect(emptyBody).toContain('no tickets match "zzz"');
    expect(emptyBody).toContain("esc clears");
    expect(emptyBody).toContain("no ticket selected");
    expect(text(empty[1]!)).toContain("tickets 0/5");

    const longEmpty = screen(model({ rs: [], total: 5, filter: { text: "frontend-app", editing: false } }), w, h, C).lines;
    for (const l of longEmpty) expect(W(l)).toBe(w);
    const longBody = longEmpty.map(text).join("\n");
    expect(longBody).toContain('no tickets match "frontend-app"');
    expect(longBody).toContain("esc clears");
  }

  const hostile = screen(model({ rs: [], total: 2, filter: { text: "\x1b]52;c;ZXZpbA==\x07abc‮", editing: true } }), 80, 24, C).lines;
  for (const l of hostile) {
    expect(W(l)).toBe(80);
    expect(text(l)).not.toMatch(/[\x00-\x1f\x7f-\x9f‪-‮]/);
  }
});

test("transcript follow indicator shows following or paused with event count across widths and layouts", () => {
  const evs = Array.from({ length: 40 }, (_, i) => `12:00:${String(i).padStart(2, "0")} say    event ${i}`);
  const cases: [number, number, boolean][] = [
    [80, 24, false],
    [80, 24, true],
    [120, 40, false],
    [120, 40, true],
    [200, 50, false],
    [200, 50, true],
  ];
  for (const [w, h, max] of cases) {
    const fol = screen(model({ max, pane: "tail", back: 0, events: evs }), w, h, C).lines;
    expect(fol).toHaveLength(h);
    for (const l of fol) expect(W(l)).toBe(w);
    const folText = fol.map(text).join("\n");
    expect(folText).toContain(" following ");
    expect(folText).not.toContain("paused");

    const paused0 = screen(model({ max, pane: "tail", back: 3, unseen: 0, events: evs }), w, h, C).lines;
    for (const l of paused0) expect(W(l)).toBe(w);
    const p0Text = paused0.map(text).join("\n");
    expect(p0Text).toContain(" paused · G to follow ");
    expect(p0Text).not.toContain("0 new");

    const paused5 = screen(model({ max, pane: "tail", back: 3, unseen: 5, events: evs }), w, h, C).lines;
    for (const l of paused5) expect(W(l)).toBe(w);
    const p5Text = paused5.map(text).join("\n");
    expect(p5Text).toContain(" paused · 5 new · G to follow ");
    expect(p5Text).not.toContain(" following ");

    const empty = screen(model({ max, pane: "tail", back: 0, events: [] }), w, h, C).lines;
    for (const l of empty) expect(W(l)).toBe(w);
    const emptyText = empty.map(text).join("\n");
    expect(emptyText).not.toContain(" following ");
    expect(emptyText).not.toContain("paused");
  }

  for (const [w, h] of [[40, 10], [20, 10]] as const) {
    const tinyFol = screen(model({ pane: "tail", back: 0, events: evs }), w, h, C).lines;
    expect(tinyFol).toHaveLength(h);
    for (const l of tinyFol) expect(W(l)).toBe(w);
    expect(tinyFol.map(text).join("\n")).toContain("following");

    const tinyPaused = screen(model({ pane: "tail", back: 3, unseen: 4, events: evs }), w, h, C).lines;
    expect(tinyPaused).toHaveLength(h);
    for (const l of tinyPaused) expect(W(l)).toBe(w);
    const tpText = tinyPaused.map(text).join("\n");
    expect(tpText).toContain("paused · 4 new");
    if (w >= 40) expect(tpText).toContain("G");
  }

  const mono = screen(model({ max: true, pane: "tail", back: 2, unseen: 3, events: evs }), 80, 24, M).lines;
  for (const l of mono) expect(W(l)).toBe(80);
  expect(mono.map(text).join("\n")).toContain(" paused · 3 new · G to follow ");
});

test("an antigravity session explains why it shows no transcript", () => {
  const agy = row({ id: "PER-3", repo: "acme/api", agent: "antigravity", state: "unknown", idleMs: null, transcript: null, phases: null });
  for (const [w, h] of [[80, 24], [120, 40], [200, 50]] as const) {
    for (const P of [C, M]) {
      const ls = screen(model({ rs: [agy], events: [] }), w, h, P).lines;
      expect(ls).toHaveLength(h);
      for (const l of ls) expect(W(l)).toBe(w);
      const out = ls.map(text).join("\n");
      expect(out).toContain("no transcript (agy's format is not readable)");
      expect(out).toContain("press a to attach");
    }
  }
});

test("failure class renders as a short list-card note and detail why row only when present", () => {
  const until = ctx.now + 2 * 3600_000;
  const f = row({ id: "PER-2", failure: { cause: "quota", until } });
  expect(text(card(f, 80, false, false, C, cols(5))[0]!)).toContain("quota limit");
  expect(card(f, 80, false, false, C, cols(5))[0]!.find((s) => s.t.includes("quota limit"))?.fg).toBe(C.bad);
  const det = detail(f, 120, Infinity, ctx, C).map(text);
  const why = det.find((l) => l.startsWith("why "));
  expect(why).toContain("quota: usage limit");
  expect(why).toContain("until ");

  const combo = row({ session: "orphan", state: "ended", reason: "process gone", failure: { cause: "rate_limit" } });
  expect(text(card(combo, 80, false, false, C, cols(5))[0]!)).toContain("rate limit");
  expect(detail(combo, 120, Infinity, ctx, C).map(text).find((l) => l.startsWith("why "))).toBe("why      rate_limit: rate limited · process gone");

  const hostile = row({ failure: { cause: "auth", until: 1e20 } });
  expect(detail(hostile, 120, Infinity, ctx, C).map(text).find((l) => l.startsWith("why "))).toBe("why      auth: auth rejected (run tender auth)");

  const cleanRow = row({ failure: null, reason: null });
  expect(detail(cleanRow, 120, Infinity, ctx, C).map(text).join("\n")).not.toContain("why ");
});

test("a session waiting for its usage limit reads as waiting in the card and the why row, not as an error", () => {
  const until = ctx.now + 2 * 3600_000;
  const f = row({ failure: { cause: "quota", until, waitingSince: ctx.now } });
  expect(card(f, 80, false, false, C, cols(5))[0]!.find((s) => s.t.includes("limit wait"))?.fg).toBe(C.warn);
  const why = detail(f, 120, Infinity, ctx, C).find((l) => text(l).startsWith("why "))!;
  expect(text(why)).toBe(`why      waits for its usage limit (until ${new Date(until).toTimeString().slice(0, 5)})`);
  expect(why.at(-1)!.fg).toBe(C.warn);
});

test("agent login health shows a header chip when unhealthy and a detail row for the ticket's agent", () => {
  const DAY = 86_400_000;
  const okAuth = {
    claude: { source: "token", status: "ok" as const },
    codex: { source: "login", status: "expiry" as const, expires_at: ctx.now + 60 * DAY },
  };
  expect(authChip(okAuth, ctx.now, C)).toEqual([]);
  expect(authChip(undefined, ctx.now, C)).toEqual([]);

  const broken = { ...okAuth, claude: { source: "token", status: "broken" as const, reason: "expired: run tender auth claude" } };
  expect(text(authChip(broken, ctx.now, C))).toBe(" auth claude broken ");
  expect(authChip(broken, ctx.now, C)[0]?.fg).toBe(C.bad);
  expect(text(authChip(broken, ctx.now, C, true))).toBe(" auth claude ✕ ");

  const paused = { claude: { source: "token", status: "paused" as const, reason: "usage limit", until: ctx.now + 3600_000 } };
  expect(text(authChip(paused, ctx.now, C))).toBe(" auth claude paused ");
  expect(authChip(paused, ctx.now, C)[0]?.fg).toBe(C.warn);

  const expiring = { claude: { source: "token", status: "expiry" as const, expires_at: ctx.now + 5 * DAY } };
  expect(text(authChip(expiring, ctx.now, C))).toBe(" auth claude expiring ");
  expect(authChip(expiring, ctx.now, C)[0]?.fg).toBe(C.warn);

  const both = { claude: broken.claude, codex: paused.claude };
  expect(text(authChip(both, ctx.now, C))).toBe(" auth claude,codex ✕ ");
  expect(text(authChip(both, ctx.now, C, true))).toBe(" auth ✕2 ");

  const detOk = detail(row({ agent: "claude" }), 120, Infinity, { ...ctx, auth: okAuth }, C).map(text);
  expect(detOk).toContain("auth     token  ok");
  const detBroken = detail(row({ agent: "claude" }), 120, Infinity, { ...ctx, auth: broken }, C).map(text);
  expect(detBroken.find((l) => l.startsWith("auth "))).toContain("broken (expired: run tender auth claude)");
  const detOther = detail(row({ agent: "antigravity" }), 120, Infinity, { ...ctx, auth: broken }, C).map(text);
  expect(detOther.join("\n")).not.toContain("auth ");

  const withHeader = screen(model({ chip: authChip(broken, ctx.now, C), short: authChip(broken, ctx.now, C, true), ctx: { ...ctx, auth: broken } }), 120, 40, C).lines;
  for (const l of withHeader) expect(W(l)).toBe(120);
  expect(text(withHeader[0]!)).toContain("auth claude broken");
  expect(withHeader.map(text).join("\n")).toContain("auth     token  broken");
});

test("empty and error states in list, detail, max and header say what is missing and what to do at 80 and 200 cols", () => {
  for (const [w, h] of [[80, 24], [200, 50]] as const) {
    const noWorktrees = screen(model({ rs: [], events: [] }), w, h, C).lines;
    for (const l of noWorktrees) expect(W(l)).toBe(w);
    const nwText = noWorktrees.map(text).join("\n");
    expect(nwText).toContain("no worktrees");
    expect(nwText).toContain("tender runner run");

    const noTranscript = screen(model({ rs: [row()], max: true, pane: "tail", events: [] }), w, h, C).lines;
    for (const l of noTranscript) expect(W(l)).toBe(w);
    const ntText = noTranscript.map(text).join("\n");
    expect(ntText).toContain("no transcript yet");
    expect(ntText).toContain("press a to attach");

    const stoppedNoTranscript = screen(model({ rs: [row({ session: "ended", state: "ended", window: null })], max: true, pane: "tail", events: [] }), w, h, C).lines;
    for (const l of stoppedNoTranscript) expect(W(l)).toBe(w);
    expect(stoppedNoTranscript.map(text).join("\n")).toContain("press r to refresh");

    const noPhases = screen(model({ rs: [row({ phases: null })], max: true, pane: "tail", events: [] }), w, h, C).lines;
    for (const l of noPhases) expect(W(l)).toBe(w);
    const npText = noPhases.map(text).join("\n");
    expect(npText).toContain("PHASES  none reported");
    expect(npText).toContain(".tender/run/phases.json");

    const emptyPhases = screen(model({ rs: [row({ phases: { done: 0, total: 0, items: [] } })], max: true, pane: "tail", events: [] }), w, h, C).lines;
    for (const l of emptyPhases) expect(W(l)).toBe(w);
    expect(emptyPhases.map(text).join("\n")).toContain("no phases listed");
    expect(emptyPhases.map(text).join("\n")).toContain(".tender/run/phases.json");

    const down = { error: "connection refused" };
    const hubDown = screen(model({ chip: hubChip(down, C), short: hubChip(down, C, true) }), w, h, C).lines;
    for (const l of hubDown) expect(W(l)).toBe(w);
    expect(text(hubDown[0]!)).toContain("hub ✕");
    expect(text(hubDown[0]!)).toContain("r retry");

    const noMatch = screen(model({ rs: [], total: 3, filter: { text: "zzz", editing: false }, events: [] }), w, h, C).lines;
    for (const l of noMatch) expect(W(l)).toBe(w);
    const nmText = noMatch.map(text).join("\n");
    expect(nmText).toContain('no tickets match "zzz"');
    expect(nmText).toContain("esc clears");
  }
});

test("phase 8: 2-line cards keep agent and long times, and NO_COLOR draws spaces for no-phase tickets", () => {
  const agy = row({ id: "PER-3", repo: "acme/api-service", agent: "antigravity", state: "unknown", idleMs: null, phases: null });
  const [top, bot] = card(agy, 36, true, false, C, cols(5));
  expect(text(top!)).toContain("antigravity");
  expect(W(top!)).toBe(36);
  expect(W(bot!)).toBe(36);

  const longTimes = row({ idleMs: 3_600_000, runtimeMs: 14_400_000, phases: { done: 4, total: 4, items: items(4, 4) } });
  for (const w of [36, 52]) {
    const [, line2] = card(longTimes, w, true, false, C, cols(5));
    expect(text(line2!)).toMatch(/4\/4 +1h00m  4h00m $/);
    expect(W(line2!)).toBe(w);
  }

  const monoNoPhase = card(row({ phases: null }), 36, true, false, M, cols(5));
  expect(text(monoNoPhase[1]!)).not.toMatch(/[━─]/);
  expect(text(monoNoPhase[1]!)).toContain(" - ");
});

test("phase 8: 80-col footers keep core hints whole, max filter omits esc clear, and help footer includes esc", () => {
  const r = row({ window: "@1", pr: "https://github.com/acme/web/pull/4" });
  for (const over of [
    { rs: [r], pane: "list" as const, max: false },
    { rs: [r], pane: "tail" as const, max: false },
    { rs: [r], pane: "tail" as const, max: true },
    { rs: [r], pane: "list" as const, max: false, filter: { text: "web", editing: false } },
  ]) {
    const foot = text(screen(model(over), 80, 24, C).lines.at(-1)!);
    expect(Bun.stringWidth(foot)).toBe(80);
    expect(foot).not.toContain("…");
    expect(foot).toContain("? help");
    expect(foot).toContain("q quit");
    expect(foot).toContain("j/k");
    expect(foot).toContain("⏎");
    if (over.max) expect(foot).toContain("t tree");
  }
  const maxFiltered = text(screen(model({ rs: [r], max: true, pane: "tail", filter: { text: "web", editing: false } }), 80, 24, C).lines.at(-1)!);
  expect(maxFiltered).toContain("/web");
  expect(maxFiltered).not.toContain("esc clear");
  const helpFoot = text(screen(model({ rs: [r], help: true }), 80, 24, C).lines.at(-1)!);
  expect(helpFoot).toContain("?/esc close help");
  expect(helpFoot).toContain("q quit");
  const helpFlash = text(screen(model({ rs: [r], help: true, msg: "copied PER-1" }), 80, 24, C).lines.at(-1)!);
  expect(Bun.stringWidth(helpFlash)).toBe(80);
  expect(helpFlash).toContain("copied PER-1");
  expect(helpFlash).toContain("?/esc close help");
  expect(helpFlash).toContain("q quit");
});

test("phase 8: 80-col header keeps review cap + hub down + clock, 80x24 detail keeps why/auth/compact meta, and 200-col detail uses 2 cols for branch/worktree", () => {
  const allStates = [
    row({ id: "A", state: "waiting" }),
    row({ id: "B", state: "question" }),
    row({ id: "C", parked: { reason: "stall", since: ctx.now - 60_000 } }),
    row({ id: "D", state: "working" }),
    row({ id: "E", state: "unknown" }),
    row({ id: "F", session: "orphan", state: "ended" }),
    row({ id: "G", session: "ended", state: "ended" }),
  ];
  const down = { error: "connection refused" };
  const top = text(screen(model({ rs: allStates, note: "maxInReview reached, no new starts: 5/5 on this host", chip: hubChip(down, C), short: hubChip(down, C, true) }), 80, 24, C).lines[0]!);
  expect(Bun.stringWidth(top)).toBe(80);
  expect(top).toContain("review cap 5/5");
  expect(top).toContain("hub ✕");
  expect(top).toContain("12:00:00");
  expect(top).not.toContain("…");

  const broken = { claude: { source: "token", status: "broken" as const, reason: "expired" } };
  const failed = row({ failure: { cause: "quota" }, pr: "https://github.com/acme/web/pull/4" });
  const det80 = screen(model({ rs: [failed], ctx: { ...ctx, auth: broken } }), 80, 24, C).lines.map(text).join("\n");
  expect(det80).toContain("why      quota: usage limit");
  expect(det80).toContain("auth     token  broken (expired)");
  expect(det80).toContain("PHASES  1/3  33%");

  const plain80 = detail(row({ pr: "https://github.com/acme/web/pull/4" }), 76, 7, ctx, C).map(text);
  expect(plain80[1]).toContain("runtime ");
  expect(plain80[1]).toContain("PR #4");
  expect(plain80[2]).toBe("PHASES  1/3  33%");

  const det200 = detail(row(), 142, Infinity, ctx, C).map(text);
  const branchLine = det200.find((l) => l.startsWith("branch "))!;
  expect(branchLine.indexOf("worktree")).toBe(70);

  for (const w of [60, 80, 100, 120, 200]) {
    const ls = screen(model({ rs: [failed], ctx: { ...ctx, auth: broken } }), w, 24, C).lines;
    for (const l of ls) expect(W(l)).toBe(w);
  }
});

test("detail lists a phase's steps under it, all complete once the phase is done, and an 8-step checklist clips in a short pane", () => {
  const steps = Array.from({ length: 8 }, (_, i) => ({ title: `Step ${i + 1}`, status: (i < 2 ? "done" : i === 2 ? "in-progress" : "todo") as PhaseItem["status"] }));
  const item = (key: string, status: PhaseItem["status"], over: Partial<PhaseItem> = {}): PhaseItem => ({ key, title: `Do ${key}`, status, startedAt: null, endedAt: null, ...over });
  const r = row({ phases: { done: 1, total: 2, items: [item("a", "done", { steps: steps.slice(0, 2).map((x) => ({ ...x, status: "todo" })) }), item("b", "in-progress", { steps })] } });
  const full = detail(r, 80, Infinity, ctx, C).map(text);
  expect(full.slice(-12)).toEqual(["✓ Do a", "  ✓ Step 1", "  ✓ Step 2", "◐ Do b", "  ✓ Step 1", "  ✓ Step 2", "  ◐ Step 3", "  ○ Step 4", "  ○ Step 5", "  ○ Step 6", "  ○ Step 7", "  ○ Step 8"]);
  const short = detail(r, 80, 7, ctx, C).map(text);
  expect(short).toHaveLength(7);
  expect(short.at(-1)).toMatch(/^\+\d+ more \(\d+ above, \d+ below\)$/);
  expect(short.slice(-3, -1)).toEqual(["  ✓ Step 2", "  ◐ Step 3"]);
  const plain = row();
  expect(detail(row({ phases: { ...plain.phases!, items: plain.phases!.items.map((x) => ({ ...x, steps: [] })) } }), 80, Infinity, ctx, C)).toEqual(detail(plain, 80, Infinity, ctx, C));
});

test("detail keeps checklist rows for a one-phase ticket with steps where meta would otherwise take the room", () => {
  const steps = Array.from({ length: 8 }, (_, i) => ({ title: `Step ${i + 1}`, status: (i === 0 ? "in-progress" : "todo") as PhaseItem["status"] }));
  const r = row({ phases: { done: 0, total: 1, items: [{ key: "a", title: "Do a", status: "in-progress", startedAt: null, endedAt: null, steps }] } });
  for (let rows = 5; rows <= 14; rows++) {
    const out = detail(r, 76, rows, ctx, C).map(text);
    expect(out).toHaveLength(rows);
    expect(out.some((l) => l.includes("Step 1") || l.includes("Do a"))).toBe(true);
    expect(out.at(-1)).toMatch(/^\+\d+ more/);
  }
});

test("detail keeps a no-steps ticket's compact runtime line at five rows, with steps absent or empty", () => {
  const plain = row();
  const empty = row({ phases: { ...plain.phases!, items: plain.phases!.items.map((x) => ({ ...x, steps: [] })) } });
  for (const r of [plain, empty]) expect(detail(r, 76, 5, ctx, C).map(text).slice(1)).toEqual(["runtime 1h00m  idle 5s  PR #4", "PHASES  1/3  33%", expect.stringMatching(/^━/), "+3 more"]);
  const unknown = { ...plain, runtimeMs: null, idleMs: null };
  expect(detail({ ...unknown, pr: null }, 76, 5, ctx, C).map(text)[1]).toMatch(/^PHASES/);
  expect(detail(unknown, 76, 5, ctx, C).map(text)[1]).toBe("PR #4");
});

test("detail shows the current phase, not the one before it, when the checklist has room for one line", () => {
  expect(detail(row(), 76, 6, ctx, C).map(text).slice(-2)).toEqual(["◐ Do b", "+2 more (1 above, 1 below)"]);
  expect(detail(row(), 76, 7, ctx, C).map(text).slice(-3)).toEqual(["✓ Do a", "◐ Do b", "○ Do c"]);
});

test("a session stopped until its answer has its own count, place in the list, card note and why row", () => {
  const awaiting = row({ id: "A", session: "awaiting", state: "ended", reason: "waiting for your answer (session stopped, slot free)" });
  const answered = row({ id: "B", session: "answered", state: "ended", reason: "answered, waiting for a slot", parked: { reason: "label", since: ctx.now } });
  const rs = [row({ id: "H", session: "handoff", state: "ended" }), answered, row({ id: "W" }), awaiting, row({ id: "Q", state: "question" })];
  expect(sortRows(rs).map((r) => r.id)).toEqual(["Q", "A", "W", "B", "H"]);
  expect(text(chips(rs, C, true))).toBe(" ◇1  ◈1  ●1  ◉1  ◐1 ");
  expect(text(card(awaiting, 98, true, false, C, cols(1))[0]!)).toContain("◈ A  waiting for your answer");
  expect(text(card(answered, 98, true, false, C, cols(1))[0]!)).toContain("◉ B  answered, waiting for a");
  const shown = (r: typeof awaiting) => detail(r, 98, Infinity, ctx, C).map(text).join("\n");
  expect(shown(awaiting)).toContain("waiting for your answer (session stopped, slot free)");
  expect(shown(answered)).toContain("answered, waiting for a slot");
});

const HOUR = 3_600_000;
const past = (i: number, over = {}) => task({ id: `gh-${i}`, state: "done", finished_at: ctx.now - 3 * HOUR, ...over });
const sidebar = (o: ReturnType<typeof screen>) => o.lines.slice(1, -1).map((l) => text(cut(l, o.lists[0]!.w)[0]));

test("the wide sidebar is halved, the odd row to the top list, and each half shows its own selection", () => {
  const rs = [row({ id: "PER-1" }), ...Array.from({ length: 70 }, (_, i) => task({ id: `gh-${100 + i}` }))];
  const history = { items: Array.from({ length: 80 }, (_, i) => past(200 + i)), total: 130 };
  for (const [w, h, top, bottom] of [[110, 12, 10, 0], [110, 14, 6, 6], [120, 24, 11, 11], [120, 25, 12, 11], [200, 60, 29, 29]] as const) {
    const L = layout(w, h, rs.length, false, 8, true);
    expect([L.listH, L.histH, L.cardH]).toEqual(L.mode === "wide" ? [top, bottom, 1] : [5, 0, 1]);
    if (L.mode !== "wide") continue;
    const o = screen(model({ rs, sel: 60, pane: "history", from: "history", hist: 70, history }), w, h, C);
    expect(o.lines.length).toBe(h);
    for (const l of o.lines) expect(W(l)).toBe(w);
    expect(o.lists).toEqual([{ pane: "list", w: L.listW, y: 1, h: top, n: 71 }, { pane: "history", w: L.listW, y: 1 + top, h: bottom, n: 80 }]);
    const side = sidebar(o);
    expect(side[0]).toStartWith("╭─ active 71 ─");
    expect(side[top]).toStartWith("╭─ history 80/130 ─");
    expect(side.slice(0, top).find((l) => l.includes("▌"))).toContain("gh-159");
    expect(side.slice(top).find((l) => l.includes("▌"))).toContain("gh-270");
    expect(side[top - 1]).toContain(" 61/71 ");
    expect(side.at(-1)).toContain(" 71/80 ");
  }
});

test("both lists share one grid: IDs, texts, PR numbers, counts and ages keep their columns, and one long ID does not widen it", () => {
  const pr = (n: number) => ({ pr: `https://github.com/acme/web/pull/${n}`, pr_state: "merged" });
  const rs = [row({ id: "PER-1234", state: "waiting", reason: null }), row({ id: "gh-7", phases: null }), task({ id: "gh-8" }), task({ id: "acme/platform-infrastructure#1207" })];
  const history = { total: 3, items: [past(5, pr(7)), past(1199, { ...pr(1402), finished_at: ctx.now - 26 * HOUR }), past(4)] };
  for (const [w, h] of [[110, 14], [120, 40], [200, 40]] as const) {
    const side = sidebar(screen(model({ rs, history }), w, h, C));
    const at = (id: string) => side.find((l) => l.includes(` ${id} `))!;
    for (const id of ["PER-1234", "gh-7", "gh-8", "gh-5", "gh-1199", "gh-4"]) {
      expect(at(id).indexOf(id)).toBe(4);
      expect(at(id).slice(12, 16)).toBe("    ");
      expect(at(id)[16]).not.toBe(" ");
    }
    expect(at("gh-5").indexOf("#7") + 2).toBe(at("gh-1199").indexOf("#1402") + 5);
    for (const id of ["gh-5", "gh-1199", "gh-4"]) expect(at(id)).toMatch(/ (3h|1d) │$/);
    expect(side.join("\n")).toContain("#1207");
  }
});

test("a ticket's count stays in its column at every list width, whatever its note, repo or meter", () => {
  const rows = [row(), row({ phases: { done: 12, total: 20, items: items(20, 12) } }), row({ parked: { reason: "feedback rounds", since: 0 } }), row({ repo: "a-long-owner/with-a-long-repo" }), row({ session: "orphan", state: "ended", reason: "session gone, PR #42" })];
  for (const n of [40, 45, 62, 98])
    for (const r of rows) {
      const right = text(card(r, n, false, false, C, cols(8))[0]!).slice(0, n >= 82 ? -15 : -1);
      expect(right).toEndWith(r.phases!.total === 20 ? " 12/20" : "  1/3");
      if (n > 45) expect(right).toContain("━");
    }
});

test("only the row that drives the right side is highlighted; the other list keeps a dim mark", () => {
  const rs = [row({ id: "PER-1" }), row({ id: "PER-2" })];
  const history = { items: [past(1), past(2)], total: 2 };
  for (const P of [C, M])
    for (const from of [undefined, "history"] as const) {
      const o = screen(model({ rs, history, from, pane: "tail" }), 120, 30, P);
      const [active, finished] = o.lists.map((l) => o.lines.slice(l.y, l.y + l.h).map((x) => cut(x, l.w)[0]).find((x) => text(x).includes("▌"))!);
      const [on, quiet] = from ? [finished!, active!] : [active!, finished!];
      const lit = (l: Line) => l.slice(1, -1).filter((x) => (P.mono ? x.r : x.bg === P.sel)).length;
      expect(lit(on)).toBe(on.length - 2);
      expect(lit(quiet)).toBe(0);
      expect(quiet.find((x) => x.t === "▌")).toMatchObject(P.mono ? { d: true } : { fg: P.dim });
    }
});

test("a finished task shows its merged PR or state and its age, a queued one why it waits", () => {
  const rs = [row({ id: "PER-1" }), task({ id: "gh-502" }), task({ id: "gh-503", state: "blocked", paused: true }), task({ id: "gh-504", paused: true })];
  const pr = "https://github.com/acme/web/pull/486";
  const history = { total: 4, items: [past(467, { pr, pr_state: "merged" }), past(466, { pr, pr_state: "closed" }), past(440, { state: "canceled", finished_at: ctx.now - 26 * HOUR }), past(439, { state: "failed", finished_at: ctx.now - 5000, repo: "a-long-owner/with-a-long-repo" })] };
  const side = sidebar(screen(model({ rs, history }), 120, 32, C));
  expect(side.slice(3, 9)).toEqual([
    "│ · gh-502  acme/web              queued │",
    "│   Fix the retry delay                  │",
    "│ · gh-503  acme/web             blocked │",
    "│   Fix the retry delay                  │",
    "│ · gh-504  acme/web              paused │",
    "│   Fix the retry delay                  │",
  ]);
  expect(side.slice(16, 20)).toEqual([
    "│▌✓ gh-467  Fix the retry de…  #486   3h │",
    "│ ✓ gh-466  Fix the retry delay       3h │",
    "│ ✕ gh-440  canceled  Fix the re…     1d │",
    "│ ✕ gh-439  failed  Fix the retr…     5s │",
  ]);
  const long = sidebar(screen(model({ rs, history: { total: 1, items: [past(1, { id: "a-long-owner/with-a-long-repo#12345", pr, pr_state: "merged" })] } }), 120, 32, C))[16]!;
  expect(long).toMatch(/^│▌✓ wi.*…#12345  Fix the .*…  #486   3h │$/);
  const late = past(1, { state: "canceled", pr, pr_state: "merged" });
  expect(sidebar(screen(model({ rs, history: { total: 1, items: [late] } }), 120, 32, C))[16]!).toMatch(/^│▌✕ gh-1 +canceled  Fix.*…  #486   3h │$/);
  const shown = detail(late, 90, Infinity, ctx, C).map(text).join("\n");
  expect(shown).toContain("✕ canceled");
  expect(shown).toContain("/pull/486  merged");
});

test("a hub task's detail and transcript panes say what the hub knows, with escape codes removed", () => {
  const evil = "Fix\u001b[31m it\u001b]0;x\u0007 now";
  const t = past(467, { title: evil, url: "https://github.com/acme/web/issues/467", pr: "https://github.com/acme/web/pull/486", pr_state: "merged", cli: "claude", model: "opus", attempts: 2, created_at: ctx.now - 6 * HOUR, started_at: ctx.now - 5 * HOUR });
  const lines = screen(model({ rs: [task({ id: "gh-9", title: evil })], from: "history", pane: "tail", history: { items: [t], total: 1 } }), 140, 40, C).lines.map(text);
  const all = lines.join("\n");
  expect(all).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  for (const want of ["gh-467  acme/web", "✓ merged #486", "https://github.com/acme/web/pull/486", "https://github.com/acme/web/issues/467", "claude  opus", "attempts 2", "no transcript: the clone was cleaned up"]) expect(all).toContain(want);
  expect(all).toMatch(/created .*started .*finished /);
  expect(all).not.toContain("/pull/486  merged");
  const bare = detail({ ...t, pr_state: "closed", url: null, cli: null, model: null }, 90, Infinity, ctx, C).map(text).join("\n");
  expect(bare).toContain("/pull/486  closed");
  expect(bare).not.toMatch(/^(ticket|agent) /m);
  expect(all).not.toContain("PHASES");
  expect(lines.at(-1)).not.toContain("maximise");
  const queued = (over = {}) => screen(model({ rs: [task(over)], history: { items: [], total: 0 } }), 140, 40, C).lines.map(text).join("\n");
  expect(queued()).toContain("not started yet");
  expect(queued()).toContain("no finished tasks yet");
  expect(queued({ state: "blocked", attempts: 1 })).toContain("no transcript: no clone on this machine");
});

test("the history box says it is loading or why its read failed, and keeps the lists it has", () => {
  const side = (history: Model["history"], over: Partial<Model> = {}) => sidebar(screen(model({ rs: [], history, ...over }), 140, 40, C)).join("\n");
  expect(side({ total: 0 })).toContain("loading from the hub…");
  expect(side({ total: 0 })).toContain("no active tickets");
  expect(side({ total: 0, error: "hub: down" })).toContain("  hub: down");
  const kept = side({ items: [past(1)], total: 1, error: "hub: down" });
  expect(kept).toContain("gh-1 ");
  expect(kept).toMatch(/╰─+ hub: down ─╯$/);
  expect(side({ items: [], total: 9 }, { filter: { text: "zz", editing: false }, total: 4 })).toMatch(/active 0\/4 [^]*no tickets match "zz"[^]*history 0\/9 [^]*no tickets match "zz"/);
});

test("under 110 columns, in a short window and maximised, the history changes nothing", () => {
  const history = { items: [past(1)], total: 1 };
  for (const [w, h, max] of [[109, 40, false], [80, 24, false], [40, 10, false], [160, 13, false], [160, 40, true]] as const)
    expect(screen(model({ max, history }), w, h, C).lines).toEqual(screen(model({ max }), w, h, C).lines);
});
