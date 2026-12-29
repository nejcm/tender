import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, openHubDb, SCHEMA } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { hubEvents } from "../src/hub/runs";
import { LIMIT, MIN_MERGED, MIN_SHADOW, recommend, stats, statsTable } from "../src/stats";
import { parseArgs } from "../src/args";
import { config, fakeIo, repoFiles, root, useTempRoot } from "./helpers";

useTempRoot();

const NOW = Date.parse("2026-06-01T00:00:00Z");
const HOUR = 3_600_000;
const ago = (days: number, hours = 0) => new Date(NOW - days * 86_400_000 + hours * HOUR).toISOString();
const url = (n: number, repo = "acme/web") => `https://github.com/${repo}/pull/${n}`;
const pr = (n: number, over: object = {}) => ({
  number: n,
  url: url(n),
  state: "MERGED",
  headRefName: `agent/gh-${n}`,
  headRefOid: `sha${n}`,
  isCrossRepository: false,
  createdAt: ago(5),
  mergedAt: ago(5, 4),
  body: "",
  files: [{ path: "docs/a.md" }],
  ...over,
});
const revert = (n: number, of: string) => pr(n, { headRefName: `revert-${n}`, body: `Reverts ${of}\n\nmore`, files: [{ path: "src/x.ts" }] });

function setup(list: object[] | ((search: string) => object[]), seed: (ev: (kind: string, ticket: string, data?: object, at?: string, repo?: string) => void, db: ReturnType<typeof openDb>) => void = () => {}) {
  repoFiles["config.yaml"] = 'autoMerge: shadow\ntrust:\n  - { paths: ["docs/**"], autoMerge: intelligent }\n';
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  const db = openDb(join(root, "tender.db"));
  seed((kind, ticket, data, at = ago(1), repo = "acme/web") => db.run("INSERT INTO events (at, host, repo, ticket, kind, data) VALUES (?, 'box', ?, ?, ?, ?)", [at, repo, ticket, kind, data ? JSON.stringify(data) : null]), db);
  db.close();
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify(typeof list === "function" ? list(a[a.indexOf("--search") + 1]!) : list) } : undefined));
  return { cmds, logs, go: (days?: number, by?: "type" | "agent") => stats(cfg, io, { now: NOW, days, by }) };
}

test("stats: merged, reverts, rounds and hours per trust path; only GitHub-button reverts of this repo's agent PRs count", async () => {
  const s = setup(
    [
      pr(1),
      pr(2, { mergedAt: ago(5, 10) }),
      pr(3, { files: [{ path: "src/a.ts" }] }),
      pr(4, { files: [{ path: "docs/a.md" }, { path: "src/a.ts" }] }),
      pr(8, { files: [{ path: "docs/b.md", changeType: "RENAMED" }] }),
      pr(9, { files: Array.from({ length: 100 }, (_, i) => ({ path: `docs/${i}.md` })) }),
      pr(12),
      pr(5, { state: "CLOSED", mergedAt: null }),
      pr(6, { headRefName: "feat/x" }),
      pr(7, { headRefName: "agent/gh-7", isCrossRepository: true }),
      revert(20, "acme/web#1"),
      revert(11, "acme/web#12"),
      revert(21, "acme/web#6"),
      revert(22, "acme/api#2"),
      { ...revert(23, "acme/web#3"), state: "OPEN" },
      pr(24, { headRefName: "revert-24", body: 'Revert "fix" by hand (#2)' }),
    ],
    (ev) => {
      ev("feedback-round", "gh-1");
      ev("feedback-round", "gh-1");
      ev("feedback-round", "gh-2");
      ev("feedback-round", "gh-3", {}, ago(1), "acme/api");
    },
  );
  const r = await s.go();
  expect(s.cmds).toContain(`gh pr list --repo acme/web --state all --search created:>=2026-03-03 sort:created-desc --limit ${LIMIT} --json number,url,state,headRefName,headRefOid,isCrossRepository,createdAt,mergedAt,body,files`);
  expect(r.repos[0]!.paths).toEqual([
    { path: "docs/**", mode: "intelligent", merged: 3, reverted: 1, rounds: 1, medianHoursToMerge: 4, shadow: { agreed: 0, total: 0 }, recommend: undefined },
    { path: "(rest)", mode: "shadow", merged: 1, reverted: 0, rounds: 0, medianHoursToMerge: 4, shadow: { agreed: 0, total: 0 }, recommend: undefined },
    { path: "(mixed)", mode: null, merged: 3, reverted: 0, rounds: 0, medianHoursToMerge: 4, shadow: { agreed: 0, total: 0 }, recommend: undefined },
  ]);
});

test("stats: the window bounds PRs and events, and a full page reaching past it ends the listing", async () => {
  const list = [pr(1), pr(2, { createdAt: ago(31) }), ...Array.from({ length: LIMIT - 2 }, (_, i) => pr(100 + i, { headRefName: "feat/x" }))];
  const s = setup(list, (ev) => {
    ev("feedback-round", "gh-1", {}, ago(40));
    ev("gate", "gh-1", { pr: url(1), head: "sha1", mode: "shadow", merge: true }, ago(40));
  });
  const r = await s.go(30);
  expect(s.cmds.find((c) => c.startsWith("gh pr list"))).toContain("created:>=2026-05-02");
  expect(s.cmds.filter((c) => c.startsWith("gh pr list"))).toHaveLength(1);
  expect(statsTable(r)).toContain("(30 days)");
  expect(statsTable(await s.go(1))).toContain("(1 day)");
  expect(r.repos[0]).toMatchObject({ truncated: false, paths: [{ path: "docs/**", merged: 1, rounds: 0, shadow: { agreed: 0, total: 0 } }] });
});

test("stats: a full page the window cannot step past is flagged", async () => {
  const s = setup([pr(1), ...Array.from({ length: LIMIT - 1 }, (_, i) => pr(100 + i, { headRefName: "feat/x" }))]);
  const r = await s.go(30);
  expect(s.cmds.filter((c) => c.startsWith("gh pr list")).map((c) => c.split(" --search ")[1]!.split(" --limit")[0])).toEqual(["created:>=2026-05-02 sort:created-desc", `created:2026-05-02..${ago(5)} sort:created-desc`]);
  expect(r.repos[0]).toMatchObject({ truncated: true, paths: [{ path: "docs/**", merged: 1 }] });
  expect(statsTable(r)).toContain(`acme/web: ${LIMIT} or more PRs opened in one second, so some may be missing`);
});

test("stats: past a full page the window steps back to its oldest PR, so every PR counts once", async () => {
  const at = (i: number) => new Date(Date.parse(ago(5)) - i * 1000).toISOString();
  const all = Array.from({ length: LIMIT + 1 }, (_, i) => pr(i + 1, { createdAt: at(i), mergedAt: ago(5, 4) }));
  const s = setup((search) => (search.includes("..") ? all.slice(LIMIT - 1) : all.slice(0, LIMIT)));
  const r = await s.go();
  expect(s.cmds.filter((c) => c.startsWith("gh pr list")).map((c) => c.split(" --search ")[1]!.split(" --limit")[0])).toEqual(["created:>=2026-03-03 sort:created-desc", `created:2026-03-03..${at(LIMIT - 1)} sort:created-desc`]);
  expect(r.repos[0]).toMatchObject({ truncated: false, paths: [{ path: "docs/**", merged: LIMIT + 1 }] });
});

test("stats: a ticket closed as not planned counts as closed for the judge, and each return's reopen as a recheck", async () => {
  const s = setup([], (ev, db) => {
    const rule = "acme/web:errs";
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, state) VALUES (?, 'k1', 'https://github.com/acme/web/issues/1', 'canceled')", [rule]);
    ev("judge", "gh-1", { rule, labels: [] }, ago(2));
    for (const happened of ["2026-01-02T00:00:00.000Z", "2026-02-02T00:00:00.000Z"]) ev("recheck", "gh-2", { rule, key: "k2", state: "still", happened });
  });
  expect((await s.go()).repos[0]).toMatchObject({ judge: { agreed: 1, disagreed: 0, ignored: 0 }, recheck: { rechecked: 2, reopened: 2 } });
});

test("stats: shadow agrees when would-merge was merged at that head, or not-merge was not", async () => {
  const s = setup(
    [pr(1), pr(2, { headRefOid: "pushed" }), pr(3, { state: "CLOSED", mergedAt: null }), pr(4), pr(5, { state: "CLOSED", mergedAt: null }), pr(6, { state: "OPEN", mergedAt: null }), pr(7), pr(8)],
    (ev) => {
      const gate = (n: number, merge: boolean, head = `sha${n}`, mode = "shadow") => ev("gate", `gh-${n}`, { pr: url(n), head, mode, merge, reason: "r" });
      gate(1, false);
      gate(1, true);
      gate(2, true, "sha2");
      gate(3, true);
      gate(4, false);
      gate(5, false);
      gate(6, true);
      gate(7, false, "sha7", "intelligent");
      gate(8, true);
      ev("merged", "gh-8", { pr: url(8), auto: true, mode: "intelligent" });
    },
  );
  expect((await s.go()).repos[0]!.paths[0]!.shadow).toEqual({ agreed: 2, total: 5 });
});

test("stats: judge verdicts against what happened next, for repo and operator rules, and recheck reopens", async () => {
  const s = setup([], (ev, db) => {
    const rule = "acme/web:errs";
    for (const [n, state] of [[1, "open"], [2, "closed"], [3, "done"], [4, "open"], [5, "closed"], [7, "reopened"], [8, "rechecking"]] as const)
      db.run("INSERT INTO intake_seen (rule, key, ticket_url, state) VALUES (?, ?, ?, ?)", [rule, `k${n}`, `https://github.com/acme/web/issues/${n}`, state]);
    ev("start", "gh-4", {}, ago(3));
    ev("judge", "gh-1", { rule, labels: ["agent"] }, ago(2));
    ev("start", "gh-1");
    ev("judge", "gh-2", { rule, labels: [] }, ago(2));
    ev("judge", "gh-3", { rule, labels: ["agent"] }, ago(2));
    ev("judge", "gh-4", { rule, labels: [] }, ago(2));
    ev("start", "gh-4");
    ev("judge", "gh-5", { rule, fromComment: true }, ago(2));
    ev("judge", "gh-5", { rule, gaveUp: true }, ago(2));
    ev("judge", "gh-6", { rule, labels: [] }, ago(2));
    ev("judge", "gh-7", { rule, labels: [] }, ago(2));
    ev("judge", "gh-8", { rule, labels: ["agent"] }, ago(2));
    const op = "host:acme/web:ops";
    for (const [n, state] of [[10, "closed"], [11, "done"]] as const)
      db.run("INSERT INTO intake_seen (rule, key, ticket_url, state) VALUES (?, ?, ?, ?)", [op, `k${n}`, `https://github.com/acme/web/issues/${n}`, state]);
    ev("judge", "gh-10", { rule: op, labels: [] }, ago(2));
    ev("judge", "gh-11", { rule: op, labels: ["agent"] }, ago(2));
    ev("recheck", "gh-2", { rule, key: "k2", state: "gone" });
    ev("recheck", "gh-3", { rule, key: "k3", state: "still" });
    ev("recheck", "gh-9", { rule, key: "k9", state: "still" }, ago(1), "acme/api");
  });
  const r = (await s.go()).repos[0]!;
  expect(r.judge).toEqual({ agreed: 3, disagreed: 3, ignored: 3 });
  expect(r.recheck).toEqual({ rechecked: 2, reopened: 1 });
});

test("stats --by type: each ticket under its latest start's type, (unknown) without one, parks over tickets started", async () => {
  const s = setup([pr(1), pr(2), pr(3, { state: "CLOSED", mergedAt: null }), pr(5), revert(20, "acme/web#2")], (ev) => {
    ev("start", "gh-1", { type: "bug" }, ago(3));
    ev("start", "gh-1", { type: "feature" }, ago(2));
    ev("feedback-round", "gh-1");
    ev("feedback-round", "gh-1");
    ev("start", "gh-2", { type: "bug" });
    ev("start", "gh-3", { type: "bug" });
    ev("park", "gh-3", { why: "stall" });
    ev("start", "gh-4", { agent: "claude", model: "opus", source: "web" });
    ev("park", "gh-4", { why: "stall" });
    ev("park", "gh-4", { why: "feedback rounds" });
    ev("park", "gh-7", { why: "stall" });
    ev("start", "gh-6", { type: "bug" }, ago(1), "acme/api");
  });
  const r = await s.go(undefined, "type");
  expect(r.repos[0]!.byType).toEqual([
    { type: "bug", started: 2, parked: 1, merged: 1, reverted: 1, rounds: 0, medianHoursToMerge: 4, phases: {} },
    { type: "feature", started: 1, parked: 0, merged: 1, reverted: 0, rounds: 2, medianHoursToMerge: 4, phases: {} },
    { type: "(unknown)", started: 1, parked: 1, merged: 1, reverted: 0, rounds: 0, medianHoursToMerge: 4, phases: {} },
  ]);
  expect(statsTable(r)).toContain(
    [
      "by type",
      "  repo      type       merged  reverted  rounds  parks  hours  phases",
      "  acme/web  bug        1       1         0       1/2    4      -",
      "  acme/web  feature    1       0         2       0/1    4      -",
      "  acme/web  (unknown)  1       0         0       1/1    4      -",
      "  Note: parks tender did not record (a label a human added) are not counted.",
    ].join("\n"),
  );
});

test("stats --by type: aggregates median per-phase wall time by type, slowest first, and validates phase events", async () => {
  const s = setup([pr(1), pr(2), pr(3)], (ev) => {
    ev("start", "gh-1", { type: "bug" }, ago(3));
    ev("start", "gh-2", { type: "bug" }, ago(2));
    ev("start", "gh-3", { type: "docs" }, ago(2));
    ev("phase", "gh-1", { key: "clarify", startedAt: 1000, endedAt: 31_000, durationMs: 30_000, type: "docs" });
    ev("phase", "gh-1", { key: "review", startedAt: 31_000, endedAt: 391_000, durationMs: 360_000, type: "bug" });
    ev("phase", "gh-2", { key: "review", startedAt: 1000, endedAt: 481_000, durationMs: 480_000, type: "bug" });
    ev("phase", "gh-2", { key: "verify", startedAt: 500_000, endedAt: 620_000, type: "bug" });
    ev("phase", "gh-2", { key: "alpha", startedAt: 620_000, endedAt: 740_000, durationMs: 120_000, type: "bug" });
    ev("phase", "gh-99", { key: "verify", durationMs: 90_000, type: "docs" });
    ev("phase", "gh-100", { key: "fix", durationMs: 60_000 });
    ev("phase", "gh-100", { key: "fix\n\x1b[31m", durationMs: 60_000 });
    ev("phase", "gh-1", { key: "Bad_Key", durationMs: 60_000 });
    ev("phase", "gh-1", { key: "-leading", durationMs: 60_000 });
    ev("phase", "gh-1", { key: "a".repeat(41), durationMs: 60_000 });
    ev("phase", "gh-1", { key: "", durationMs: 60_000 });
    ev("phase", "gh-1", { key: "\x1b[2J", durationMs: 1000 });
    ev("phase", "gh-1", { key: "bad-neg", durationMs: -10 });
    ev("phase", "gh-1", { key: "bad-order", startedAt: 500_000, endedAt: 400_000 });
    ev("phase", "gh-1", { key: "bad-order-dur", startedAt: 500_000, endedAt: 400_000, durationMs: 100_000 });
    ev("phase", "gh-1", { key: "bad-mismatch", startedAt: 100_000, endedAt: 200_000, durationMs: 50_000 });
    ev("phase", "gh-1", { key: "bad-null-start", startedAt: null, endedAt: 200_000, durationMs: 0 });
    ev("phase", "gh-1", { key: "bad-overflow", startedAt: -1e308, endedAt: 1e308 });
    ev("phase", "gh-1", { key: "over-30d", durationMs: 30 * 86_400_000 + 1 });
    ev("phase", "gh-1", { key: "over-30d-span", startedAt: 0, endedAt: 30 * 86_400_000 + 1 });
    ev("phase", "gh-1", { key: "missing-dur" });
    ev("phase", "gh-1", { key: "review", durationMs: 999_000, type: "bug" }, ago(1), "acme/api");
  });
  const r = await s.go(undefined, "type");
  expect(r.repos[0]!.byType).toEqual([
    {
      type: "bug",
      started: 2,
      parked: 0,
      merged: 2,
      reverted: 0,
      rounds: 0,
      medianHoursToMerge: 4,
      phases: {
        review: { count: 2, medianMs: 420_000 },
        alpha: { count: 1, medianMs: 120_000 },
        verify: { count: 1, medianMs: 120_000 },
        clarify: { count: 1, medianMs: 30_000 },
      },
    },
    {
      type: "docs",
      started: 1,
      parked: 0,
      merged: 1,
      reverted: 0,
      rounds: 0,
      medianHoursToMerge: 4,
      phases: { verify: { count: 1, medianMs: 90_000 } },
    },
    {
      type: "(unknown)",
      started: 0,
      parked: 0,
      merged: 0,
      reverted: 0,
      rounds: null,
      medianHoursToMerge: null,
      phases: { fix: { count: 1, medianMs: 60_000 } },
    },
  ]);
  expect(Object.keys(r.repos[0]!.byType![0]!.phases)).toEqual(["review", "alpha", "verify", "clarify"]);
  const tbl = statsTable(r);
  expect(tbl).toContain(
    [
      "by type",
      "  repo      type       merged  reverted  rounds  parks  hours  phases",
      "  acme/web  bug        2       0         0       0/2    4      review 7m, alpha 2m, verify 2m, clarify 30s",
      "  acme/web  docs       1       0         0       0/1    4      verify 1m",
      "  acme/web  (unknown)  0       0         -       -      -      fix 1m",
      "  Note: parks tender did not record (a label a human added) are not counted.",
    ].join("\n"),
  );
  expect(tbl).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
});

test("stats --by type: phases table cell shows slowest 5 with +N more while json keeps all phases", async () => {
  const s = setup([pr(1)], (ev) => {
    ev("start", "gh-1", { type: "bug" }, ago(2));
    ev("phase", "gh-1", { key: "p1", durationMs: 30 * 86_400_000 });
    ev("phase", "gh-1", { key: "p2", durationMs: 600_000 });
    ev("phase", "gh-1", { key: "p3", durationMs: 540_000 });
    ev("phase", "gh-1", { key: "p4", durationMs: 480_000 });
    ev("phase", "gh-1", { key: "p5", durationMs: 420_000 });
    ev("phase", "gh-1", { key: "p6", durationMs: 360_000 });
    ev("phase", "gh-1", { key: "p7", durationMs: 300_000 });
  });
  const r = await s.go(undefined, "type");
  expect(Object.keys(r.repos[0]!.byType![0]!.phases)).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
  const tbl = statsTable(r);
  expect(tbl).toContain("p1 30d0h, p2 10m, p3 9m, p4 8m, p5 7m, +2 more");
  expect(tbl).not.toContain("p6");
  expect(tbl).not.toContain("p7");
});

test("POST /v1/events accepts phase events into the hub store for tender stats --by type", async () => {
  const file = join(root, "hub.db");
  const db = openHubDb(file);
  ownerToken(db, NOW, "nejc");
  const token = redeem(db, NOW, newAgent(db, NOW, "w1")).token;
  const api = hub(db, () => NOW, [], () => {});
  const post = (body: object) =>
    api.fetch(new Request("http://hub/v1/events", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
  expect((await post({ kind: "start", repo: "acme/web", ticket: "gh-1", data: { type: "bug" } })).status).toBe(200);
  expect((await post({ kind: "phase", repo: "acme/web", ticket: "gh-1", data: { key: "review", startedAt: NOW - 420_000, endedAt: NOW, durationMs: 420_000, type: "bug" }, once: `review:${NOW - 420_000}` })).status).toBe(200);
  db.close();

  repoFiles["config.yaml"] = "autoMerge: off\n";
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { db: file } });
  const { io } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: "[]" } : undefined));
  const r = await stats(cfg, io, { now: NOW, by: "type" });
  expect(r.repos[0]!.byType).toEqual([
    { type: "bug", started: 1, parked: 0, merged: 0, reverted: 0, rounds: null, medianHoursToMerge: null, phases: { review: { count: 1, medianMs: 420_000 } } },
  ]);
});

test("stats: a gate, merged or judge event a token posts is stored but never counts; the hub's own do", async () => {
  const file = join(root, "hub.db");
  const db = openHubDb(file);
  ownerToken(db, NOW, "nejc");
  const token = redeem(db, NOW, newAgent(db, NOW, "w1")).token;
  const api = hub(db, () => NOW, [], () => {});
  const post = (kind: string, n: number, data: object) =>
    api.fetch(new Request("http://hub/v1/events", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ kind, repo: "acme/web", ticket: `gh-${n}`, data }) }));
  const verdict = (n: number, merge: boolean) => ({ pr: url(n), head: `sha${n}`, mode: "shadow", merge, reason: "r" });
  for (const n of [1, 2]) hubEvents(db, "hub", () => {})("gate", "acme/web", `gh-${n}`, verdict(n, n === 1));
  hubEvents(db, "hub", () => {})("judge", "acme/web", "gh-1", { rule: "r", labels: [] });
  for (const res of [await post("judge", 2, { rule: "r", labels: [] }), await post("gate", 2, verdict(2, true)), await post("gate", 3, verdict(3, true)), await post("merged", 1, { pr: url(1), auto: true })]) expect(res.status).toBe(200);
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind IN ('gate', 'merged', 'judge')").get()).toEqual({ n: 7 });
  db.close();

  repoFiles["config.yaml"] = "autoMerge: shadow\n";
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }], hub: { db: file } });
  const { io } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([pr(1), pr(2), pr(3)]) } : undefined));
  const r = (await stats(cfg, io, { now: NOW })).repos[0]!;
  expect(r.paths[0]!.shadow).toEqual({ agreed: 1, total: 2 });
  expect(r.judge).toEqual({ agreed: 0, disagreed: 0, ignored: 1 });
});

test("stats --by type: a hub type with control or escape characters prints on one row, and one with nothing left is (unknown)", async () => {
  const s = setup([], (ev) => {
    ev("start", "gh-1", { type: "bug\n  acme/web  fake  9\x1b[31m" });
    ev("start", "gh-2", { type: "\x1b[2J\n" });
  });
  const r = await s.go(undefined, "type");
  expect(r.repos[0]!.byType!.map((t) => t.type)).toEqual(["bug acme/web fake 9", "(unknown)"]);
  const table = statsTable(r);
  expect(table).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  expect(table.split("\n").filter((l) => l.includes("fake"))).toHaveLength(1);
});

test("stats --by agent: one row per agent/model under each ticket's latest start, small groups marked, no phases", async () => {
  const many = Array.from({ length: MIN_MERGED }, (_, i) => pr(100 + i));
  const s = setup([pr(1), pr(2), pr(3), pr(5), revert(200, "acme/web#2"), ...many], (ev) => {
    ev("start", "gh-1", { agent: "codex", model: "gpt-5" }, ago(3));
    ev("start", "gh-1", { agent: "claude", model: "opus", effort: "high" }, ago(2));
    ev("feedback-round", "gh-1");
    ev("start", "gh-2", { agent: "claude", model: "opus", effort: "low" });
    ev("park", "gh-2", { why: "stall" });
    ev("start", "gh-3", { agent: "codex" });
    ev("start", "gh-4", { agent: "codex\n\x1b[31m", model: "\x1b[2J" });
    ev("start", "gh-6", { type: "bug" });
    ev("start", "gh-7", { agent: "claude", model: "opus" }, ago(1), "acme/api");
    ev("phase", "gh-1", { key: "review", durationMs: 60_000 });
    for (const p of many) ev("start", `gh-${p.number}`, { agent: "claude", model: "sonnet" });
  });
  const r = await s.go(undefined, "agent");
  expect(r.repos[0]!.byAgent).toEqual([
    { agent: "claude/opus", started: 2, parked: 1, merged: 2, reverted: 1, rounds: 0.5, medianHoursToMerge: 4 },
    { agent: "claude/sonnet", started: MIN_MERGED, parked: 0, merged: MIN_MERGED, reverted: 0, rounds: 0, medianHoursToMerge: 4 },
    { agent: "codex/(default)", started: 2, parked: 0, merged: 1, reverted: 0, rounds: 0, medianHoursToMerge: 4 },
    { agent: "(unknown)", started: 1, parked: 0, merged: 1, reverted: 0, rounds: 0, medianHoursToMerge: 4 },
  ]);
  expect(r.repos[0]).not.toHaveProperty("byType");
  const table = statsTable(r);
  expect(table).toContain(
    [
      "by agent",
      "  repo      agent/model      merged  reverted  rounds  parks  hours",
      "  acme/web  claude/opus      2*      1         0.5     1/2    4",
      "  acme/web  claude/sonnet    20      0         0       0/20   4",
      "  acme/web  codex/(default)  1*      0         0       0/2    4",
      "  acme/web  (unknown)        1*      0         0       0/1    4",
      "  * fewer than 20 merged PRs, a small sample.",
      "  Note: parks tender did not record (a label a human added) are not counted.",
    ].join("\n"),
  );
  expect(table).not.toContain("by type");
});

test("stats --by takes type or agent and refuses anything else", () => {
  for (const by of ["type", "agent"]) expect(parseArgs(["stats", "--by", by])).toMatchObject({ cmd: "stats", opts: { "--by": by } });
  expect(parseArgs(["stats", "--by", "nope"])).toEqual({ error: "--by takes type or agent" });
});

test("stats without --by type: output unchanged, no byType", async () => {
  const s = setup([pr(1), pr(2)], (ev) => {
    ev("start", "gh-1", { type: "bug" });
    ev("park", "gh-1", { why: "stall" });
  });
  const plain = await s.go();
  const typed = await s.go(undefined, "type");
  expect(Object.keys(plain.repos[0]!)).toEqual(["repo", "truncated", "paths", "judge", "recheck", "warnings"]);
  const { byType, ...rest } = typed.repos[0]!;
  expect(byType).toHaveLength(2);
  expect(JSON.stringify({ ...typed, repos: [rest] }, null, 2)).toBe(JSON.stringify(plain, null, 2));
  expect(statsTable(typed).replace(/\n\nby type\n[^]*?are not counted\./, "")).toBe(statsTable(plain));
  expect(statsTable(plain)).not.toContain("by type");
});

test("recommend: one mode up, only past every threshold, never from off or for a reverted path", () => {
  const ok = { mode: "shadow" as const, merged: MIN_MERGED, reverted: 0, shadow: { agreed: 19, total: MIN_SHADOW } };
  expect(recommend(ok)).toBe("intelligent");
  expect(recommend({ ...ok, shadow: { agreed: 18, total: MIN_SHADOW } })).toBeUndefined();
  expect(recommend({ ...ok, shadow: { agreed: MIN_SHADOW - 1, total: MIN_SHADOW - 1 } })).toBeUndefined();
  expect(recommend({ ...ok, merged: MIN_MERGED - 1 })).toBeUndefined();
  expect(recommend({ ...ok, reverted: 1 })).toBeUndefined();
  expect(recommend({ ...ok, mode: "intelligent" })).toBe("all");
  expect(recommend({ ...ok, mode: "off" })).toBeUndefined();
  expect(recommend({ ...ok, mode: "all" })).toBeUndefined();
});

test("stats --json shape, the table and its recommendation line", async () => {
  const list = Array.from({ length: MIN_MERGED }, (_, i) => pr(i + 1));
  const s = setup(list);
  const r = await s.go();
  expect(Object.keys(r)).toEqual(["host", "days", "since", "limit", "shadowAssumes", "repos", "recommendations"]);
  expect(Object.keys(r.repos[0]!)).toEqual(["repo", "truncated", "paths", "judge", "recheck", "warnings"]);
  expect(r.recommendations).toEqual([`acme/web docs/**: ${MIN_MERGED} merged, 0 reverts → consider \`all\` (now \`intelligent\`): thresholds met, but the sample cannot show how large changes, edited tests and unassessed medium changes fare, which \`all\` also merges`]);
  expect(statsTable(r)).toEndWith(`Note: ${r.shadowAssumes}.`);
  expect(JSON.parse(JSON.stringify(r))).toMatchObject({ host: "box", days: 90, limit: LIMIT, repos: [{ repo: "acme/web", paths: [{ path: "docs/**", mode: "intelligent", merged: MIN_MERGED, recommend: "all" }] }] });
  const table = statsTable(r);
  expect(table).toContain("  path     mode         merged  reverted  rounds  hours  shadow");
  expect(table).toContain("  docs/**  intelligent  20      0         0       4      -");
  expect(table).toContain("judge: 0 agreed, 0 disagreed, 0 not acted on; recheck: 0 of 0 reopened");
});

test("stats: a failed listing or a renamed repo is reported, never fatal; nothing is written", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }] });
  const { io, cmds } = fakeIo((a) => (a[1] === "pr" ? { code: 1, err: "nope" } : undefined));
  const r = await stats(cfg, io, { now: NOW });
  expect(r.repos[0]).toMatchObject({ repo: "acme/web", error: "gh pr list: nope", paths: [] });
  expect(statsTable(r)).toContain("acme/web: skipped, gh pr list: nope");
  expect(cmds.every((c) => /^(gh (repo view|pr list)|git -C \S+ (rev-parse|ls-tree|cat-file))/.test(c))).toBe(true);
});

test("stats: PRs under several trust rules, one of them off, never get a recommendation", async () => {
  const list = Array.from({ length: MIN_MERGED }, (_, i) => pr(i + 1, { files: [{ path: "private/a" }, { path: "src/a.ts" }] }));
  const s = setup(list);
  repoFiles["config.yaml"] = 'autoMerge: intelligent\ntrust:\n  - { paths: ["private/**"], autoMerge: off }\n';
  const r = await s.go();
  expect(r.repos[0]!.paths).toMatchObject([{ path: "(mixed)", mode: null, merged: MIN_MERGED }]);
  expect(r.recommendations).toEqual([]);
});

const content = () => readFileSync(join(root, "tender.db")).toString("hex");

test("stats never creates or writes tender.db's content, live or not, and refuses a store of another version", async () => {
  const none = setup([]);
  rmSync(join(root, "tender.db"));
  expect((await none.go()).repos[0]!.judge).toEqual({ agreed: 0, disagreed: 0, ignored: 0 });
  expect(existsSync(join(root, "tender.db"))).toBe(false);

  const closed = openDb(join(root, "tender.db"));
  closed.run("INSERT INTO events (at, host, repo, ticket, kind, data) VALUES (?, 'box', 'acme/web', 'gh-1', 'recheck', '{\"state\":\"still\"}')", [ago(1)]);
  closed.close();
  const before = content();
  expect((await none.go()).repos[0]!.recheck).toEqual({ rechecked: 1, reopened: 1 });
  expect(content()).toBe(before);
  rmSync(join(root, "tender.db"));

  const writer = openDb(join(root, "tender.db"));
  writer.run("INSERT INTO events (at, host, repo, ticket, kind, data) VALUES (?, 'box', 'acme/web', 'gh-1', 'recheck', '{\"state\":\"gone\"}')", [ago(1)]);
  const live = [content(), readFileSync(join(root, "tender.db-wal")).toString("hex")];
  expect((await none.go()).repos[0]!.recheck).toEqual({ rechecked: 1, reopened: 0 });
  expect([content(), readFileSync(join(root, "tender.db-wal")).toString("hex")]).toEqual(live);
  writer.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  writer.close();
  expect(none.go()).rejects.toThrow("tender.db is not a tender store of this tender version (application_id");
});

test.each([
  ["a fake 40 merged\\u202e/**", "  a fake 40 merged /**"],
  ["a\\e[2J\\nfake 40 merged/**", "no recommendations: .tender/ unreadable"],
])("stats: the table holds no control or format character of the trust path %s", async (path, want) => {
  const s = setup([pr(1, { files: [{ path: "a fake 40 merged\u202e/x.md" }] })]);
  repoFiles["config.yaml"] = `autoMerge: shadow\ntrust:\n  - { paths: ["${path}"], autoMerge: intelligent }\n`;
  const table = statsTable(await s.go());
  expect(table).toContain(want);
  expect(table).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
});

test("stats: a config error with control characters prints on one row, without them", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  const { io, logs } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: "[]" } : a[0] === "git" && a[3] === "rev-parse" ? { code: 1, err: "no\x1b]0;x\x07 clone\u202e" } : undefined));
  const r = await stats(cfg, io, { now: NOW });
  for (const x of [r.repos[0]!.configError!, statsTable(r), ...logs]) expect(x).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
});

test("stats: an unreadable .tender/ keeps the totals but recommends nothing, and says so", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "intelligent" }] });
  const list = Array.from({ length: MIN_MERGED }, (_, i) => pr(i + 1));
  const { io } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify(list) } : a[0] === "git" && a[3] === "rev-parse" ? { code: 1, err: "no clone" } : undefined));
  const r = await stats(cfg, io, { now: NOW });
  expect(r.repos[0]).toMatchObject({ configError: expect.stringContaining("no clone"), paths: [{ path: "(rest)", mode: "intelligent", merged: MIN_MERGED, recommend: undefined }] });
  expect(r.recommendations).toEqual([]);
  expect(statsTable(r)).toContain("  no recommendations: .tender/ unreadable, paths assume no trust rules:");
});

test("stats: a repo whose lookup failed is not called renamed", async () => {
  const cfg = config({ repos: [{ name: "acme/lost", path: join(root, "src-lost") }] });
  openDb(join(root, "tender.db")).close();
  const r = await stats(cfg, fakeIo((a) => (a[1] === "repo" ? { code: 1, err: "HTTP 502" } : undefined)).io, { now: NOW });
  expect(r.repos[0]!.error).toBe("repo lookup failed");
});
