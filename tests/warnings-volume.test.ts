import { expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "../src/db";
import { stats, statsTable } from "../src/stats";
import { palette } from "../src/ui/dash/view";
import { type IntakeInfo, intakeScreen, type Warnings, warningInfo } from "../src/ui/intake";
import { WARNINGS } from "../src/warnings";
import { config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const NOW = Date.parse("2026-06-01T12:30:00Z");
const HOUR = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
const TITLE = WARNINGS["run_file.invalid"].title;

type Row = { hoursAgo: number; attempt?: number; actor?: number | null; host?: string; repo?: string; file?: string; code?: string; extra?: object };
function seed(rows: Row[]) {
  const db = openDb(join(root, "tender.db"));
  for (const r of rows) {
    const data = { code: r.code ?? "run_file.invalid", data: { file: r.file ?? "parked" }, attempt_id: r.attempt ?? null, ...r.extra };
    db.run("INSERT INTO events (at, host, repo, ticket, kind, data, actor_id) VALUES (?, ?, ?, ?, 'warning', ?, ?)", [at(r.hoursAgo), r.host ?? "box", r.repo ?? "acme/web", r.attempt ? "T-1" : "-", JSON.stringify(data), r.actor === undefined ? 1 : r.actor]);
  }
  db.close();
}

const statsOf = (list: (a: string[]) => { out?: string; code?: number; err?: string } | undefined = (a) => (a[1] === "pr" && a[2] === "list" ? { out: "[]" } : undefined)) => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }] });
  return stats(cfg, fakeIo(list).io, { now: NOW });
};

test("stats: events, distinct bound attempts and distinct unbound (identity, UTC hour) per code, this repo only", async () => {
  seed([
    { hoursAgo: 1, attempt: 7 },
    { hoursAgo: 1, attempt: 7, file: "type" },
    { hoursAgo: 2, attempt: 8 },
    { hoursAgo: 0.1, actor: 1 },
    { hoursAgo: 0.2, actor: 1, file: "type" },
    { hoursAgo: 0.1, actor: 2 },
    { hoursAgo: 1, actor: 1 },
    { hoursAgo: 0.1, actor: null },
    { hoursAgo: 0.1, actor: null, host: "1" },
    { hoursAgo: 1, attempt: 9, repo: "acme/api" },
    { hoursAgo: 100 * 24, attempt: 10 },
    { hoursAgo: 1, code: "made.up" },
  ]);
  const r = await statsOf();
  expect(r.repos[0]!.warnings).toEqual({ "run_file.invalid": { events: 9, attempts: 2, unbound: 5 } });
  expect(statsTable(r)).toContain(`  warnings: run_file.invalid (${TITLE}): 9 events, 2 attempts, 5 unbound`);
  expect(statsTable(r)).not.toContain("made.up");
});

test("stats: unbound-only rows are 0 attempts beside their unbound count; a skipped repo still reports them; none says none", async () => {
  expect(statsTable(await statsOf())).toContain("  warnings: none");
  seed([{ hoursAgo: 1 }, { hoursAgo: 2 }]);
  const r = await statsOf((a) => (a[1] === "pr" ? { code: 1, err: "nope" } : undefined));
  expect(r.repos[0]).toMatchObject({ error: "gh pr list: nope", warnings: { "run_file.invalid": { events: 2, attempts: 0, unbound: 2 } } });
  expect(statsTable(r)).toContain("acme/web: skipped, gh pr list: nope");
  expect(statsTable(r)).toContain("2 events, 0 attempts, 2 unbound");
});

const screen = (w = 100) =>
  intakeScreen(undefined, 0, "", NOW, w, 30, palette({}), undefined, warningInfo(config(), NOW))
    .lines.map((l) => l.map((x) => x.t).join(""))
    .join("\n");

test("i view without hub.intake: the last 7 days' warnings with registry title and hint, never stored text", () => {
  expect(screen()).toContain("warnings: none in the last 7 days");
  seed([
    { hoursAgo: 2, extra: { note: "EVIL-NOTE" } },
    { hoursAgo: 3, actor: 2 },
    { hoursAgo: 8 * 24, attempt: 5 },
    { hoursAgo: 1, code: "EVIL-CODE" },
  ]);
  const text = screen();
  expect(text).toContain("no intake in tender.json");
  expect(text).toContain(`warning: ${TITLE} · 2 events, 0 attempts, 2 unbound · last`);
  expect(text.replace(/\s+/g, " ")).toContain(WARNINGS["run_file.invalid"].hint);
  expect(text).not.toContain("EVIL");
  for (const w of [40, 80]) for (const l of screen(w).split("\n")) expect(Bun.stringWidth(l)).toBe(w);
});

test("i view: an unreadable store is a problem line, not an empty list", () => {
  const w = warningInfo(config({ hub: { db: root } }), NOW);
  expect(w.rows).toEqual([]);
  expect(w.problem).toContain("unreadable");
});

const INFO: IntakeInfo = { timer: "ok", beat: NOW, rules: [{ id: "acme/web:errs", repo: "acme/web", name: "errs", enabled: true, every: "1h", mode: "auto" }], errors: 0 };
const ROWS: Warnings = { rows: [{ code: "run_file.invalid", events: 3, attempts: 1, unbound: 2, last: at(1) }] };
const view = (info: IntakeInfo | undefined, w: Warnings) =>
  intakeScreen(info, 0, "", NOW, 100, 30, palette({}), undefined, w)
    .lines.map((l) => l.map((x) => x.t).join(""))
    .join("\n");

test("i view with intake: the warnings sit above the rules, which still render", () => {
  const text = view(INFO, ROWS);
  expect(text).toContain(`warning: ${TITLE} · 3 events, 1 attempts, 2 unbound · last`);
  expect(text).toContain("judge");
  expect(text).toContain("acme/web:errs");
  expect(text.indexOf(TITLE)).toBeLessThan(text.indexOf("acme/web:errs"));
});

test("i view: an unreadable store is shown once with intake, and as an error, not none, without it", () => {
  const problem = "tender.db unreadable: locked";
  expect(view({ ...INFO, problem }, { rows: [], problem }).split(problem).length - 1).toBe(1);
  const bare = view(undefined, { rows: [], problem });
  expect(bare).toContain(problem);
  expect(bare).not.toContain("none in the last");
});
