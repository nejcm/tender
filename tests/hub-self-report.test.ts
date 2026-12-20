import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { hubFile, memoryDb, openHubDb } from "../src/db";
import { intake } from "../src/hub/intake-rules";
import { counts, render, SELF_REPORT, selfReport } from "../src/hub/self-report";
import { marker } from "../src/intake";
import type { Config, Tracker } from "../src/types";
import { type Warning, WARNINGS } from "../src/warnings";
import { config, fakeIo, fakeTracker, repoFiles, useTempRoot } from "./helpers";

useTempRoot();

const NOW = Date.parse("2026-06-08T12:00:00Z");
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const CODE = "run_file.invalid";
const M = marker(SELF_REPORT, CODE);
const URL = "https://github.com/acme/web/issues/77";

type Ev = { at?: number; hoursAgo?: number; attempt?: number; actor?: number | null; host?: string; repo?: string; ticket?: string; code?: string };
function seed(db: Database, evs: Ev[]) {
  for (const e of evs) {
    const data = { code: e.code ?? CODE, data: { file: "parked" }, attempt_id: e.attempt ?? null };
    db.run("INSERT INTO events (at, host, repo, ticket, kind, data, actor_id) VALUES (?, ?, ?, ?, 'warning', ?, ?)", [new Date(e.at ?? NOW - (e.hoursAgo ?? 1) * HOUR).toISOString(), e.host ?? "secret-host", e.repo ?? "acme/hidden-repo", e.ticket ?? (e.attempt ? "gh-4242" : "-"), JSON.stringify(data), e.actor === undefined ? 1 : e.actor]);
  }
}
const three = (o: Ev = {}): Ev[] => [1, 2, 3].map((attempt) => ({ attempt, ...o }));

const cfgOf = (o: object = {}) => config({ hub: { intake: { enabled: [], selfReport: { repo: "acme/web", ...o } } } });
const vis = (v: string | Error = "PRIVATE", merged: number[] = []) =>
  fakeIo((a) => (a[1] === "repo" && a[2] === "view" && a.includes("visibility") ? (v instanceof Error ? { code: 1, err: v.message } : { out: `${v}\n` }) : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify(merged.map((m) => ({ mergedAt: new Date(m).toISOString() }))) } : undefined));
const run = (cfg: Config, io: ReturnType<typeof fakeIo>["io"], db: Database, tr: Tracker, now = NOW) => selfReport(cfg, io, db, { now, tracker: () => tr });
const seen = (db: Database) => db.query<{ key: string; ticket_url: string | null; state: string; filed_at: string | null }, [string]>("SELECT key, ticket_url, state, filed_at FROM intake_seen WHERE rule = ? ORDER BY key").all(SELF_REPORT);
const runRow = (db: Database) => db.query<{ ran_at: string; error: string | null }, [string]>("SELECT ran_at, error FROM intake_runs WHERE rule = ?").get(SELF_REPORT);
const creates = (calls: string[]) => calls.filter((c) => c.startsWith("intake "));
const found = (o: Partial<{ url: string; body: string; own: boolean }> = {}) => ({ url: URL, body: render(CODE, { score: 9, first: "2026-05-01", last: "2026-05-03" }).body, own: true, ...o });

async function withCode(code: string, f: () => Promise<void>) {
  const reg = WARNINGS as Record<string, Warning>;
  reg[code] = { data: {}, title: "Another warning", hint: "Another hint.", trust: "trusted" };
  try {
    await f();
  } finally {
    delete reg[code];
  }
}

test("counts: distinct attempts plus distinct unbound identity-hours at or after the window start, registry codes only", () => {
  const db = memoryDb();
  seed(db, [
    ...Array.from({ length: 5 }, () => ({ attempt: 7 })),
    { attempt: 8, hoursAgo: 2 },
    { actor: 1, hoursAgo: 0.1 },
    { actor: 1, hoursAgo: 0.2 },
    { actor: null, host: "b", hoursAgo: 0.1 },
    { actor: 1, hoursAgo: 30 },
    { attempt: 9, at: NOW - WEEK },
    { attempt: 10, at: NOW - WEEK - 1 },
    { attempt: 11, code: "nope.unknown" },
  ]);
  expect(counts(db, new Date(NOW - WEEK).toISOString(), [])).toEqual([{ code: CODE, score: 3 + 3, first: new Date(NOW - WEEK).toISOString(), last: new Date(NOW - 0.1 * HOUR).toISOString() }]);
  expect(counts(db, new Date(NOW - 3 * HOUR).toISOString(), ["acme/hidden-repo gh-4242"])[0]!.score).toBe(2);
});

test("below threshold files nothing; at it, one issue labelled no-automerge whose text is registry text, counts and days only", async () => {
  const db = memoryDb();
  const { io, logs, cmds } = vis();
  const events: unknown[][] = [];
  io.event = (...a) => void events.push(a);
  const f = fakeTracker({});
  seed(db, [...Array.from({ length: 5 }, () => ({ attempt: 1 })), { attempt: 2, at: NOW - 3 * 24 * HOUR }]);
  await run(cfgOf(), io, db, f.tr);
  expect(creates(f.calls)).toEqual([]);
  expect(seen(db)).toEqual([]);
  expect(runRow(db)).toEqual({ ran_at: new Date(NOW).toISOString(), error: null });
  seed(db, [{ actor: 5, hoursAgo: 0.5 }]);
  await run(cfgOf(), io, db, f.tr);
  const { title, body } = render(CODE, { score: 3, first: new Date(NOW - 3 * 24 * HOUR).toISOString(), last: new Date(NOW - 0.5 * HOUR).toISOString() });
  expect(title).toBe(`tender: ${WARNINGS[CODE].title}`);
  expect(body.split("\n\n").slice(1)).toEqual([WARNINGS[CODE].hint, "Seen in 3 attempts between 2026-06-05 and 2026-06-08.", M]);
  expect(creates(f.calls)).toEqual([`intake acme/web ${title} [no-automerge] | ${body}`]);
  for (const leak of ["secret-host", "hidden-repo", "4242", ":00"]) expect(f.calls.join("\n")).not.toContain(leak);
  expect(seen(db)).toEqual([{ key: CODE, ticket_url: "https://github.com/acme/web/issues/101", state: "open", filed_at: new Date(NOW).toISOString() }]);
  expect(events).toEqual([["intake-filed", "acme/web", "gh-101", { rule: SELF_REPORT, key: CODE, labels: ["no-automerge"] }]]);
  expect(logs).toContain("self-report: filed run_file.invalid as https://github.com/acme/web/issues/101");
  seed(db, three({ hoursAgo: 0.2 }));
  await run(cfgOf(), io, db, f.tr, NOW + HOUR);
  expect(creates(f.calls)).toHaveLength(1);
  expect(cmds.filter((c) => c.includes("visibility"))).toHaveLength(3);
});

test("maxPerRun caps new issues per run across codes, highest score first", async () => {
  await withCode("zz.other", async () => {
    const db = memoryDb();
    const { io } = vis();
    const f = fakeTracker({});
    seed(db, [...three(), ...[1, 2, 3, 4].map((attempt) => ({ attempt: 10 + attempt, code: "zz.other" }))]);
    await run(cfgOf(), io, db, f.tr);
    expect(creates(f.calls).map((c) => c.split(" | ")[0])).toEqual(["intake acme/web tender: Another warning [no-automerge]"]);
    await run(cfgOf(), io, db, f.tr);
    expect(seen(db).map((r) => [r.key, r.state])).toEqual([[CODE, "open"], ["zz.other", "open"]]);
    const db2 = memoryDb();
    const f2 = fakeTracker({});
    seed(db2, [...three(), ...[1, 2, 3].map((attempt) => ({ attempt: 10 + attempt, code: "zz.other" }))]);
    await run(cfgOf({ maxPerRun: 2 }), io, db2, f2.tr);
    expect(creates(f2.calls)).toHaveLength(2);
  });
});

test("a create that fails after its intent is written is never sent again: a lagging search logs it unresolved, a later own match adopts it", async () => {
  const db = memoryDb();
  const { io, logs } = vis();
  const f = fakeTracker({});
  let sent = 0;
  const lost: Tracker = { ...f.tr, fileTicket: async (_t, _ti, _b, _l, go) => (go?.(), sent++, Promise.reject(new Error("gh: timed out"))) };
  seed(db, three());
  await run(cfgOf(), io, db, lost);
  expect(sent).toBe(1);
  expect(seen(db)).toEqual([{ key: CODE, ticket_url: null, state: "filing", filed_at: new Date(NOW).toISOString() }]);
  expect(runRow(db)!.error).toBe("run_file.invalid: gh: timed out");
  await run(cfgOf(), io, db, lost, NOW + 24 * HOUR);
  expect(sent).toBe(1);
  expect(logs).toContain("self-report: run_file.invalid unresolved since 2026-06-08: no issue carries its marker yet, so nothing is filed");
  const other = fakeTracker({ markerTickets: { [M]: [found({ own: false })] } });
  await run(cfgOf(), io, db, { ...other.tr, fileTicket: lost.fileTicket }, NOW + 25 * HOUR);
  expect(seen(db)[0]!.state).toBe("filing");
  const own = fakeTracker({ markerTickets: { [M]: [found()] } });
  await run(cfgOf(), io, db, { ...own.tr, fileTicket: lost.fileTicket }, NOW + 26 * HOUR);
  expect(sent).toBe(1);
  expect(seen(db)).toEqual([{ key: CODE, ticket_url: URL, state: "open", filed_at: new Date(NOW).toISOString() }]);
  expect(runRow(db)!.error).toBeNull();
});

test("an unresolved filing is searched every run, also once its events left the window, and adopting it guards its ticket at once", async () => {
  const db = memoryDb();
  const { io, logs } = vis();
  const f = fakeTracker({});
  const lost: Tracker = { ...f.tr, fileTicket: async (_t, _ti, _b, _l, go) => (go?.(), Promise.reject(new Error("gh: timed out"))) };
  seed(db, [{ attempt: 1, at: NOW - WEEK + 5 * 60_000 }, { attempt: 2, hoursAgo: 1 }, { attempt: 3, hoursAgo: 0.5 }]);
  await run(cfgOf(), io, db, lost);
  expect(seen(db)[0]!.state).toBe("filing");
  await run(cfgOf(), io, db, lost, NOW + 15 * 60_000);
  expect(logs.at(-1)).toBe("self-report: run_file.invalid unresolved since 2026-06-08: no issue carries its marker yet, so nothing is filed");
  const other = fakeTracker({ markerTickets: { [M]: [found({ own: false })] } });
  await run(cfgOf(), io, db, { ...other.tr, fileTicket: lost.fileTicket }, NOW + 30 * 60_000);
  expect(logs.at(-1)).toBe(`self-report: run_file.invalid unresolved since 2026-06-08: ${URL} carries its marker but tender's GitHub user did not file it, so nothing is filed`);
  await withCode("zz.other", async () => {
    seed(db, three({ repo: "acme/web", ticket: "gh-77", hoursAgo: 0.1, code: "zz.other" }));
    const own = fakeTracker({ markerTickets: { [M]: [found()] } });
    await run(cfgOf(), io, db, own.tr, NOW + HOUR);
    expect(seen(db)).toEqual([{ key: CODE, ticket_url: URL, state: "open", filed_at: new Date(NOW).toISOString() }]);
    expect(creates(own.calls)).toEqual([]);
    expect(runRow(db)!.error).toBeNull();
  });
});

test("a create that fails before its intent leaves no row and is retried", async () => {
  const db = memoryDb();
  const { io } = vis();
  const f = fakeTracker({});
  let tries = 0;
  const flaky: Tracker = { ...f.tr, fileTicket: (t, ti, b, l, go) => (++tries === 1 ? Promise.reject(new Error("label no-automerge: HTTP 403")) : f.tr.fileTicket(t, ti, b, l, go)) };
  seed(db, three());
  await run(cfgOf(), io, db, flaky);
  expect(seen(db)).toEqual([]);
  expect(runRow(db)!.error).toContain("HTTP 403");
  await run(cfgOf(), io, db, flaky);
  expect(creates(f.calls)).toHaveLength(1);
  expect(seen(db)[0]!.state).toBe("open");
});

test("an existing marker issue: tender's own with its exact text is adopted; another author's, edited text or two matches are quarantined", async () => {
  const cases: [string, ReturnType<typeof found>[], string][] = [
    ["own", [found({ body: found().body.replace(/\n/g, "\r\n") })], "open"],
    ["other author", [found({ own: false })], "quarantined"],
    ["edited hint", [found({ body: found().body.replace("opened but", "opened and") })], "quarantined"],
    ["edited stats", [found({ body: found().body.replace("Seen in 9 attempts", "Seen in 9 attempts or more") })], "quarantined"],
    ["two", [found(), found({ url: "https://github.com/acme/web/issues/78" })], "quarantined"],
  ];
  for (const [what, list, state] of cases) {
    const db = memoryDb();
    const { io, logs } = vis();
    const f = fakeTracker({ markerTickets: { [M]: list } });
    seed(db, three());
    await run(cfgOf(), io, db, f.tr);
    expect([what, seen(db).map((r) => r.state)]).toEqual([what, [state]]);
    expect([what, creates(f.calls)]).toEqual([what, []]);
    if (state === "quarantined") expect(logs.some((l) => l.startsWith("self-report: quarantined run_file.invalid: "))).toBe(true);
    const settled = fakeTracker({});
    let searched = 0;
    await run(cfgOf(), io, db, { ...settled.tr, markerTickets: async (...a) => (searched++, settled.tr.markerTickets!(...a)) }, NOW + HOUR);
    expect(seen(db).map((r) => r.state)).toEqual([state]);
    expect([what, searched]).toEqual([what, 0]);
  }
});

test("fails closed: no or two GitHub sources, a repo not in repos, PUBLIC or INTERNAL without public, unknown visibility; each says why on the run row", async () => {
  const two = cfgOf();
  two.sources = [two.sources[0]!, { ...two.sources[0]!, name: "web2" }];
  const none = cfgOf();
  none.sources = [];
  const away = cfgOf();
  away.intake!.selfReport!.repo = "acme/api";
  const owned = cfgOf();
  owned.sources[0]!.readyLabel = "no-automerge";
  const unsearchable = cfgOf({ public: true });
  const cases: [Config, string | Error, string, ((tr: Tracker) => Tracker)?][] = [
    [owned, "PRIVATE", "nothing filed: no-automerge is one of web's own labels"],
    [unsearchable, "PRIVATE", "nothing filed: web cannot file self-reports", (tr) => ({ ...tr, markerTickets: undefined })],
    [unsearchable, "PRIVATE", "nothing filed: web cannot file self-reports", (tr) => ({ ...tr, fileTicket: undefined })],
    [none, "PRIVATE", "nothing filed: 0 github sources in hub.sources, need exactly one"],
    [two, "PRIVATE", "nothing filed: 2 github sources in hub.sources, need exactly one"],
    [away, "PRIVATE", "nothing filed: acme/api is not in repos"],
    [cfgOf(), "PUBLIC", "nothing filed: acme/web is PUBLIC; hub.intake.selfReport.public must be true to file there"],
    [cfgOf(), "INTERNAL", "nothing filed: acme/web is INTERNAL; hub.intake.selfReport.public must be true to file there"],
    [cfgOf({ public: true }), "", "nothing filed: acme/web is of unknown visibility"],
    [cfgOf({ public: true }), "SECRET", "nothing filed: acme/web is of unknown visibility"],
    [cfgOf({ public: true }), new Error("HTTP 404"), "nothing filed: acme/web is of unknown visibility: "],
  ];
  for (const [cfg, v, why, strip = (tr: Tracker) => tr] of cases) {
    const db = memoryDb();
    const { io, logs } = vis(v);
    const f = fakeTracker({});
    seed(db, three());
    await run(cfg, io, db, strip(f.tr));
    expect(runRow(db)!.error).toStartWith(why);
    expect(logs.some((l) => l.startsWith(`self-report: ${why}`))).toBe(true);
    expect(f.calls).toEqual([]);
    expect(seen(db)).toEqual([]);
  }
  for (const v of ["PUBLIC", "INTERNAL"]) {
    const db = memoryDb();
    const f = fakeTracker({});
    seed(db, three());
    await run(cfgOf({ public: true }), vis(v).io, db, f.tr);
    expect(creates(f.calls)).toHaveLength(1);
  }
});

test("warnings on a self-report's own ticket do not count toward any code", async () => {
  const db = memoryDb();
  db.run("INSERT INTO intake_seen (rule, key, ticket_url, state) VALUES (?, 'zz.gone', 'https://github.com/acme/web/issues/55', 'open')", [SELF_REPORT]);
  db.run("INSERT INTO external_refs (task_id, system, kind, external_id, role, linked_at) VALUES (9, 'github', 'ticket', 'acme/web#55', 'origin', 0)");
  seed(db, [{ attempt: 1, repo: "acme/web", ticket: "gh-55" }, { attempt: 2, repo: "acme/web", ticket: "gh-55" }, { attempt: 3, repo: "acme/web", ticket: "T-9" }]);
  const f = fakeTracker({});
  await run(cfgOf(), vis().io, db, f.tr);
  expect(creates(f.calls)).toEqual([]);
  seed(db, three({ repo: "acme/web", ticket: "gh-56" }));
  await run(cfgOf(), vis().io, db, f.tr);
  expect(creates(f.calls)).toHaveLength(1);
});

test("tender intake: without selfReport nothing of it runs; `tender:self-report` runs only it; a named repo rule skips it", async () => {
  const seedFile = (cfg: Config) => {
    const db = openHubDb(hubFile(cfg));
    seed(db, three());
    db.close();
  };
  const off = config({ hub: { intake: { enabled: [] } } });
  seedFile(off);
  const a = vis();
  const fa = fakeTracker({});
  await intake(off, a.io, { now: NOW, tracker: () => fa.tr });
  expect(a.logs.filter((l) => l.includes("self-report"))).toEqual([]);
  expect(a.cmds.filter((c) => c.startsWith("gh "))).toEqual([]);
  expect(fa.calls).toEqual([]);
  await intake(off, a.io, { now: NOW, only: SELF_REPORT, tracker: () => fa.tr });
  expect(a.logs.at(-1)).toBe(`intake: ${SELF_REPORT} is not enabled in tender.json`);

  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  const on = config({ hub: { intake: { enabled: ["acme/web:errs"], selfReport: { repo: "acme/web" } } } });
  const b = vis();
  const fb = fakeTracker({});
  await intake(on, b.io, { now: NOW, only: "errs", tracker: () => fb.tr });
  expect(b.logs.filter((l) => l.includes("self-report"))).toEqual([]);
  expect(b.logs).toContain("intake acme/web:errs: scheduled T-1");
  const c = vis();
  await intake(on, c.io, { now: NOW, only: SELF_REPORT, tracker: () => fb.tr });
  expect(c.logs.filter((l) => l.startsWith("intake acme/web:errs"))).toEqual([]);
  expect(creates(fb.calls)).toHaveLength(1);
});

test("a dry run reads the store file and the tracker, writes and sends nothing; with no store it says so", async () => {
  const cfg = cfgOf();
  const dry = fakeIo((a) => (a[1] === "repo" && a[2] === "view" && a.includes("visibility") ? { out: "PRIVATE\n" } : undefined), true);
  const f = fakeTracker({});
  await intake(cfg, dry.io, { now: NOW, tracker: () => f.tr });
  expect(dry.logs).toContain("dry: self-report: no store");
  const db = openHubDb(hubFile(cfg));
  seed(db, three());
  db.close();
  await intake(cfg, dry.io, { now: NOW, tracker: () => f.tr });
  expect(dry.logs).toContain("dry: self-report: would file run_file.invalid (3 attempts)");
  expect(f.calls).toEqual([]);
  const adopt = fakeTracker({ markerTickets: { [M]: [found()] } });
  await intake(cfg, dry.io, { now: NOW, only: SELF_REPORT, tracker: () => adopt.tr });
  expect(dry.logs).toContain(`dry: self-report: would adopt run_file.invalid as ${URL}`);
  const foreign = fakeTracker({ markerTickets: { [M]: [found({ own: false })] } });
  await intake(cfg, dry.io, { now: NOW, only: SELF_REPORT, tracker: () => foreign.tr });
  expect(dry.logs.at(-1)).toStartWith("dry: self-report: would quarantine run_file.invalid: ");
  const after = openHubDb(hubFile(cfg));
  expect(seen(after)).toEqual([]);
  expect(runRow(after)).toBeNull();
  after.close();
});

const R = `tender-intake-recheck: ${SELF_REPORT}:${CODE}`;
const RECHECKED = `comment gh-101 intake ${SELF_REPORT} still sees this after it was done, so it is reopened without the ready label.\n\n${R}`;
const doneRow = (db: Database) => db.query<{ state: string; done_at: string | null }, [string]>("SELECT state, done_at FROM intake_seen WHERE rule = ?").get(SELF_REPORT);
const side = (calls: string[]) => calls.filter((c) => /^(comment|reopen|intake) /.test(c));
type St = { done: string[]; canceled: string[]; comments: Record<string, { id: string; body: string; createdAt: string; author: string }[]> };
async function filedReport() {
  const st: St = { done: [], canceled: [], comments: {} };
  const f = fakeTracker(st);
  const db = memoryDb();
  seed(db, three());
  await run(cfgOf(), vis().io, db, f.tr);
  expect(seen(db)[0]!.ticket_url).toBe("https://github.com/acme/web/issues/101");
  return { db, f, st };
}

test("a Done report whose code reaches threshold again after its merge waits recheckAfter, then is commented and reopened once; closed again, it stays closed", async () => {
  const { db, f, st } = await filedReport();
  const { io, logs } = vis("PRIVATE", [NOW + HOUR]);
  const events: unknown[][] = [];
  io.event = (...a) => void events.push(a);
  st.done.push("gh-101");
  await run(cfgOf(), io, db, f.tr, NOW + 2 * HOUR);
  expect(doneRow(db)).toEqual({ state: "done", done_at: new Date(NOW + HOUR).toISOString() });
  seed(db, three({ at: NOW + 3 * HOUR }));
  await run(cfgOf(), io, db, f.tr, NOW + 20 * HOUR);
  expect(doneRow(db)!.state).toBe("done");
  await run(cfgOf(), io, db, f.tr, NOW + 26 * HOUR);
  expect(side(f.calls).slice(1)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(doneRow(db)!.state).toBe("reopened");
  expect(events).toEqual([["recheck", "acme/web", "gh-101", { rule: SELF_REPORT, key: CODE, state: "still" }, `${SELF_REPORT}:${CODE}`]]);
  expect(logs).toContain(`intake ${SELF_REPORT}: recheck ${CODE} (gh-101): still`);
  seed(db, three({ at: NOW + 27 * HOUR }));
  await run(cfgOf(), io, db, f.tr, NOW + 28 * HOUR);
  await run(cfgOf(), io, db, f.tr, NOW + 60 * HOUR);
  expect(doneRow(db)!.state).toBe("closed");
  expect(side(f.calls)).toHaveLength(3);
});

test("a Done report sees only events after its done time; below threshold until window after it, it is closed and never filed or reopened again", async () => {
  const { db, f, st } = await filedReport();
  const { io } = vis();
  const events: unknown[][] = [];
  io.event = (...a) => void events.push(a);
  st.done.push("gh-101");
  await run(cfgOf(), io, db, f.tr, NOW + HOUR);
  expect(doneRow(db)).toEqual({ state: "done", done_at: new Date(NOW + HOUR).toISOString() });
  seed(db, [...[4, 5, 6].map((attempt) => ({ attempt, at: NOW + HOUR / 2 })), { attempt: 7, at: NOW + HOUR }, ...[8, 9].map((attempt) => ({ attempt, at: NOW + 3 * HOUR }))]);
  await run(cfgOf(), io, db, f.tr, NOW + 26 * HOUR);
  await run(cfgOf(), io, db, f.tr, NOW + HOUR + WEEK - 1);
  expect(doneRow(db)!.state).toBe("done");
  await run(cfgOf(), io, db, f.tr, NOW + HOUR + WEEK);
  expect(doneRow(db)!.state).toBe("closed");
  expect(events).toEqual([["recheck", "acme/web", "gh-101", { rule: SELF_REPORT, key: CODE, state: "gone" }, `${SELF_REPORT}:${CODE}`]]);
  seed(db, three({ at: NOW + HOUR + WEEK + 1 }));
  await run(cfgOf(), io, db, f.tr, NOW + 2 * WEEK);
  expect(side(f.calls)).toHaveLength(1);
});

test("a canceled report is closed for good: later events file and reopen nothing", async () => {
  const { db, f, st } = await filedReport();
  st.canceled.push("gh-101");
  await run(cfgOf(), vis().io, db, f.tr, NOW + HOUR);
  expect(doneRow(db)!.state).toBe("closed");
  st.canceled.length = 0;
  st.done.push("gh-101");
  seed(db, three({ at: NOW + 2 * HOUR }));
  await run(cfgOf(), vis().io, db, f.tr, NOW + 30 * HOUR);
  expect(doneRow(db)!.state).toBe("closed");
  expect(side(f.calls)).toHaveLength(1);
});

test("a reopen that fails is finished next run without a second comment; one that fails but lands counts as reopened", async () => {
  const { db, f, st } = await filedReport();
  const { io, logs } = vis();
  let refuse = true;
  const flaky: Tracker = { ...f.tr, reopen: async (t) => (refuse ? Promise.reject(new Error("HTTP 502")) : f.tr.reopen!(t)) };
  st.done.push("gh-101");
  await run(cfgOf(), io, db, flaky, NOW + HOUR);
  seed(db, three({ at: NOW + 2 * HOUR }));
  await run(cfgOf(), io, db, flaky, NOW + 26 * HOUR);
  expect(doneRow(db)!.state).toBe("reopening");
  expect(logs).toContain(`intake ${SELF_REPORT}: recheck ${CODE} failed: HTTP 502`);
  refuse = false;
  await run(cfgOf(), io, db, flaky, NOW + 27 * HOUR);
  expect(side(f.calls).slice(1)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(doneRow(db)!.state).toBe("reopened");

  const b = await filedReport();
  const lands: Tracker = { ...b.f.tr, reopen: async () => ((b.st.done.length = 0), Promise.reject(new Error("HTTP 502"))) };
  b.st.done.push("gh-101");
  await run(cfgOf(), io, b.db, lands, NOW + HOUR);
  seed(b.db, three({ at: NOW + 2 * HOUR }));
  await run(cfgOf(), io, b.db, lands, NOW + 26 * HOUR);
  expect(doneRow(b.db)!.state).toBe("reopened");
  expect(side(b.f.calls).slice(1)).toEqual([RECHECKED]);
});

test("a Done report whose recheck comment is already on the ticket (the store lost) is closed, not commented or reopened again", async () => {
  const db = memoryDb();
  db.run("INSERT INTO intake_seen (rule, key, ticket_url, state, done_at) VALUES (?, ?, 'https://github.com/acme/web/issues/101', 'done', ?)", [SELF_REPORT, CODE, new Date(NOW).toISOString()]);
  const f = fakeTracker({ done: ["gh-101"], comments: { "gh-101": [{ id: "c-1", body: `earlier\n\n${R}`, createdAt: new Date(NOW).toISOString(), author: "tender" }] } });
  seed(db, three({ at: NOW + HOUR }));
  await run(cfgOf(), vis().io, db, f.tr, NOW + 25 * HOUR);
  expect(doneRow(db)!.state).toBe("closed");
  expect(side(f.calls)).toEqual([]);
});

test("a dry run on a Done report due a reopen or a close, or one left mid-reopen, says so and sends, writes and records nothing", async () => {
  await withCode("zz.other", () => withCode("zz.third", async () => {
    const cfg = cfgOf();
    const file = openHubDb(hubFile(cfg));
    file.run("INSERT INTO intake_seen (rule, key, ticket_url, state, done_at) VALUES (?, ?, 'https://github.com/acme/web/issues/101', 'done', ?), (?, 'zz.other', 'https://github.com/acme/web/issues/102', 'reopening', ?), (?, 'zz.third', 'https://github.com/acme/web/issues/103', 'done', ?)", [SELF_REPORT, CODE, new Date(NOW).toISOString(), SELF_REPORT, new Date(NOW).toISOString(), SELF_REPORT, new Date(NOW - WEEK).toISOString()]);
    seed(file, three({ at: NOW + HOUR }));
    file.close();
    const dry = fakeIo((a) => (a[1] === "repo" && a[2] === "view" ? { out: "PRIVATE\n" } : undefined), true);
    const events: unknown[] = [];
    dry.io.event = (...a) => void events.push(a);
    const f = fakeTracker({ done: ["gh-101", "gh-102", "gh-103"] });
    await intake(cfg, dry.io, { now: NOW + 25 * HOUR, only: SELF_REPORT, tracker: () => f.tr });
    expect(dry.logs).toContain(`dry: self-report: would reopen ${CODE}`);
    expect(dry.logs).toContain("dry: self-report: would reopen gh-102");
    expect(dry.logs).toContain("dry: self-report: would close zz.third");
    expect(side(f.calls)).toEqual([]);
    expect(events).toEqual([]);
    const after = openHubDb(hubFile(cfg));
    expect(seen(after).map((r) => r.state)).toEqual(["done", "reopening", "done"]);
    after.close();
  }));
});

test("warnings on a self-report's own issue, also one adopted in the same run, never count toward reopening a Done report", async () => {
  await withCode("zz.other", async () => {
    const db = memoryDb();
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, state, done_at) VALUES (?, ?, 'https://github.com/acme/web/issues/101', 'done', ?)", [SELF_REPORT, CODE, new Date(NOW - 26 * HOUR).toISOString()]);
    seed(db, [...three({ repo: "acme/web", ticket: "gh-101" }), ...[4, 5, 6].map((attempt) => ({ attempt, repo: "acme/web", ticket: "gh-77" })), ...[7, 8, 9].map((attempt) => ({ attempt, code: "zz.other" }))]);
    const other = { url: URL, body: render("zz.other" as typeof CODE, { score: 9, first: "2026-05-01", last: "2026-05-03" }).body, own: true };
    const f = fakeTracker({ done: ["gh-101"], markerTickets: { [marker(SELF_REPORT, "zz.other")]: [other] } });
    await run(cfgOf(), vis().io, db, f.tr);
    expect(seen(db).map((r) => [r.key, r.state])).toEqual([[CODE, "done"], ["zz.other", "open"]]);
    expect(side(f.calls)).toEqual([]);
  });
});

test("an own-author exact-text marker with an unexpected URL quarantines a fresh code and keeps a sent filing unresolved", async () => {
  const badUrl = "https://github.com/other/repo/issues/77";
  const db1 = memoryDb();
  const { io: io1, logs: logs1 } = vis();
  const f1 = fakeTracker({ markerTickets: { [M]: [found({ url: badUrl })] } });
  seed(db1, three());
  await run(cfgOf(), io1, db1, f1.tr);
  expect(seen(db1).map((r) => [r.key, r.state, r.ticket_url])).toEqual([[CODE, "quarantined", null]]);
  expect(creates(f1.calls)).toEqual([]);
  expect(logs1).toContain(`self-report: quarantined ${CODE}: unexpected ticket URL ${badUrl}; nothing filed`);

  const db2 = memoryDb();
  const { io: io2, logs: logs2 } = vis();
  db2.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state) VALUES (?, ?, NULL, ?, ?, 'filing')", [SELF_REPORT, CODE, new Date(NOW).toISOString(), new Date(NOW).toISOString()]);
  const f2 = fakeTracker({ markerTickets: { [M]: [found({ url: badUrl })] } });
  await run(cfgOf(), io2, db2, f2.tr, NOW + HOUR);
  expect(seen(db2).map((r) => [r.key, r.state, r.ticket_url])).toEqual([[CODE, "filing", null]]);
  expect(creates(f2.calls)).toEqual([]);
  expect(logs2).toContain(`self-report: ${CODE} unresolved since 2026-06-08: unexpected ticket URL ${badUrl}, so nothing is filed`);
});
