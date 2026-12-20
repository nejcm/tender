import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { holdLock } from "../tender";
import { join } from "node:path";
import { openDb, SCHEMA } from "../src/db";
import { propose } from "../src/hub/tasks";
import { INTAKE_KIND } from "../src/protocol";
import { header, type Line, palette } from "../src/ui/dash-view";
import { errorOf, type IntakeInfo, intakeChip, intakeInfo, intakeScreen, nextRun, tickAt } from "../src/ui/intake";
import { SELF_REPORT } from "../src/hub/self-report";
import { WARNINGS } from "../src/warnings";
import { config, fakeIo, repoFiles, root, setBaseSha, useTempRoot, noSessionSecrets, repoSecret, SESSION_SECRETS, withEnv } from "./helpers";

useTempRoot();

const RULES = "intake:\n  - name: errs\n    run: a.sh\n    every: 1h\n    autoLabel: [{ level: error }]\n  - name: deps\n    run: b.sh\n    every: 1d\n    judge: { minWorth: 0.5, minFixable: 0.5 }\n  - name: lint\n    run: c.sh\n";
const NOW = Date.parse("2026-01-01T12:07:00Z");
const MIN = 60_000;
const at = (t: number) => new Date(t).toISOString();
const hm = (t: number) => new Date(t).toTimeString().slice(0, 5);

function setup(over: object = {}) {
  repoFiles["config.yaml"] = RULES;
  const { io, cmds, logs } = fakeIo((a) => (a[3] === "symbolic-ref" ? { out: "origin/main\n" } : undefined));
  const cfg = config({ ...over, hub: { intake: { enabled: ["acme/web:errs", "acme/web:deps"] }, ...(over as { hub?: object }).hub } });
  return { io, cmds, logs, cfg, info: () => intakeInfo(cfg, io, NOW) };
}
const beat = (t: number) => (writeFileSync(join(root, ".intake.beat"), ""), utimesSync(join(root, ".intake.beat"), t / 1000, t / 1000));
const db = (fn: (d: Database) => void) => {
  const d = openDb(join(root, "tender.db"));
  fn(d);
  d.close();
};

test("nextRun: never ran or ran in an earlier every-long slot is due at the next tick; else the next slot's start", () => {
  expect(nextRun(undefined, "1h", NOW)).toEqual({ at: Date.parse("2026-01-01T12:15:00Z"), due: true });
  expect(nextRun(NOW - 58 * MIN, "1h", NOW)).toEqual({ at: Date.parse("2026-01-01T12:15:00Z"), due: true });
  expect(nextRun(NOW - 10 * MIN, "1h", NOW)).toEqual({ at: Date.parse("2026-01-01T12:15:00Z"), due: true });
  expect(nextRun(NOW - 7 * MIN, "1h", NOW)).toEqual({ at: Date.parse("2026-01-01T13:00:00Z"), due: false });
  expect(nextRun(NOW - 7 * MIN, "1d", NOW)).toEqual({ at: Date.parse("2026-01-02T00:00:00Z"), due: false });
  expect(tickAt(Date.parse("2026-01-01T12:15:00Z"))).toBe(Date.parse("2026-01-01T12:15:00Z"));
});

test("info: rules with mode, last run, error, next, counts; not-enabled rules listed; local git only", async () => {
  const s = setup({ hub: { judge: { agent: "claude", model: "opus", maxPerRun: 5 } } });
  beat(NOW - 5 * MIN);
  db((d) => {
    d.run("INSERT INTO intake_runs (rule, ran_at, error) VALUES ('acme/web:errs', ?, 'boom\x1b[31m')", [at(NOW - 5 * MIN)]);
    d.run("INSERT INTO intake_seen (rule, key, ticket_url, state) VALUES ('acme/web:errs', 'a', 'u1', 'open'), ('acme/web:errs', 'b', 'u2', 'reopened'), ('acme/web:errs', 'c', NULL, 'filing')");
    d.run("INSERT INTO events (at, host, repo, ticket, kind, data) VALUES (?, 'box', 'acme/web', 'gh-1', 'recheck', '{\"rule\":\"acme/web:errs\",\"state\":\"gone\"}'), (?, 'box', 'acme/web', 'gh-2', 'judge', '{}')", [at(NOW - 60 * MIN), at(NOW - 3 * MIN)]);
  });
  const i = (await s.info())!;
  expect(i).toMatchObject({ timer: "ok", judge: { agent: "claude", model: "opus", maxPerRun: 5, last: NOW - 3 * MIN }, errors: 1 });
  expect(i.guardrails).toBeUndefined();
  expect(i.rules.map((r) => [r.name, r.enabled, r.mode, r.every])).toEqual([["errs", true, "auto", "1h"], ["deps", true, "judge", "1d"], ["lint", false, "shadow", "1h"]]);
  expect(i.rules[0]).toMatchObject({ ranAt: NOW - 5 * MIN, error: "boom", filed: 2, open: 1, reopened: 1, gone: 1, still: 0, due: false, next: Date.parse("2026-01-01T13:00:00Z") });
  expect(i.rules[1]).toMatchObject({ due: true, ranAt: undefined });
  expect(i.rules[2]!.next).toBeUndefined();
  expect(s.cmds.some((c) => c.includes("fetch") || c.startsWith("gh "))).toBe(false);
  expect(s.cmds.some((c) => c.includes("symbolic-ref"))).toBe(true);
});

test("info: a rule's pending run shows as waiting, blocked or filing in place of its next run", async () => {
  const s = setup();
  beat(NOW - 5 * MIN);
  db((d) => {
    const run = (state: string) => {
      const id = propose(d, NOW, 1, { repo: "acme/web", title: "intake", kind: INTAKE_KIND, dedupeKey: `intake:${state}` }).task.id;
      d.run("UPDATE tasks SET state = ? WHERE id = ?", [state, id]);
      return id;
    };
    d.run("INSERT INTO intake_runs (rule, ran_at, task_id) VALUES ('acme/web:errs', ?, ?), ('acme/web:deps', ?, ?)", [at(NOW - 5 * MIN), run("blocked"), at(NOW - 5 * MIN), run("open")]);
  });
  const i = (await s.info())!;
  expect(i.rules.map((r) => r.pending)).toEqual([{ task: "T-1", state: "blocked" }, { task: "T-2", state: "waiting" }, undefined]);
  const text = intakeScreen(i, 0, "", NOW, 120, 30, palette({})).lines.map((l) => l.map((x) => x.t).join("")).join("\n");
  expect(text).toContain("T-1 blocked");
  expect(text).toContain("T-2 waiting");
});

test("info: judge without a judge in tender.json is judge(off); stale or missing heartbeat; missing db", async () => {
  const s = setup();
  let i = (await s.info())!;
  expect(i.timer).toBe("none");
  expect(i.rules[1]!.mode).toBe("judge(off)");
  expect(i.rules[0]).toMatchObject({ due: true, ranAt: undefined, error: undefined });
  beat(NOW - 21 * MIN);
  i = (await s.info())!;
  expect(i.timer).toBe("late");
});

test("info: a still-empty db is no history; one of another version is a db problem", async () => {
  const s = setup();
  writeFileSync(join(root, "tender.db"), "");
  expect((await s.info())!.problem).toBeUndefined();
  db((d) => d.run(`PRAGMA user_version = ${SCHEMA.version + 1}`));
  expect((await s.info())!.problem).toContain("tender.db unreadable: ");
});

test("info: an invalid config or a missing rule is a problem on the rule; no intake is undefined", async () => {
  const s = setup();
  repoFiles["config.yaml"] = "intake: [nope";
  setBaseSha("b".repeat(40));
  let i = (await s.info())!;
  expect(i.rules.map((r) => r.name)).toEqual(["errs", "deps"]);
  expect(i.rules[0]!.problem).toContain(".tender/ invalid");
  expect(i.errors).toBe(2);
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: a.sh\n";
  setBaseSha("c".repeat(40));
  i = (await s.info())!;
  expect(i.rules[1]!.problem).toBe("no rule deps in .tender/config.yaml");
  expect(await intakeInfo(config(), s.io, NOW)).toBeUndefined();
});

const scr = (...a: Parameters<typeof intakeScreen>) => intakeScreen(...a).lines;
const C = palette({});
const M = palette({ NO_COLOR: "1" });
const text = (l: Line) => l.map((x) => x.t).join("");
const INFO: IntakeInfo = {
  timer: "ok",
  beat: NOW - 5 * MIN,
  judge: { agent: "claude", model: "opus", maxPerRun: 5, last: NOW - 3 * MIN },
  rules: [
    { id: "acme/web:errs", repo: "acme/web", name: "errs", enabled: true, every: "1h", mode: "auto", ranAt: NOW - 30 * MIN, error: "errs.sh exited 1: boom", next: NOW + 38 * MIN, due: false, filed: 3, open: 1, reopened: 1, gone: 1, still: 0 },
    { id: "acme/web:deps", repo: "acme/web", name: "deps", enabled: true, every: "1d", mode: "judge(off)", next: NOW + 8 * MIN, due: true },
    { id: "acme/web:lint", repo: "acme/web", name: "lint", enabled: false, every: "1h", mode: "shadow" },
  ],
  errors: 1,
};

test("view: every line is exactly n columns at any width, colour or not, and the selected rule's error is shown", () => {
  for (const P of [C, M])
    for (const n of [120, 80, 40, 20])
      for (const info of [INFO, { ...INFO, errors: 0 }, { ...INFO, timer: "late" as const }, undefined]) {
        const ls = scr(info, 0, "", NOW, n, 14, P);
        expect(ls).toHaveLength(14);
        for (const l of ls) expect(Bun.stringWidth(text(l))).toBe(n);
      }
  const wide = scr(INFO, 0, "", NOW, 120, 14, C).map(text);
  expect(wide[0]).toContain("timer ok");
  expect(wide.join("\n")).toContain("gone/still");
  expect(wide.slice(1, -1).join("\n")).toContain("errs: errs.sh exited 1: boom");
  expect(wide.find((l) => l.includes("acme/web:lint"))).toContain("not enabled");
  expect(wide.find((l) => l.includes("acme/web:deps"))).toContain(`due ~${hm(NOW + 8 * MIN)}`);
  expect(scr(INFO, 0, "", NOW, 120, 14, C).flat().some((x) => x.t.trim() === "✕" && x.fg === C.bad)).toBe(true);
  const narrow = scr(INFO, 0, "", NOW, 40, 14, C).map(text).join("\n");
  expect(narrow).not.toContain("mode");
  expect(scr(INFO, 1, "", NOW, 80, 14, C).map(text).at(-1)).toContain("i/esc back");
  expect(scr(INFO, 0, "", NOW, 120, 14, M).flat().some((x) => x.fg || x.bg)).toBe(false);
  const late = scr({ ...INFO, timer: "none" }, 0, "", NOW, 120, 14, C).map(text).join("\n");
  expect(late).toContain("timer not running");
  expect(late).toContain("due, timer not running");
  expect(late).toContain("in 38m if the timer runs");
});

test("chip: next run, errors or a stalled timer in warn; dropped before the clock on a narrow header", () => {
  const ok = { ...INFO, errors: 0, rules: INFO.rules.map((r) => ({ ...r, error: undefined })) };
  expect(text(intakeChip(ok, C))).toBe(` ⏲ intake ~${hm(NOW + 8 * MIN)} `);
  expect(intakeChip(INFO, C)[0]).toMatchObject({ t: " intake ✕1 ", fg: C.warn });
  expect(text(intakeChip({ ...ok, timer: "late" }, C))).toBe(" intake timer? ");
  expect(intakeChip(undefined, C)).toEqual([]);
  for (const n of [160, 60, 30]) {
    const top = text(header([], "box", "12:00:00", 2, n, C, undefined, intakeChip(ok, C), intakeChip(ok, C, true)));
    expect(Bun.stringWidth(top)).toBe(n);
    expect(top.includes("intake")).toBe(n === 160);
  }
  expect(text(intakeChip(ok, C, true))).toBe("");
  expect(text(intakeChip(INFO, C, true))).toBe(" intake ✕1 ");
  expect(text(intakeChip({ ...ok, timer: "late" }, C, true))).toBe(" intake timer? ");
  const narrowErr = text(header([], "box", "12:00:00", 2, 80, C, undefined, intakeChip(INFO, C), intakeChip(INFO, C, true)));
  expect(Bun.stringWidth(narrowErr)).toBe(80);
  expect(narrowErr).toContain("intake ✕1");
  expect(narrowErr).toContain("12:00:00");
});

test("review: a named-rule run's .intake.lock is no heartbeat; render-path git never lazy-fetches", async () => {
  const s = setup();
  expect(holdLock(join(root, ".intake.lock"))).toBe(true);
  const envs: (Record<string, string> | undefined)[] = [];
  const run = s.io.run;
  s.io.run = (argv, cwd, secs, o) => (argv[0] === "git" && envs.push(o?.env), run(argv, cwd, secs, o));
  s.cfg.repos["acme/web"]!.secrets = repoSecret;
  expect((await withEnv(SESSION_SECRETS, s.info))!.timer).toBe("none");
  expect(envs.length).toBeGreaterThan(1);
  for (const e of envs) noSessionSecrets(e);
  expect(envs[0]?.PATH).toBe(process.env.PATH!);
});

test("review: no column or timer state falls off at 50 and 40 columns", () => {
  for (const n of [50, 40]) {
    const ls = scr({ ...INFO, timer: "late" }, 0, "", NOW, n, 20, C).map(text);
    expect(ls[0]).toContain("timer late");
    const head = ls.find((l) => l.includes("rule"))!;
    expect(head).toContain("✕");
    if (n === 50) expect(head).toContain("o/f");
    expect(ls[ls.indexOf(head) + 1]).toContain("✕");
    expect(ls[ls.indexOf(head) + 1]).toContain(":errs");
    for (const l of ls) expect(Bun.stringWidth(l)).toBe(n);
  }
});

test("review: the selected rule stays in view and its full 300-char error is readable", () => {
  const rules = Array.from({ length: 22 }, (_, i) => ({ ...INFO.rules[1]!, id: `acme/web:r${i}`, name: `r${i}` }));
  const err = Array.from({ length: 60 }, (_, i) => `w${i}x`).join(" ").slice(0, 300);
  rules[21] = { ...rules[21]!, error: err };
  const ls = scr({ ...INFO, rules }, 21, "", NOW, 120, 16, C);
  const row = ls.find((l) => text(l).includes("acme/web:r21"));
  expect(row?.some((x) => x.bg === C.sel)).toBe(true);
  expect(ls.map(text).join(" ").replace(/\s+/g, " ")).toContain(`r21: ${err}`);
  const top = scr({ ...INFO, rules }, 0, "", NOW, 120, 16, C).map(text);
  expect(top.some((l) => l.includes("acme/web:r0"))).toBe(true);
  for (const l of ls) expect(Bun.stringWidth(text(l))).toBe(120);
});

test("review 2: next values and the timer state are never cut; the repo shrinks before the rule name", () => {
  for (const [n, timer, want] of [[50, "ok", `due ~${hm(NOW + 8 * MIN)}`], [50, "none", "in 38m?"], [40, "none", "due, no timer"], [80, "none", "in 38m if the timer runs"], [120, "late", "due, timer not running"]] as const) {
    const ls = scr({ ...INFO, timer }, 0, "", NOW, n, 20, C).map(text);
    expect(ls.join("\n")).toContain(want);
    expect(ls.join("\n")).not.toMatch(/(due|in) [^ ]*…/);
    expect(ls.some((l) => l.includes(":errs") && l.includes(":deps"))).toBe(false);
    expect(ls.filter((l) => /:(errs|deps|lint) /.test(l))).toHaveLength(3);
  }
});

test("review 2: the full error is reachable by scrolling its detail at 40x14 and 40x7; a lost db problem goes to the footer", () => {
  const err = Array.from({ length: 60 }, (_, i) => `w${i}x`).join(" ").slice(0, 300);
  const info = { ...INFO, rules: [{ ...INFO.rules[0]!, error: err }] };
  for (const h of [14, 7]) {
    expect(scr(info, 0, "", NOW, 40, h, C).map(text).at(-1)).toContain("⏎ full error");
    const { maxBack } = intakeScreen(info, 0, "", NOW, 40, h, C, 0);
    const rows: string[] = [];
    for (let d = 0; d <= maxBack; d++) scr(info, 0, "", NOW, 40, h, C, d).slice(1, -1).forEach((l, i) => (rows[d + i] = text(l)));
    const seen = rows.join(" ").replace(/\s+/g, " ");
    expect(seen).toContain(`errs: ${err}`);
    for (const l of scr(info, 0, "", NOW, 40, h, C, maxBack)) expect(Bun.stringWidth(text(l))).toBe(40);
  }
  expect(scr({ ...INFO, problem: "tender.db unreadable: locked" }, 1, "", NOW, 80, 7, C).map(text).at(-1)).toContain("tender.db unreadable");
});

test("review 3: same-named rules in different repos stay distinct at 50 and 40 columns", () => {
  const twin = (repo: string) => ({ ...INFO.rules[1]!, id: `${repo}:guardrails`, repo, name: "guardrails" });
  for (const repos of [["acme/a", "acme/b"], ["acme/web-long-name-a", "acme/web-long-name-b"], ["acme/web", "other/web"]]) {
    const info = { ...INFO, rules: repos.map(twin) };
    for (const n of [50, 40, 30]) {
      const ls = scr(info, 5, "", NOW, n, 12, C).map(text);
      const head = ls.findIndex((l) => l.includes("rule"));
      const rows = ls.slice(head + 1, head + 3);
      expect(rows[0]).not.toBe(rows[1]);
      expect(rows.every((l) => l.includes(":"))).toBe(true);
    }
  }
});

test("review 4: rule labels are pairwise distinct at every width, lines stay n columns and next is untouched", () => {
  const mk = (repo: string, name: string) => ({ ...INFO.rules[1]!, id: `${repo}:${name}`, repo, name });
  const mix = Array.from({ length: 30 }, (_, i) => mk(["acme/app", "acme/appp", "acme/web", "other/web", "acme/web-long-name-a"][i % 5]!, ["guardrails", "guard-a", "guard-b", "deps", "stale-branches-cleanup"][Math.floor(i / 5) % 5]! + (i >= 25 ? "-x" : "")));
  const sets = [
    [mk("acme/app", "guardrails"), mk("acme/appp", "guardrails")],
    [mk("acme/web", "guard-a"), mk("acme/web", "guard-b")],
    [mk("acme/a", "guardrails"), mk("acme/b", "guardrails")],
    [mk("acme/web", "deps"), mk("acme/web", "deps-weekly"), mk("acme/web", "deps-monthly")],
    mix,
  ];
  for (const rules of sets) {
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
    for (let n = 30; n <= 140; n++) {
      const render = (rs: typeof rules) => scr({ ...INFO, rules: rs }, 0, "", NOW, n, rules.length + 10, C).map(text);
      const ls = render(rules);
      const plain = render(rules.map((r, i) => ({ ...r, id: `r${i}` })));
      expect(ls.every((l) => Bun.stringWidth(l) === n)).toBe(true);
      const head = ls.findIndex((l) => l.startsWith(" rule"));
      const w = /^ rule\s*/.exec(ls[head]!)![0].length - 2;
      const rows = ls.slice(head + 1, head + 1 + rules.length);
      expect(new Set(rows.map((l) => l.slice(1, 1 + w))).size).toBe(rules.length);
      expect(rows.map((l) => l.slice(w + 1))).toEqual(plain.slice(head + 1, head + 1 + rules.length).map((l) => l.slice(w + 1)));
    }
  }
});

test("intake empty and error states say what is missing and what to do at 80 and 200 columns", () => {
  for (const w of [80, 200]) {
    const absent = scr(undefined, 0, "", NOW, w, 14, C).map(text);
    for (const l of absent) expect(Bun.stringWidth(l)).toBe(w);
    expect(absent.join("\n")).toContain("no intake in tender.json");
    expect(absent.join("\n")).toContain("hub.intake.enabled");

    const empty = scr({ ...INFO, rules: [], errors: 0 }, 0, "", NOW, w, 14, C).map(text);
    for (const l of empty) expect(Bun.stringWidth(l)).toBe(w);
    expect(empty.join("\n")).toContain("no rules");
    expect(empty.join("\n")).toContain(".tender/config.yaml");

    const noTimer = scr({ ...INFO, timer: "none" }, 0, "", NOW, w, 14, C).map(text);
    for (const l of noTimer) expect(Bun.stringWidth(l)).toBe(w);
    expect(noTimer.join("\n")).toContain("timer not running");
    expect(noTimer.join("\n")).toContain("tender service intake");

    const badDb = scr({ ...INFO, problem: "tender.db unreadable: locked" }, 0, "", NOW, w, 14, C).map(text);
    for (const l of badDb) expect(Bun.stringWidth(l)).toBe(w);
    expect(badDb.join("\n")).toContain("tender.db unreadable: locked");
    expect(badDb.join("\n")).toContain("tender check");
  }
});

test("phase 8: intake footer omits untruncated rule ID, keeps ? help and q quit, caps rule col at 200, and draws ▌", () => {
  const wide120 = scr(INFO, 0, "", NOW, 120, 20, C);
  expect(text(wide120.at(-1)!)).not.toContain("(acme/web:errs)");
  expect(text(wide120.at(-1)!)).toContain("? help");
  expect(text(wide120.at(-1)!)).toContain("q quit");
  expect(wide120.at(-1)!.some((x) => x.b)).toBe(true);
  expect(wide120.map(text).some((l) => l.startsWith("▌acme/web:errs"))).toBe(true);

  const narrow80 = scr(INFO, 0, "", NOW, 80, 20, C).map(text);
  expect(narrow80.at(-1)).toContain("⏎ full error");
  expect(narrow80.at(-1)).toContain("? help");
  expect(narrow80.at(-1)).toContain("q quit");

  const detail80 = scr(INFO, 0, "", NOW, 80, 20, C, 0).map(text);
  expect(detail80.at(-1)).toContain("? help");
  expect(detail80.at(-1)).toContain("q quit");

  const wide200 = scr(INFO, 0, "", NOW, 200, 20, C).map(text);
  for (const l of wide200) expect(Bun.stringWidth(l)).toBe(200);
  const head200 = wide200.find((l) => l.startsWith(" rule"))!;
  expect(head200.indexOf("mode")).toBeLessThan(60);

  const longId = "my-company-platform/infrastructure-terraform:stale-dependency-updates";
  const longInfo: IntakeInfo = {
    ...INFO,
    rules: [{ ...INFO.rules[1]!, id: longId, repo: "my-company-platform/infrastructure-terraform", name: "stale-dependency-updates" }],
  };
  const long200 = scr(longInfo, 0, "", NOW, 200, 20, C).map(text);
  for (const l of long200) expect(Bun.stringWidth(l)).toBe(200);
  expect(long200.join("\n")).toContain(`▌${longId}`);
  expect(long200.at(-1)).not.toContain(`(${longId})`);
  expect(long200.find((l) => l.startsWith(" rule"))!.indexOf("mode")).toBeLessThan(85);

  const long120 = scr(longInfo, 0, "", NOW, 120, 20, C).map(text);
  for (const l of long120) expect(Bun.stringWidth(l)).toBe(120);
  expect(long120.at(-1)).toContain(`(${longId})`);
  expect(long120.at(-1)).toContain("? help");
  expect(long120.at(-1)).toContain("q quit");

  const long80 = scr(longInfo, 0, "", NOW, 80, 20, C).map(text);
  for (const l of long80) expect(Bun.stringWidth(l)).toBe(80);
  expect(long80.at(-1)).toContain("(my-company-platform/infrastructure-terraform:");
  expect(long80.at(-1)).toContain("? help");
  expect(long80.at(-1)).toContain("q quit");
});

const SR = { repo: "acme/web", threshold: 3, window: "7d" };
const srText = (info: IntakeInfo, w = 100) => intakeScreen(info, 0, "", NOW, w, 30, palette({})).lines.map((l) => l.map((x) => x.t).join(""));

test("intakeInfo: self-report config, its run and only filing/quarantined rows with registry codes; off shows nothing", async () => {
  const { cfg, io, info } = setup({ hub: { intake: { enabled: ["acme/web:errs"], selfReport: SR } } });
  expect((await info())?.selfReport).toEqual({ ...SR, ranAt: undefined, filings: [] });
  db((d) => {
    d.run("INSERT INTO intake_runs (rule, ran_at, error) VALUES (?, ?, ?)", [SELF_REPORT, at(NOW - 5 * MIN), "acme/web is \x1b[31mPUBLIC; hub.intake.selfReport.public must be true to file there"]);
    const row = (key: string, state: string, url: string | null = null) => d.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state) VALUES (?, ?, ?, ?, ?, ?)", [SELF_REPORT, key, url, "2025-12-30T08:00:00Z", at(NOW), state]);
    row("run_file.invalid", "filing");
    row("EVIL-QUARANTINED", "quarantined");
    row("EVIL-CODE", "filing");
    row("run_file.invalid:open", "open");
  });
  const got = (await intakeInfo(cfg, io, NOW))!;
  expect(got.selfReport).toMatchObject({ ...SR, ranAt: NOW - 5 * MIN });
  expect(got.selfReport?.error).toContain("is PUBLIC");
  expect(got.selfReport!.filings.map((f) => f.code)).not.toContain("EVIL-CODE");
  expect(got.selfReport!.filings[0]).toEqual({ code: "run_file.invalid", state: "filing", since: "2025-12-30" });
  expect(got.errors).toBe(1);
  const lines = srText(got);
  const text = lines.join("\n");
  expect(text).toContain(`self-report acme/web · threshold 3/7d · last run`);
  expect(text).toContain(`unresolved: ${WARNINGS["run_file.invalid"].title} · since 2025-12-30`);
  expect(text).toContain("self-report: acme/web is PUBLIC; hub.intake.selfReport.public");
  expect(text).not.toContain("\x1b");
  expect(text).not.toMatch(/EVIL|URL-LEAK/);
  for (const w of [40, 80, 120]) for (const l of srText(got, w)) expect(Bun.stringWidth(l)).toBe(w);
  db((d) => d.run("UPDATE intake_seen SET state = 'quarantined', ticket_url = 'https://evil.example/URL-LEAK' WHERE key = 'run_file.invalid'"));
  const q = srText((await intakeInfo(cfg, io, NOW))!).join("\n");
  expect(q).toContain(`quarantined: ${WARNINGS["run_file.invalid"].title}`);
  expect(q).not.toMatch(/unresolved|EVIL|URL-LEAK/);
  for (const state of ["open", "done", "reopened", "closed"]) {
    db((d) => d.run("UPDATE intake_seen SET state = ? WHERE key = 'run_file.invalid'", [state]));
    const g = (await intakeInfo(cfg, io, NOW))!;
    expect(g.selfReport!.filings).toEqual([]);
    expect(srText(g).join("\n")).not.toMatch(/unresolved|quarantined/);
  }
  db((d) => d.run("UPDATE intake_seen SET state = 'filing', filed_at = ? WHERE key = 'run_file.invalid'", ["\x1b[31mLEAK\n"]));
  const bad = (await intakeInfo(cfg, io, NOW))!;
  expect(bad.selfReport!.filings).toEqual([{ code: "run_file.invalid", state: "filing" }]);
  expect(srText(bad).join("\n")).not.toContain("LEAK");
  const { info: off } = setup();
  expect((await off())?.selfReport).toBeUndefined();
  expect((await off())?.errors).toBe(0);
  expect(srText((await off())!).join("\n")).not.toContain("self-report");
});

test("intakeInfo: self-report without a store has no run and no filings; a long error is clipped to the width", async () => {
  const { info } = setup({ hub: { intake: { enabled: [], selfReport: SR } } });
  const got = (await info())!;
  expect(got.selfReport).toEqual({ ...SR, ranAt: undefined, filings: [] });
  expect(srText(got).join("\n")).toContain("last run never");
  const long = { ...got, selfReport: { ...got.selfReport!, error: "x".repeat(500) } };
  const clipped = srText(long, 60);
  for (const l of clipped) expect(Bun.stringWidth(l)).toBe(60);
  expect(clipped.some((l) => /^ self-report: x+…$/.test(l))).toBe(true);
});

test("intakeInfo and intakeScreen: unresolved and quarantined filings for every rule show rule:key only, never stored URLs or bad rows", async () => {
  const { cfg, io } = setup({ hub: { intake: { enabled: ["acme/web:errs", "acme/web:deps"], selfReport: SR } } });
  db((d) => {
    const row = (rule: string, key: string, state: string, filedAt: string | null = "2025-12-30T08:00:00Z", url: string | null = "https://evil.example/URL-LEAK", facts = '{"secret":"FACT-LEAK"}') =>
      d.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", [rule, key, url, filedAt, at(NOW), state, facts]);
    row("acme/web:errs", "sentry:123", "filing");
    row("acme/web:errs", "bad-date", "filing", "\x1b[31mDATE-LEAK\n");
    row("acme/web:deps", "pkg/foo", "quarantined");
    row("host:custom", "k.1", "quarantined");
    row("acme/web:errs", "bad key \x1b[31m", "filing");
    row("not a rule", "ok-key", "filing");
    row("acme/web:errs", "open-key", "open");
    row("acme/web:errs", "closed-key", "closed");
    row(SELF_REPORT, "run_file.invalid", "filing");
  });
  const got = (await intakeInfo(cfg, io, NOW))!;
  expect(got.filings).toEqual([
    { rule: "acme/web:errs", key: "bad-date", state: "filing" },
    { rule: "acme/web:errs", key: "sentry:123", state: "filing", since: "2025-12-30" },
    { rule: "acme/web:deps", key: "pkg/foo", state: "quarantined" },
    { rule: "host:custom", key: "k.1", state: "quarantined" },
  ]);
  expect(got.selfReport!.filings).toEqual([{ code: "run_file.invalid", state: "filing", since: "2025-12-30" }]);
  const screen = srText(got, 100).join("\n");
  expect(screen).toContain(`unresolved: ${WARNINGS["run_file.invalid"].title} · since 2025-12-30`);
  expect(screen).toContain("unresolved: acme/web:errs:sentry:123 · since 2025-12-30");
  expect(screen).toContain("unresolved: acme/web:errs:bad-date");
  expect(screen).toContain("quarantined: acme/web:deps:pkg/foo");
  expect(screen).toContain("quarantined: host:custom:k.1");
  expect(screen).not.toContain("unresolved: tender:self-report:");
  expect(screen).not.toMatch(/URL-LEAK|FACT-LEAK|DATE-LEAK|bad key|not a rule|open-key|closed-key|\x1b/);
  for (const w of [40, 80, 120]) for (const l of srText(got, w)) expect(Bun.stringWidth(l)).toBe(w);
});

test("intakeScreen: a filing backlog shows a visible count when the header overflows and every key is reachable by scrolling detail", () => {
  const filings = [
    { rule: "acme/web:errs", key: "u01", state: "filing" as const, since: "2026-01-01" },
    ...Array.from({ length: 24 }, (_, i) => ({ rule: "acme/web:errs", key: `q${String(i + 1).padStart(2, "0")}`, state: "quarantined" as const })),
  ];
  const noErr: IntakeInfo = { ...INFO, errors: 0, rules: INFO.rules.map((r) => ({ ...r, error: undefined })), filings };
  expect(errorOf(noErr, 0)).toBe("filings");
  for (const [w, h] of [[80, 24], [40, 7]] as const) {
    const main = scr(noErr, 0, "", NOW, w, h, C).map(text);
    for (const l of main) expect(Bun.stringWidth(l)).toBe(w);
    expect(main.join("\n")).toContain("filings: 1 unresolved, 24 quarantined");
    expect(main.at(-1)).toContain("⏎ filings");
    const { maxBack } = intakeScreen(noErr, 0, "", NOW, w, h, C, 0);
    expect(maxBack).toBeGreaterThan(0);
    const rows: string[] = [];
    for (let d = 0; d <= maxBack; d++) {
      const ls = scr(noErr, 0, "", NOW, w, h, C, d).map(text);
      for (const l of ls) expect(Bun.stringWidth(l)).toBe(w);
      ls.slice(1, -1).forEach((l, i) => (rows[d + i] = l));
    }
    const all = rows.join(" ").replace(/\s+/g, " ");
    expect(all).toContain("unresolved: acme/web:errs:u01 · since 2026-01-01");
    expect(all).toContain("quarantined: acme/web:errs:q24");
  }
  const withErr: IntakeInfo = { ...INFO, rules: [{ ...INFO.rules[0]!, error: "unexpected ticket URL for u01; the marker search finds it next run" }], filings };
  expect(errorOf(withErr, 0)).toBe("acme/web:errs");
  const errMain = scr(withErr, 0, "", NOW, 80, 24, C).map(text);
  expect(errMain.join("\n")).toContain("filings: 1 unresolved, 24 quarantined");
  expect(errMain.join("\n")).toContain("errs: unexpected ticket URL for u01");
  expect(errMain.join("\n")).not.toContain("https://");
  expect(errMain.at(-1)).toContain("⏎ error/filings");
  const { maxBack: errMax } = intakeScreen(withErr, 0, "", NOW, 80, 24, C, 0);
  const errDetail = Array.from({ length: errMax + 1 }, (_, d) => scr(withErr, 0, "", NOW, 80, 24, C, d).slice(1, -1).map(text).join("\n")).join("\n");
  expect(errDetail).toContain("errs: unexpected ticket URL for u01");
  expect(errDetail).toContain("quarantined: acme/web:errs:q24");
});

test("intakeScreen: long rule IDs over 120 chars keep their full distinguishing suffix in detail", () => {
  const repo = `org/${"a".repeat(95)}`;
  const r1 = `${repo}:abcdefghijklmnopqrstuvw`;
  const r2 = `${repo}:abcdefghijklmnopqrstxyz`;
  const info: IntakeInfo = {
    ...INFO,
    errors: 0,
    rules: INFO.rules.map((r) => ({ ...r, error: undefined })),
    filings: [
      { rule: r1, key: "x", state: "quarantined" },
      { rule: r2, key: "x", state: "quarantined" },
    ],
  };
  for (const w of [160, 80]) {
    const { maxBack } = intakeScreen(info, 0, "", NOW, w, 24, C, 0);
    const rows: string[] = [];
    for (let d = 0; d <= maxBack; d++) {
      const ls = scr(info, 0, "", NOW, w, 24, C, d).map(text);
      for (const l of ls) expect(Bun.stringWidth(l)).toBe(w);
      ls.slice(1, -1).forEach((l, i) => (rows[d + i] = l));
    }
    const detailText = rows.map((l) => l.trim()).join("");
    expect(detailText).toContain(`quarantined: ${r1}:x`);
    expect(detailText).toContain(`quarantined: ${r2}:x`);
  }
});
