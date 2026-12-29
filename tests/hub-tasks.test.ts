import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, openHubDb } from "../src/db";
import { hub as api } from "../src/hub/api";
import { authenticate, createIdentity, issue, join as redeem, linkExternal, newAgent, ownerToken, SESSION_LIFE } from "../src/hub/auth";
import { answer, ask } from "../src/hub/asks";
import { trackerWrite } from "../src/hub/outbox";
import { runs } from "../src/hub/runs";
import { enroll, newPool } from "../src/hub/pools";
import { AUTHOR, authorOf, ROUTED, ROUTED_HERE, routedHere, routedTo, routeOf, whoIs } from "../src/hub/routing";
import { cancel, claim, claimNext, DUPLICATE_TITLE, exited, findTask, follow, GIVEN_BACK_SPAN, heartbeat, LEASE, linkRef, MAX_GIVEN_BACK, ORPHAN_GRACE, park, type Proposal, propose, RETRIES, release, renew, reopen, report, startup, sweep, unpark } from "../src/hub/tasks";
import { type FailureCause, INTAKE_KIND, MAX_PAUSE, PLANNER, START_LEASE } from "../src/protocol";
import { fast, root, useTempRoot, refusal } from "./helpers";
import { userKey } from "../src/trackers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const snapshot = (db: Database) => ["tasks", "attempts", "external_refs", "events"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY rowid`).all());
const state = (db: Database, id: number) => findTask(db, `T-${id}`)!.state;
const hub = () => {
  const db = memoryDb();
  const owner = createIdentity(db, T0, "human", "nejc");
  return { db, owner, agent: createIdentity(db, T0, "agent", "claude", owner), other: createIdentity(db, T0, "agent", "codex", owner) };
};
const task = (db: Database, by: number, title = "Fix it") => propose(db, T0, by, { repo: "acme/web", title }).task.id;

test("50 claimer processes racing for one task get one attempt and fence and 49 refusals, every round", async () => {
  const file = join(root, "tender.db");
  const db = openHubDb(file);
  const ids = Array.from({ length: 100 }, (_, i) => task(db, 1, `t${i}`));
  const src = (m: string) => JSON.stringify(join(import.meta.dir, `../src/${m}.ts`));
  const worker = (n: number) => `const { openHubDb } = await import(${src("db")}); const { claim } = await import(${src("hub/tasks")}); const db = openHubDb(${JSON.stringify(file)});
    process.on("message", (m) => { try { const r = claim(db, m.at, ${n + 1}, m.task); process.send({ attemptId: r.attemptId, fence: r.fence }); } catch (e) { process.send({ code: e.code ?? String(e) }); } }); process.send({});`;
  type Reply = { attemptId?: number; fence?: number; code?: string };
  let replies: Reply[] = [];
  let settle = () => {};
  const all = () => new Promise<void>((res) => (settle = () => replies.filter(Boolean).length === 50 && res()));
  const ready = all();
  const procs = Array.from({ length: 50 }, (_, n) => Bun.spawn(["bun", "-e", worker(n)], { stdio: ["ignore", "inherit", "inherit"], ipc: (m: Reply) => ((replies[n] = m), settle()) }));
  const tally = { oneWinner: 0, refusals: 0, other: [] as string[] };
  try {
    await ready;
    for (let round = 0; round < 200; round++) {
      if (round === 100) {
        expect(sweep(db, T0 + START_LEASE).requeued).toEqual(ids);
      }
      replies = [];
      const done = all();
      for (let k = 0; k < 50; k++) procs[(k + round) % 50]!.send({ task: ids[round % 100], at: round < 100 ? T0 : T0 + 3 * LEASE });
      await done;
      const won = replies.filter((r) => r.fence !== undefined);
      if (won.length === 1 && won[0]!.fence === (round < 100 ? 1 : 2)) tally.oneWinner++;
      for (const r of replies) if (r.code === "not_claimable") tally.refusals++;
      tally.other.push(...replies.flatMap((r) => (r.code && r.code !== "not_claimable" ? [r.code] : [])));
    }
  } finally {
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }
  expect(tally).toEqual({ oneWinner: 200, refusals: 200 * 49, other: [] });
  expect(db.query("SELECT count(*) AS n, count(DISTINCT task_id) AS tasks, max(fence) AS fence FROM attempts").get()).toEqual({ n: 200, tasks: 100, fence: 2 });
  db.close();
}, 180_000);

test("renew, report and release with a stale fence or wrong attempt are refused with fence_stale and change nothing", () => {
  const { db, owner, agent, other } = hub();
  const id = task(db, owner);
  const first = claim(db, T0, agent, id);
  exited(db, T0 + 1, agent, { taskId: id, ...first });
  const second = claim(db, T0 + 2, other, id);
  expect(second.fence).toBe(first.fence + 1);
  const stale = [
    { taskId: id, attemptId: first.attemptId, fence: first.fence },
    { taskId: id, attemptId: first.attemptId, fence: second.fence },
    { taskId: id, attemptId: second.attemptId, fence: first.fence },
  ];
  const writes = (h: (typeof stale)[number], by = agent) => [
    () => renew(db, T0 + 3, by, h),
    () => report(db, T0 + 3, by, { ...h, outcome: "in_review", pr: "https://x/pull/1" }),
    () => report(db, T0 + 3, by, { ...h, outcome: "failed" }),
    () => release(db, T0 + 3, by, { ...h, reason: "gave up" }),
    () => exited(db, T0 + 3, by, h),
  ];
  const before = snapshot(db);
  for (const h of stale) for (const w of writes(h, other)) expect(refusal(w)).toBe("409 fence_stale");
  for (const w of writes({ taskId: id, attemptId: second.attemptId, fence: second.fence })) expect(refusal(w)).toBe("403 forbidden");
  expect(refusal(() => renew(db, T0, other, { taskId: 99, attemptId: 1, fence: 1 }))).toBe("404 not_found");
  expect(snapshot(db)).toEqual(before);

  expect(renew(db, T0 + 3, other, { taskId: id, ...second })).toEqual({ lease_expires_at: T0 + 3 + START_LEASE, requeue_ms: START_LEASE, state: "claimed" });
  release(db, T0 + 4, other, { taskId: id, ...second, reason: "gave up" });
  expect(state(db, id)).toBe("open");
  const after = snapshot(db);
  for (const w of writes({ taskId: id, attemptId: second.attemptId, fence: second.fence }, other)) expect(refusal(w)).toBe("409 fence_stale");
  expect(snapshot(db)).toEqual(after);
});

test("renew takes a lapsed lease until the sweep requeues the task: an orphan of the same attempt goes back to working, or blocked while its question is open; report, release and a new claim keep to the live lease", () => {
  const { db, owner, agent, other } = hub();
  const h = (id: number, c: { attemptId: number; fence: number }) => ({ taskId: id, ...c });
  const id = task(db, owner);
  const c = claim(db, T0, agent, id);
  report(db, T0, agent, { ...h(id, c), outcome: "working" });
  expect(refusal(() => report(db, T0 + LEASE, agent, { ...h(id, c), outcome: "working" }))).toBe("409 fence_stale");
  expect(refusal(() => release(db, T0 + LEASE, agent, { ...h(id, c), reason: "x" }))).toBe("409 fence_stale");
  expect(renew(db, T0 + LEASE + 1, agent, h(id, c))).toEqual({ lease_expires_at: T0 + 2 * LEASE + 1, requeue_ms: 3 * LEASE, state: "working" });
  expect(sweep(db, T0 + 2 * LEASE + 1).orphaned).toEqual([id]);
  expect(refusal(() => renew(db, T0 + 2 * LEASE + 2, other, h(id, c)))).toBe("403 forbidden");
  expect(renew(db, T0 + 4 * LEASE, agent, h(id, c))).toEqual({ lease_expires_at: T0 + 5 * LEASE, requeue_ms: 3 * LEASE, state: "working" });
  expect(db.query("SELECT json_extract(data, '$.state') AS state FROM events WHERE kind = 'task.revived'").all()).toEqual([{ state: "working" }]);

  ask(db, T0 + 4 * LEASE, agent, { ...h(id, c), question: "which?" });
  sweep(db, T0 + 5 * LEASE);
  expect(state(db, id)).toBe("orphaned");
  expect(renew(db, T0 + 5 * LEASE + 1, agent, h(id, c)).state).toBe("blocked");
  sweep(db, T0 + 6 * LEASE + 1);
  expect(sweep(db, T0 + 8 * LEASE + 1).requeued).toEqual([id]);
  expect(refusal(() => renew(db, T0 + 8 * LEASE + 2, agent, h(id, c)))).toBe("409 fence_stale");

  const started = task(db, owner, "Start");
  const s = claim(db, T0, agent, started);
  expect(renew(db, T0 + START_LEASE + 1, agent, h(started, s)).state).toBe("claimed");
  sweep(db, T0 + 2 * START_LEASE + 1);
  expect(refusal(() => renew(db, T0 + 2 * START_LEASE + 2, agent, h(started, s)))).toBe("409 fence_stale");
});

test("an expired lease orphans the task; it is requeued only by proof of exit or 2·L without a heartbeat of its token, with a higher fence", () => {
  const { db, owner, agent, other } = hub();
  const working = (id: number) => {
    const c = claim(db, T0, agent, id);
    report(db, T0, agent, { taskId: id, ...c, outcome: "working" });
    return c;
  };
  const id = task(db, owner);
  const first = working(id);
  expect(sweep(db, T0 + LEASE - 1)).toEqual({ orphaned: [], requeued: [], blocked: [] });
  expect(sweep(db, T0 + LEASE)).toEqual({ orphaned: [id], requeued: [], blocked: [] });
  expect(state(db, id)).toBe("orphaned");
  expect(refusal(() => claim(db, T0 + LEASE, other, id))).toBe("409 not_claimable");
  expect(sweep(db, T0 + 3 * LEASE - 1)).toEqual({ orphaned: [], requeued: [], blocked: [] });
  expect(sweep(db, T0 + 3 * LEASE)).toEqual({ orphaned: [], requeued: [id], blocked: [] });
  const second = claim(db, T0 + 3 * LEASE, other, id);
  report(db, T0 + 3 * LEASE, other, { taskId: id, ...second, outcome: "working" });
  expect(second.fence).toBeGreaterThan(first.fence);
  expect(db.query("SELECT id, fence, ended_at, end_reason FROM attempts ORDER BY id").all()).toEqual([
    { id: first.attemptId, fence: 1, ended_at: T0 + 3 * LEASE, end_reason: "lease_lost" },
    { id: second.attemptId, fence: 2, ended_at: null, end_reason: null },
  ]);

  const beating = task(db, owner, "Beat");
  const held = working(beating);
  const tok = issue(db, T0, agent, SESSION_LIFE);
  db.run("UPDATE attempts SET token_id = ? WHERE id = ?", [tok.id, held.attemptId]);
  sweep(db, T0 + LEASE);
  authenticate(db, T0 + 2 * LEASE, tok.token);
  expect(sweep(db, T0 + 3 * LEASE).requeued).toEqual([]);
  expect(sweep(db, T0 + 4 * LEASE - 1).requeued).toEqual([]);
  expect(sweep(db, T0 + 4 * LEASE).requeued).toEqual([beating]);
  expect(claim(db, T0 + 4 * LEASE, other, beating).fence).toBe(held.fence + 1);

  const dead = task(db, owner, "Dead");
  const live = working(dead);
  exited(db, T0 + 1, agent, { taskId: dead, ...live });
  expect(claim(db, T0 + 2, other, dead).fence).toBe(live.fence + 1);
  expect(db.query("SELECT kind, json_extract(data, '$.cause') AS cause FROM events WHERE kind = 'task.requeued' ORDER BY id").all()).toEqual([
    { kind: "task.requeued", cause: "lease_lost" },
    { kind: "task.requeued", cause: "lease_lost" },
    { kind: "task.requeued", cause: "session_dead" },
  ]);
});

test("propose with a known external ref or dedupe key returns the existing task", () => {
  const { db, owner, agent } = hub();
  const ref = { system: "github", externalId: "acme/web#12", kind: "ticket" as const, url: "https://github.com/acme/web/issues/12" };
  const first = propose(db, T0, agent, { repo: "acme/web", title: "Fix it", refs: [ref] });
  expect(first.result).toBe("created");
  expect(propose(db, T0 + 1, agent, { repo: "acme/web", title: "Fix it again", refs: [{ system: "linear", externalId: "ENG-1" }, ref] })).toEqual({ task: first.task, result: "existing" });
  const keyed = propose(db, T0, agent, { repo: "acme/web", title: "Bump deps", dedupeKey: "deps:2026-W48" });
  expect(propose(db, T0 + 1, agent, { repo: "acme/web", title: "Bump deps", dedupeKey: "deps:2026-W48" })).toEqual({ task: keyed.task, result: "existing" });
  expect(propose(db, T0, agent, { repo: "acme/api", title: "Bump deps", dedupeKey: "deps:2026-W48" }).result).toBe("created");
  expect(db.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 3 });
  expect(db.query("SELECT kind FROM events WHERE kind LIKE 'task.%'").all()).toEqual([{ kind: "task.created" }, { kind: "task.created" }, { kind: "task.created" }]);

  expect(findTask(db, "github:acme/web#12")).toEqual(first.task);
  expect(findTask(db, `T-${first.task.id}`)).toEqual(first.task);
  expect(findTask(db, "linear:ENG-1")).toBeUndefined();
  expect(findTask(db, "ENG-1")).toBeUndefined();
  linkRef(db, T0, owner, first.task.id, { system: "linear", externalId: "ENG-1" });
  linkRef(db, T0, owner, first.task.id, { system: "linear", externalId: "ENG-1" });
  expect(findTask(db, "linear:ENG-1")!.id).toBe(first.task.id);
  expect(refusal(() => linkRef(db, T0, owner, keyed.task.id, { system: "linear", externalId: "ENG-1" }))).toBe("409 ref_taken");
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.ref_linked'").get()).toEqual({ n: 1 });
  expect(refusal(() => propose(db, T0, agent, { repo: "acme/web", title: " " }))).toBe("400 bad_task");
  expect(refusal(() => propose(db, T0, agent, { repo: "acme/web", title: "Later", needs: [99] }))).toBe("404 not_found");
});

test("no function sets done: a report reaches only working, in_review or failed", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const h = { taskId: id, ...claim(db, T0, agent, id) };
  for (const outcome of ["done", "verifying", "open", "toString"]) expect(refusal(() => report(db, T0, agent, { ...h, outcome }))).toBe("400 bad_outcome");
  report(db, T0, agent, { ...h, outcome: "working" });
  expect(state(db, id)).toBe("working");
  report(db, T0 + 1, agent, { ...h, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  expect(findTask(db, "pr:https://github.com/acme/web/pull/7")).toMatchObject({ id, state: "in_review", lease_expires_at: null });
  expect(sweep(db, T0 + 10 * LEASE)).toEqual({ orphaned: [], requeued: [], blocked: [] });
  const bad = task(db, owner, "Bad");
  report(db, T0, owner, { taskId: bad, ...claim(db, T0, owner, bad), outcome: "failed" });
  expect(db.query("SELECT state FROM tasks ORDER BY id").all()).toEqual([{ state: "in_review" }, { state: "failed" }]);
  expect(db.query("SELECT end_reason FROM attempts ORDER BY id").all()).toEqual([{ end_reason: "completed" }, { end_reason: "failed" }]);
  expect(readFileSync(join(import.meta.dir, "../src/hub/tasks.ts"), "utf8")).not.toMatch(/state = 'done'|state: "done"|"done" as/);
});

test("a claim waits for its needs; only a human cancels, and cancel ends the live attempt", () => {
  const { db, owner, agent } = hub();
  const base = task(db, owner, "Base");
  const next = propose(db, T0, owner, { repo: "acme/web", title: "Next", needs: [base] }).task.id;
  expect(refusal(() => claim(db, T0, agent, next))).toBe("409 needs_open");
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [base]);
  const h = { taskId: next, ...claim(db, T0, agent, next) };
  expect(refusal(() => cancel(db, T0, agent, next))).toBe("403 forbidden");
  cancel(db, T0 + 1, owner, next);
  expect(state(db, next)).toBe("canceled");
  expect(db.query("SELECT ended_at, end_reason FROM attempts").all()).toEqual([{ ended_at: T0 + 1, end_reason: "canceled" }]);
  expect(refusal(() => renew(db, T0 + 2, agent, h))).toBe("409 fence_stale");
  expect(refusal(() => cancel(db, T0 + 2, owner, next))).toBe("409 task_closed");
  expect(refusal(() => claim(db, T0 + 2, agent, next))).toBe("409 not_claimable");
});

test("after a restart, leases are read from the db and expire at the same instants", () => {
  const file = join(root, "tender.db");
  let db = openHubDb(file);
  const id = task(db, 1);
  const h = { taskId: id, ...claim(db, T0, 2, id) };
  report(db, T0, 2, { ...h, outcome: "working" });
  renew(db, T0 + 60_000, 2, h);
  db.close();
  db = openHubDb(file);
  expect(sweep(db, T0 + 60_000 + LEASE - 1).orphaned).toEqual([]);
  expect(renew(db, T0 + 120_000, 2, h)).toEqual({ lease_expires_at: T0 + 120_000 + LEASE, requeue_ms: 3 * LEASE, state: "working" });
  db.close();
  db = openHubDb(file);
  expect(sweep(db, T0 + 120_000 + LEASE)).toEqual({ orphaned: [id], requeued: [], blocked: [] });
  db.close();
  db = openHubDb(file);
  expect(sweep(db, T0 + 120_000 + 3 * LEASE)).toEqual({ orphaned: [], requeued: [id], blocked: [] });
  expect(refusal(() => renew(db, T0 + 120_000 + 3 * LEASE, 2, h))).toBe("409 fence_stale");
  db.close();
});

test("a near-duplicate title in an overlapping area creates the task blocked as a possible duplicate linked to the match", () => {
  const { db, owner, agent } = hub();
  const first = propose(db, T0, agent, { repo: "acme/web", title: "Fix login redirect loop", paths: ["src/auth/**"] }).task.id;
  const dupe = propose(db, T0, agent, { repo: "acme/web", title: "fix the login redirect loop", paths: ["src/auth/session.ts"] });
  expect([dupe.result, dupe.task.state, dupe.duplicateOf]).toEqual(["possible_duplicate", "blocked", [first]]);
  expect(JSON.parse(db.query<{ data: string }, [number]>("SELECT data FROM events WHERE kind = 'task.blocked' AND subject_id = ?").get(dupe.task.id)!.data)).toEqual({ by: "hub", cause: "possible_duplicate", duplicate_of: [first] });
  const unrelated = propose(db, T0, agent, { repo: "acme/web", title: "Add password strength meter", paths: ["src/auth/**"] });
  expect([unrelated.result, unrelated.task.state]).toEqual(["created", "open"]);
  const elsewhere = propose(db, T0, agent, { repo: "acme/web", title: "Fix login redirect loop", paths: ["docs/**"] });
  expect(elsewhere.result).toBe("created");
  expect(propose(db, T0, agent, { repo: "acme/web", title: "Fix login redirect loop" }).result).toBe("created");
  expect(propose(db, T0, agent, { repo: "acme/api", title: "Fix login redirect loop", paths: ["src/auth/**"] }).result).toBe("created");
  reopen(db, T0, owner, dupe.task.id);
  expect(state(db, dupe.task.id)).toBe("open");
});

test(`titles match at DUPLICATE_TITLE (${DUPLICATE_TITLE}) of their words and not below; a held area counts, a closed task does not`, () => {
  const { db, owner, agent } = hub();
  expect(DUPLICATE_TITLE).toBe(0.6);
  const id = propose(db, T0, agent, { repo: "acme/web", title: "Retry webhook delivery", paths: ["src/hub/**"] }).task.id;
  const near = propose(db, T0, agent, { repo: "acme/web", title: "Retry webhook delivery after timeouts", paths: ["src/hub/api.ts"] });
  expect(near.duplicateOf).toEqual([id]);
  expect(propose(db, T0, agent, { repo: "acme/web", title: "Retry webhook delivery after network timeouts", paths: ["src/hub/feed.ts"] }).duplicateOf).toEqual([]);
  const claimed = task(db, agent, "Cache feed pages");
  claim(db, T0, agent, claimed, { area: { paths: ["src/feed/**"], mode: "shared" } });
  expect(propose(db, T0, agent, { repo: "acme/web", title: "cache feed pages", paths: ["src/feed/x.ts"] }).duplicateOf).toEqual([claimed]);
  cancel(db, T0, owner, id);
  expect(propose(db, T0, agent, { repo: "acme/web", title: "Retry webhook delivery", paths: ["src/hub/**"] }).duplicateOf).toEqual([near.task.id]);
});

test("a proposal is compared quickly with many tasks of its title and long globs, and with titles of any length", async () => {
  const { db, agent } = hub();
  const deep = (t: number) => Array.from({ length: 100 }, (_, i) => `t${t}/${i}/${"a/".repeat(120)}b`);
  for (let t = 1; t <= 60; t++) propose(db, T0, agent, { repo: "acme/web", title: `u${t}`, paths: deep(t) });
  db.run("UPDATE tasks SET title = 'Fix login now'");
  const same = await fast(() => propose(db, T0, agent, { repo: "acme/web", title: "Fix login now", paths: [...deep(0).slice(1), "t60/99/a/**"] }));
  expect(same.duplicateOf).toEqual([60]);
  const long = await fast(() => propose(db, T0, agent, { repo: "acme/web", title: `Fix login ${"now ".repeat(1_000_000)}once more`, paths: ["t7/3/**"] }));
  expect(long.duplicateOf).toEqual([7]);
});

test("at its repo's cap of agent PRs in review, claim-next answers 204 for that repo and a claim there is refused until one closes", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  const h = api(db, () => T0, [], () => {}, { pace: (repo) => (repo === "acme/web" ? { maxInReview: 2 } : {}) });
  let n = 0;
  const call = async (url: string, body: object, token = agent) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "null") };
  };
  for (const title of ["one", "two", "three", "four"]) propose(db, T0, 1, { repo: "acme/web", title });
  const api2 = propose(db, T0, 1, { repo: "acme/api", title: "five" }).task.id;
  const mine = propose(db, T0, 1, { repo: "acme/web", title: "mine", reservedFor: 1 }).task.id;
  for (const id of [1, 2]) {
    const c = await call("/v1/claim-next", { repos: ["acme/web"] });
    const g = c.body.grants[0];
    expect([c.status, g.task.id]).toEqual([200, `T-${id}`]);
    expect((await call(`/v1/tasks/T-${id}/report`, { attempt_id: g.attempt_id, fence: g.fence, outcome: "in_review", pr: `https://github.com/acme/web/pull/${id}` })).status).toBe(200);
  }
  expect(await call("/v1/claim-next", { repos: ["acme/web"] })).toEqual({ status: 204, body: null });
  expect(await call("/v1/tasks/T-3/claim", {})).toMatchObject({ status: 409, body: { error: "backpressure" } });
  expect(state(db, 3)).toBe("open");
  expect((await call("/v1/claim-next", {})).body.grants[0].task.id).toBe(`T-${api2}`);
  expect((await call(`/v1/tasks/T-${mine}/claim`, {}, owner)).status).toBe(200);
  expect((await call("/v1/tasks/T-1/cancel", {}, owner)).status).toBe(200);
  const three = (await call("/v1/claim-next", { kinds: ["task"] })).body.grants[0];
  expect(three.task.id).toBe("T-3");
  await call("/v1/tasks/T-3/report", { attempt_id: three.attempt_id, fence: three.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/3" });
  expect(await call("/v1/claim-next", { repos: ["acme/web"] })).toEqual({ status: 204, body: null });
});

test("maxInReview bounds a burst of claims across runners, counting claims still on their way to a PR", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const runners = [0, 1, 2].map((i) => redeem(db, T0, newAgent(db, T0, `r${i}`)).token);
  const h = api(db, () => T0, [], () => {}, { pace: () => ({ maxInReview: 3 }) });
  const send = async (token: string, url: string, body: object) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return res.status === 204 ? null : res.json();
  };
  for (let i = 0; i < 10; i++) await send(owner, "/v1/tasks/propose", { repo: "acme/web", title: `t${i}` });
  const grants = (await Promise.all(runners.map((r) => send(r, "/v1/claim-next", { max: 4 })))).flatMap((g, i) => (g?.grants ?? []).map((x: { task: { id: string }; attempt_id: number; fence: number }) => ({ x, token: runners[i]! })));
  expect(grants).toHaveLength(3);
  for (const { x, token } of grants) await send(token, `/v1/tasks/${x.task.id}/report`, { attempt_id: x.attempt_id, fence: x.fence, outcome: "in_review", pr: `https://github.com/acme/web/pull/${x.task.id.slice(2)}` });
  expect(await send(runners[0]!, "/v1/claim-next", { max: 4 })).toBeNull();
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks WHERE state = 'in_review'").get()!.n).toBe(3);
});

test("maxInReview counts only claims still held: a requeued, exhausted or tracker-taken task holds no slot, an open question does", () => {
  const db = memoryDb();
  const owner = createIdentity(db, T0, "human", "nejc");
  const agent = createIdentity(db, T0, "agent", "claude", owner);
  const pace = () => ({ maxInReview: 2 });
  const next = (at: number) => claimNext(db, at, agent, { repos: ["*"], pace });
  const working = (at: number) => {
    const g = next(at)!;
    report(db, at, agent, { taskId: g.task.id, attemptId: g.attemptId, fence: g.fence, outcome: "working" });
    return g;
  };
  for (const t of ["a", "b"]) propose(db, T0, owner, { repo: "acme/web", title: t });
  working(T0);
  working(T0);
  propose(db, T0, owner, { repo: "acme/web", title: "urgent", priority: 1 });
  expect(next(T0)).toBeUndefined();
  startup(db, T0 + 1000, agent, []);
  const urgent = next(T0 + 2000)!;
  expect(urgent.task.id).toBe(3);
  report(db, T0 + 2000, agent, { taskId: 3, attemptId: urgent.attemptId, fence: urgent.fence, outcome: "failed" });
  const again = next(T0 + 3000)!;
  expect(again.task.id).toBe(3);
  report(db, T0 + 3000, agent, { taskId: 3, attemptId: again.attemptId, fence: again.fence, outcome: "failed" });
  expect(findTask(db, "T-3")!.state).toBe("blocked");
  const one = working(T0 + 4000);
  follow(db, T0 + 4000, owner, one.task.id, "taken");
  expect(findTask(db, `T-${one.task.id}`)!.state).toBe("blocked");
  const two = working(T0 + 5000);
  ask(db, T0 + 5000, agent, { taskId: two.task.id, attemptId: two.attemptId, fence: two.fence, question: "Which one?" });
  expect(findTask(db, `T-${two.task.id}`)!.state).toBe("blocked");
  propose(db, T0, owner, { repo: "acme/web", title: "c" });
  working(T0 + 6000);
  propose(db, T0, owner, { repo: "acme/web", title: "d" });
  expect(next(T0 + 7000)).toBeUndefined();
});

test("only a human parks a task with no ticket that is not closed, and unparks any; a repeat changes nothing", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const ticketed = propose(db, T0, owner, { repo: "acme/web", title: "Ticketed", refs: [{ system: "github", externalId: "acme/web#3", kind: "ticket" }] }).task.id;
  const done = task(db, owner, "Gone");
  cancel(db, T0, owner, done);
  const parked = () => db.query<{ kind: string; data: string | null }, []>("SELECT kind, data FROM events WHERE kind IN ('task.parked', 'task.unparked') ORDER BY id").all().map((e) => [e.kind, e.data && JSON.parse(e.data)]);
  expect([refusal(() => park(db, T0, agent, id)), refusal(() => unpark(db, T0, agent, id))]).toEqual(["403 forbidden", "403 forbidden"]);
  expect([refusal(() => park(db, T0, owner, ticketed)), refusal(() => park(db, T0, owner, done))]).toEqual(["409 has_tracker", "409 task_closed"]);
  park(db, T0, owner, id);
  park(db, T0, owner, id);
  expect(findTask(db, `T-${id}`)!.paused).toBe(1);
  unpark(db, T0, owner, id);
  unpark(db, T0, owner, id);
  db.run("UPDATE tasks SET paused = 1 WHERE id = ?", [ticketed]);
  unpark(db, T0, owner, ticketed);
  expect([findTask(db, `T-${id}`)!.paused, findTask(db, `T-${ticketed}`)!.paused]).toEqual([0, 0]);
  expect(parked()).toEqual([["task.parked", { by: "owner" }], ["task.unparked", null], ["task.unparked", null]]);
});

test("a paused task is refused by claim and skipped by claimNext, and stays paused after a requeue until a human unparks it", () => {
  const { db, owner, agent, other } = hub();
  const first = task(db, owner, "First");
  const second = task(db, owner, "Second");
  park(db, T0, owner, first);
  expect(refusal(() => claim(db, T0, agent, first))).toBe("409 paused");
  expect(claimNext(db, T0, agent, { repos: ["*"] })!.task.id).toBe(second);
  unpark(db, T0, owner, first);
  const c = claim(db, T0, agent, first);
  report(db, T0, agent, { taskId: first, ...c, outcome: "working" });
  trackerWrite(db, T0, agent, { taskId: first, attemptId: c.attemptId, fence: c.fence, op: "park" });
  exited(db, T0, agent, { taskId: first, attemptId: c.attemptId, fence: c.fence });
  expect(findTask(db, `T-${first}`)).toMatchObject({ state: "requeued", paused: 1 });
  expect(refusal(() => claim(db, T0, other, first))).toBe("409 paused");
  expect(claimNext(db, T0, other, { repos: ["*"] })).toBeUndefined();
  unpark(db, T0, owner, first);
  expect(claimNext(db, T0, other, { repos: ["*"] })!.task.id).toBe(first);
});

test("propose refuses a reserved ref before a dedupe key or another ref answers an existing task", () => {
  const { db, owner } = hub();
  propose(db, T0, owner, { repo: "acme/web", title: "Keyed", dedupeKey: "k", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const reserved = { system: "linear", externalId: "T-12", kind: "ticket" as const };
  expect(refusal(() => propose(db, T0, owner, { repo: "acme/web", title: "x", dedupeKey: "k", refs: [reserved] }))).toBe("400 bad_request");
  expect(refusal(() => propose(db, T0, owner, { repo: "acme/web", title: "x", refs: [{ system: "github", externalId: "acme/web#1" }, reserved] }))).toBe("400 bad_request");
});

// Runs `then` right after the first read by a statement whose SQL `match`es, inside the call under test.
const afterRead = (db: Database, match: (sql: string) => boolean, then: () => void) => {
  const query = db.query.bind(db);
  let armed = true;
  const fire = <R>(r: R) => (armed && ((armed = false), then()), r);
  db.query = ((sql: string) => {
    const st = query(sql);
    return armed && match(sql) ? { get: (...a: never[]) => fire(st.get(...a)), all: (...a: never[]) => fire(st.all(...a)) } : st;
  }) as typeof db.query;
};

test("a park landing between claimNext's scan and its claim, or between claim's read and its CAS, wins", () => {
  for (const between of ["scan", "cas"]) {
    const { db, owner, agent } = hub();
    const id = task(db, owner, "Only");
    afterRead(db, (sql) => (between === "scan" ? sql.includes("NOT t.paused") : sql === "SELECT * FROM tasks WHERE id = ?"), () => park(db, T0, owner, id));
    if (between === "scan") expect(claimNext(db, T0, agent, { repos: ["*"] })).toBeUndefined();
    else expect(refusal(() => claim(db, T0, agent, id))).toBe("409 paused");
    expect(findTask(db, `T-${id}`)).toMatchObject({ state: "open", paused: 1, attempt_id: null });
  }
});

test("claimNext takes priority 1 before an older unprioritised task, then oldest first; a runner passes over a task its ticket holds, a human may claim it", () => {
  const { db, owner, agent } = hub();
  const plain = task(db, owner, "Plain");
  const low = propose(db, T0, owner, { repo: "acme/web", title: "Low", priority: 4 }).task.id;
  const urgent = propose(db, T0, owner, { repo: "acme/web", title: "Urgent", priority: 1, labels: ["agent"] }).task.id;
  expect(findTask(db, `T-${urgent}`)).toMatchObject({ priority: 1, labels: '["agent"]', blocked: null });
  const clear = propose(db, T0, owner, { repo: "acme/web", title: "Urgent too", priority: 1 }).task.id;
  db.run("UPDATE tasks SET blocked = 'blocked by acme/web#9' WHERE id = ?", [urgent]);
  expect(refusal(() => claim(db, T0, agent, urgent))).toBe("409 needs_open");
  expect(claimNext(db, T0, agent, { repos: ["*"] })!.task.id).toBe(clear);
  expect(claimNext(db, T0, agent, { repos: ["*"] })!.task.id).toBe(low);
  expect(claimNext(db, T0, agent, { repos: ["*"] })!.task.id).toBe(plain);
  expect(claimNext(db, T0, agent, { repos: ["*"] })).toBeUndefined();
  expect(claim(db, T0, owner, urgent).task.id).toBe(urgent);
});

test("claimNext tries no claim of a task its ticket blocks, one reserved for another owner or one in a full repo, so a waiting pull pays nothing for them", () => {
  const { db, owner, agent } = hub();
  const stranger = createIdentity(db, T0, "human", "eve");
  for (let i = 0; i < 20; i++) db.run("UPDATE tasks SET blocked = 'blocked by acme/web#9' WHERE id = ?", [task(db, owner, `blocked ${i}`)]);
  for (let i = 0; i < 20; i++) db.run("UPDATE tasks SET reserved_for = ? WHERE id = ?", [stranger, task(db, owner, `reserved ${i}`)]);
  for (let i = 0; i < 20; i++) propose(db, T0, owner, { repo: "acme/full", title: `full ${i}` });
  const clear = task(db, owner, "Clear");
  const tried: string[] = [];
  const holds: number[] = [];
  const o = { repos: ["*"], full: ["ACME/full"], pace: (repo: string) => (tried.push(repo), {}), ticketHold: (t: { id: number }) => void holds.push(t.id) };
  expect(claimNext(db, T0, agent, o)!.task.id).toBe(clear);
  expect([tried, holds]).toEqual([["acme/web"], [clear]]);
  expect(claimNext(db, T0, agent, o)).toBeUndefined();
  expect(tried).toHaveLength(1);
  expect(claimNext(db, T0, owner, { repos: ["*"] })!.task.title).toBe("blocked 0");
});

test("claimNext with labels grants only a task carrying one of them, any case, and never one whose labels the hub has not read; kinds narrow it further", () => {
  const { db, owner, agent } = hub();
  const plain = task(db, owner, "Plain");
  const gpu = propose(db, T0, owner, { repo: "acme/web", title: "Gpu", labels: ["GPU", "agent"] }).task.id;
  const plan = propose(db, T0, owner, { repo: "acme/web", title: "Plan", kind: "planner", labels: ["gpu"] }).task.id;
  db.run("UPDATE tasks SET labels = NULL WHERE id = ?", [plain]);
  expect(claimNext(db, T0, agent, { repos: ["*"], labels: ["gpu"], kinds: ["planner"] })!.task.id).toBe(plan);
  expect(claimNext(db, T0, agent, { repos: ["*"], labels: ["gpu"] })!.task.id).toBe(gpu);
  expect(claimNext(db, T0, agent, { repos: ["*"], labels: ["gpu"] })).toBeUndefined();
  expect(claimNext(db, T0, agent, { repos: ["*"] })!.task.id).toBe(plain);
});

test("a runner gives back only a claim that never started; the give-back is not an attempt for runs, stagger or a restart", async () => {
  const { db, owner, agent, other } = hub();
  const parent = propose(db, T0, owner, { repo: "acme/web", title: "plan", kind: "plan" }).task.id;
  const [a, b] = [1, 2].map((n) => propose(db, T0, owner, { repo: "acme/web", title: `child ${n}`, parentId: parent }).task.id);
  const c = claim(db, T0, agent, a!);
  release(db, T0 + 1, agent, { taskId: a!, ...c, reason: "window open" });
  expect(db.query("SELECT end_reason FROM attempts").all()).toEqual([{ end_reason: "given_back" }]);
  expect(refusal(() => claim(db, T0 + 2, other, b!, { pace: { staggerMs: 60_000 } }))).toBe("accepted");
  const api0 = api(db, () => T0 + 3);
  const token = redeem(db, T0, newAgent(db, T0, "x")).token;
  const res = await api0.fetch(new Request(`http://hub/v1/claim-next`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": "k" }, body: "{}" }));
  expect(((await res.json()) as { grants: { task: { id: string; attempts: number } }[] }).grants[0]!.task).toMatchObject({ id: `T-${a}`, attempts: 1 });
  expect(runs(db, 0, ["*"]).map((r) => r.task)).toEqual([]);
  const w = claim(db, T0 + 4, agent, parent);
  report(db, T0 + 5, agent, { taskId: parent, ...w, outcome: "working" });
  expect(refusal(() => release(db, T0 + 6, agent, { taskId: parent, ...w, reason: "gave up" }))).toBe("409 not_releasable");
});

const ends = (db: Database) => db.query<{ end_reason: string | null }, []>("SELECT end_reason FROM attempts ORDER BY id").all().map((a) => a.end_reason);
const alerts = (db: Database, cause: string) => db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = ?").get(`alert.${cause}`)!.n;

test("a runner's claim holds a start lease until it reports working; one never started is requeued when it lapses, without the 2·L wait", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const c = claim(db, T0, agent, id);
  expect(findTask(db, `T-${id}`)!.lease_expires_at).toBe(T0 + START_LEASE);
  expect(renew(db, T0 + 60_000, agent, { taskId: id, ...c })).toEqual({ lease_expires_at: T0 + 60_000 + START_LEASE, requeue_ms: START_LEASE, state: "claimed" });
  heartbeat(db, T0 + 60_000 + START_LEASE, agent);
  expect(sweep(db, T0 + 60_000 + START_LEASE)).toEqual({ orphaned: [], requeued: [id], blocked: [] });
  expect([state(db, id), ends(db)]).toEqual(["requeued", ["never_started"]]);
  expect(db.query("SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.fault') AS fault FROM events WHERE kind = 'task.requeued'").get()).toEqual({ cause: "never_started", fault: "infra" });

  const started = task(db, owner, "Started");
  const s = claim(db, T0, agent, started);
  report(db, T0 + 1, agent, { taskId: started, ...s, outcome: "working" });
  expect(findTask(db, `T-${started}`)!.lease_expires_at).toBe(T0 + 1 + LEASE);
  expect(renew(db, T0 + 2, agent, { taskId: started, ...s })).toEqual({ lease_expires_at: T0 + 2 + LEASE, requeue_ms: 3 * LEASE, state: "working" });

  const mine = task(db, owner, "Human");
  claim(db, T0, owner, mine);
  const session = task(db, owner, "Session");
  claim(db, T0, owner, session, { session: true });
  expect([mine, session].map((t) => findTask(db, `T-${t}`)!.lease_expires_at)).toEqual([T0 + LEASE, T0 + LEASE]);
  expect(sweep(db, T0 + START_LEASE).requeued).toEqual([]);
});

test("infrastructure ends requeue a task 3 times and agent faults once, then it blocks with one owner alert; a human's reopen resets both", () => {
  expect(RETRIES).toEqual({ infra: 3, agent: 1, provider: 5 });
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const run = (at: number) => {
    const c = claim(db, at, agent, id);
    report(db, at, agent, { taskId: id, ...c, outcome: "working" });
    return { taskId: id, ...c };
  };
  exited(db, T0 + 1, agent, run(T0));
  claim(db, T0 + 2, agent, id);
  sweep(db, T0 + 2 + START_LEASE);
  run(T0 + 3 * LEASE);
  sweep(db, T0 + 4 * LEASE);
  sweep(db, T0 + 6 * LEASE);
  expect([state(db, id), ends(db)]).toEqual(["requeued", ["session_dead", "never_started", "lease_lost"]]);
  report(db, T0 + 7 * LEASE, agent, { ...run(T0 + 7 * LEASE), outcome: "failed" });
  expect([state(db, id), ends(db).at(-1)]).toEqual(["requeued", "failed"]);
  exited(db, T0 + 8 * LEASE, agent, run(T0 + 8 * LEASE));
  expect([state(db, id), ends(db).at(-1), alerts(db, "retries_exhausted")]).toEqual(["blocked", "session_dead", 1]);
  expect(db.query("SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.end_reason') AS end_reason FROM events WHERE kind = 'task.blocked'").get()).toEqual({ cause: "retries_exhausted", end_reason: "session_dead" });

  expect([refusal(() => claim(db, T0 + 9 * LEASE, agent, id)), refusal(() => reopen(db, T0 + 9 * LEASE, agent, id))]).toEqual(["409 not_claimable", "403 forbidden"]);
  reopen(db, T0 + 9 * LEASE, owner, id);
  expect(refusal(() => reopen(db, T0 + 9 * LEASE, owner, id))).toBe("409 not_blocked");
  report(db, T0 + 9 * LEASE, agent, { ...run(T0 + 9 * LEASE), outcome: "failed" });
  expect(state(db, id)).toBe("requeued");
  report(db, T0 + 9 * LEASE, agent, { ...run(T0 + 9 * LEASE), outcome: "failed" });
  expect([state(db, id), alerts(db, "retries_exhausted")]).toEqual(["blocked", 2]);

  const mine = task(db, owner, "Human");
  report(db, T0, owner, { taskId: mine, ...claim(db, T0, owner, mine), outcome: "failed" });
  expect(state(db, mine)).toBe("failed");
});

test("exit proof after the holder's stall event ends the attempt stalled, an agent fault; one for a claim never reported working is a give-back with no alert", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const c = { taskId: id, ...claim(db, T0, agent, id) };
  report(db, T0, agent, { ...c, outcome: "working" });
  // Its clock stepped back: the stall still follows the claim.
  db.run("INSERT INTO events (at, host, repo, ticket, kind, actor_id, subject_type, subject_id) VALUES (?, 'a', 'acme/web', 'gh-1', 'stall', ?, 'run', ?)", [new Date(T0 - 60_000).toISOString(), agent, id]);
  exited(db, T0 + 2, agent, c);
  expect(db.query("SELECT json_extract(data, '$.fault') AS fault FROM events WHERE kind = 'task.requeued'").get()).toEqual({ fault: "agent" });
  expect(ends(db)).toEqual(["stalled"]);

  const next = { taskId: id, ...claim(db, T0 + 3, agent, id) };
  exited(db, T0 + 4, agent, next);
  expect([state(db, id), ends(db).at(-1), alerts(db, "session_dead"), db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.requeued'").get()]).toEqual(["open", "given_back", 1, { n: 1 }]);

  // An earlier attempt's stall, stamped after this one's start, is not this attempt's.
  db.run("INSERT INTO events (at, host, repo, ticket, kind, actor_id, subject_type, subject_id) VALUES (?, 'a', 'acme/web', 'gh-1', 'stall', ?, 'run', ?)", [new Date(T0 + 3_600_000).toISOString(), agent, id]);
  const third = { taskId: id, ...claim(db, T0 + 5, agent, id) };
  report(db, T0 + 5, agent, { ...third, outcome: "working" });
  exited(db, T0 + 6, agent, third);
  expect(ends(db).at(-1)).toBe("session_dead");
});

test("an exit's cause ends the attempt agent_<cause> on its class's budget: provider 5, agent 1, auth as infra; model blocks at once", () => {
  expect(RETRIES.provider).toBe(5);
  const { db, owner, agent } = hub();
  const exits = (id: number, causes: (FailureCause | undefined)[]) =>
    causes.forEach((cause, i) => {
      const c = { taskId: id, ...claim(db, T0 + i, agent, id) };
      report(db, T0 + i, agent, { ...c, outcome: "working" });
      exited(db, T0 + i, agent, c, undefined, false, cause && { cause });
    });
  const blocked = (id: number) => db.query("SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.end_reason') AS end_reason FROM events WHERE kind = 'task.blocked' AND subject_id = ?").get(id);
  const ended = (id: number) => db.query<{ r: string }, [number]>("SELECT end_reason AS r FROM attempts WHERE task_id = ? ORDER BY id").all(id).map((a) => a.r);

  const provider = task(db, owner, "Provider");
  exits(provider, ["quota", "rate_limit", "network", "quota", "network"]);
  expect(state(db, provider)).toBe("requeued");
  exits(provider, ["rate_limit"]);
  expect([state(db, provider), blocked(provider)]).toEqual(["blocked", { cause: "retries_exhausted", end_reason: "agent_rate_limit" }]);
  expect(ended(provider)).toEqual(["agent_quota", "agent_rate_limit", "agent_network", "agent_quota", "agent_network", "agent_rate_limit"]);

  const faults = task(db, owner, "Agent fault");
  exits(faults, ["context"]);
  expect(state(db, faults)).toBe("requeued");
  exits(faults, ["refused"]);
  expect([state(db, faults), blocked(faults)]).toEqual(["blocked", { cause: "retries_exhausted", end_reason: "agent_refused" }]);

  const login = task(db, owner, "Login");
  exits(login, ["auth", undefined, "auth"]);
  expect(state(db, login)).toBe("requeued");
  exits(login, ["auth"]);
  expect([state(db, login), ended(login)]).toEqual(["blocked", ["agent_auth", "session_dead", "agent_auth", "agent_auth"]]);

  const model = task(db, owner, "Model");
  const before = alerts(db, "retries_exhausted");
  const c = { taskId: model, ...claim(db, T0, agent, model) };
  exited(db, T0 + 1, agent, c, "no such model", false, { cause: "model", agent: "x", model: "m-0" });
  expect([state(db, model), ended(model), blocked(model), alerts(db, "retries_exhausted") - before]).toEqual(["blocked", ["agent_model"], { cause: "agent_model", end_reason: "agent_model" }, 0]);
  expect(JSON.parse(db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'alert.session_dead' ORDER BY id DESC LIMIT 1").get()!.data)).toEqual({ task: `T-${model}`, attempt_id: c.attemptId, fence: c.fence, cause: "model", agent: "x", model: "m-0", runner: "claude", note: "no such model" });
});

test("an exit's cause beats the holder's stall and the give-back of a claim never started; the exhausting exit's alert keeps what it said", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const c = { taskId: id, ...claim(db, T0, agent, id) };
  report(db, T0, agent, { ...c, outcome: "working" });
  db.run("INSERT INTO events (at, host, repo, ticket, kind, actor_id, subject_type, subject_id) VALUES (?, 'a', 'acme/web', 'gh-1', 'stall', ?, 'run', ?)", [new Date(T0).toISOString(), agent, id]);
  exited(db, T0 + 1, agent, c, undefined, false, { cause: "network" });
  const next = { taskId: id, ...claim(db, T0 + 2, agent, id) };
  exited(db, T0 + 3, agent, next, undefined, true, { cause: "context" });
  expect([ends(db), db.query("SELECT json_extract(data, '$.fault') AS f FROM events WHERE kind = 'task.requeued'").all()]).toEqual([["agent_network", "agent_context"], [{ f: "provider" }, { f: "agent" }]]);
  const last = { taskId: id, ...claim(db, T0 + 4, agent, id) };
  exited(db, T0 + 5, agent, last, "out of room", false, { cause: "context", until: T0 + 60_000, agent: "x" });
  expect(JSON.parse(db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'alert.retries_exhausted'").get()!.data)).toEqual({ task: `T-${id}`, until: T0 + 60_000, agent: "x", runner: "claude", note: "out of room", attempt_id: last.attemptId, fence: last.fence, cause: "retries_exhausted", end_reason: "agent_context" });
  expect(alerts(db, "session_dead")).toBe(2);
});

test("a runner whose login for a judge task's agent is broken or paused is not granted it, while it still gets rule scripts and a healthy runner the judge task", async () => {
  const { db, owner } = hub();
  let at = T0;
  const h = api(db, () => at);
  const [sick, well] = ["sick", "well"].map((name) => redeem(db, T0, newAgent(db, T0, name)).token);
  const send = async (token: string, url: string, body: object) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return res.status === 204 ? null : ((await res.json()) as { grants: { task: { id: string }; attempt_id: number; fence: number }[] });
  };
  let n = 0;
  const intake = (body: object) => `T-${propose(db, at, owner, { repo: "acme/web", title: "i", kind: INTAKE_KIND, body: JSON.stringify(body), dedupeKey: `intake:${++n}` }).task.id}`;
  const judge = () => intake({ ask: "verdict", agent: "claude", model: "m", prompt: "p" });
  const next = async (token: string) => (await send(token, "/v1/claim-next", { intake: true, kinds: [INTAKE_KIND] }))?.grants[0]?.task.id;
  const login = (status: string, more: object = {}) => send(sick!, "/v1/renew", { holds: [], auth: { claude: { source: "token", status, ...more } } });

  const unheard = judge();
  expect(await next(sick!)).toBe(unheard);
  await login("broken", { reason: "no token" });
  const asked = judge();
  const script = intake({ rule: "acme/web:sentry", rechecks: [] });
  expect([await next(sick!), await next(sick!)]).toEqual([script, undefined]);
  expect(db.query("SELECT state FROM tasks WHERE id = ?").get(Number(asked.slice(2)))).toEqual({ state: "open" });
  expect(await next(well!)).toBe(asked);
  const other = intake({ ask: "verdict", agent: "codex", model: "m", prompt: "p" });
  expect(await next(sick!)).toBe(other);

  await login("paused", { reason: "usage limit", until: T0 + 60_000 });
  const later = judge();
  expect(await next(sick!)).toBeUndefined();
  at = T0 + 60_000;
  expect(await next(sick!)).toBe(later);
  await login("broken", { reason: "no token" });
  const last = judge();
  expect(await next(sick!)).toBeUndefined();
  await login("ok");
  expect(await next(sick!)).toBe(last);
});

test("exited refuses an unknown cause; a release naming an agent its runner reports paused is an uncounted give-back until the pause ends, and a pause raises no auth_broken", async () => {
  const { db, owner } = hub();
  const id = task(db, owner);
  const { token, agentId } = redeem(db, T0, newAgent(db, T0, "r1"));
  let at = T0;
  const h = api(db, () => at);
  let n = 0;
  const send = async (url: string, body: object) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as { error?: string; message?: string } };
  };
  const held = async () => {
    const c = claim(db, at, agentId, id);
    return { attempt_id: c.attemptId, fence: c.fence };
  };
  const hold = await held();
  for (const bad of [{ cause: "tired" }, { cause: "quota", until: "soon" }, { cause: "quota", agent: 7 }]) expect((await send(`/v1/tasks/T-${id}/exited`, { ...hold, ...bad })).body.error).toBe("bad_request");
  expect((await send(`/v1/tasks/T-${id}/release`, { ...hold, reason: "x", paused: "X!" })).body.error).toBe("bad_request");
  expect((await send(`/v1/tasks/T-${id}/exited`, { ...hold, cause: "quota", until: T0 + 1, agent: "x", model: "m" })).status).toBe(200);
  expect(ends(db)).toEqual(["agent_quota"]);

  expect((await send("/v1/renew", { holds: [], auth: { x: { source: "token", status: "paused", reason: "usage limit", until: T0 + 3_600_000 } } })).status).toBe(200);
  expect(alerts(db, "auth_broken")).toBe(0);
  const given = () => db.query<{ g: string | number }, []>("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released' ORDER BY id").all().map((r) => r.g);
  for (const paused of ["x", "y", undefined]) expect((await send(`/v1/tasks/T-${id}/release`, { ...(await held()), reason: "agent paused", ...(paused && { paused }) })).status).toBe(200);
  at = T0 + 3_600_000;
  await send(`/v1/tasks/T-${id}/release`, { ...(await held()), reason: "agent paused", paused: "x" });
  expect(given()).toEqual(["agent_paused", 1, 1, 1]);
  await send("/v1/renew", { holds: [], auth: { x: { source: "token", status: "broken", reason: "rejected" } } });
  expect(alerts(db, "auth_broken")).toBe(1);
});

test("an exit's or a pause's until is held to MAX_PAUSE from now, so a forged one cannot excuse give-backs for good", async () => {
  const { db, owner } = hub();
  const id = task(db, owner);
  const { token, agentId } = redeem(db, T0, newAgent(db, T0, "r1"));
  let at = T0;
  const h = api(db, () => at);
  let n = 0;
  const send = (url: string, body: object) => h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}` }, body: JSON.stringify(body) }));
  const held = () => {
    const c = claim(db, at, agentId, id);
    return { attempt_id: c.attemptId, fence: c.fence };
  };
  expect((await send(`/v1/tasks/T-${id}/exited`, { ...held(), cause: "quota", until: Number.MAX_SAFE_INTEGER })).status).toBe(200);
  expect(db.query("SELECT json_extract(data, '$.until') AS until FROM events WHERE kind = 'alert.session_dead'").get()).toEqual({ until: T0 + MAX_PAUSE });
  await send("/v1/renew", { holds: [], auth: { x: { source: "token", status: "paused", reason: "usage limit", until: Number.MAX_SAFE_INTEGER } } });
  expect(JSON.parse(db.query<{ auth: string }, [number]>("SELECT auth FROM identities WHERE id = ?").get(agentId)!.auth).x.until).toBe(T0 + MAX_PAUSE);
  at = T0 + MAX_PAUSE;
  await send(`/v1/tasks/T-${id}/release`, { ...held(), reason: "agent paused", paused: "x" });
  expect(db.query("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released'").get()).toEqual({ g: 1 });
});

test("an exhausting exit without a cause keeps its note and names no runner", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const c = { taskId: id, ...claim(db, T0, agent, id) };
  report(db, T0, agent, { ...c, outcome: "failed" });
  const next = { taskId: id, ...claim(db, T0 + 1, agent, id) };
  report(db, T0 + 1, agent, { ...next, outcome: "working" });
  db.run("INSERT INTO events (at, host, repo, ticket, kind, actor_id, subject_type, subject_id) VALUES (?, 'a', 'acme/web', 'gh-1', 'stall', ?, 'run', ?)", [new Date(T0 + 1).toISOString(), agent, id]);
  exited(db, T0 + 2, agent, next, "last words");
  expect(JSON.parse(db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'alert.retries_exhausted'").get()!.data)).toEqual({ task: `T-${id}`, attempt_id: next.attemptId, fence: next.fence, cause: "retries_exhausted", end_reason: "stalled", note: "last words" });
});

test("an exit's or a pause's until at or before now is dropped", async () => {
  const { db, owner } = hub();
  const id = task(db, owner);
  const { token, agentId } = redeem(db, T0, newAgent(db, T0, "r1"));
  const h = api(db, () => T0);
  let n = 0;
  const send = (url: string, body: object) => h.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}` }, body: JSON.stringify(body) }));
  for (const until of [T0, -5]) {
    const c = claim(db, T0, agentId, id);
    expect((await send(`/v1/tasks/T-${id}/exited`, { attempt_id: c.attemptId, fence: c.fence, cause: "quota", until })).status).toBe(200);
  }
  expect(db.query("SELECT json_extract(data, '$.until') AS until FROM events WHERE kind = 'alert.session_dead'").all()).toEqual([{ until: null }, { until: null }]);
  expect(db.query("SELECT count(*) AS n FROM attempts WHERE end_reason = 'agent_quota'").get()).toEqual({ n: 2 });
  await send("/v1/renew", { holds: [], auth: { x: { source: "token", status: "paused", reason: "usage limit", until: T0 } } });
  expect(JSON.parse(db.query<{ auth: string }, [number]>("SELECT auth FROM identities WHERE id = ?").get(agentId)!.auth).x).toEqual({ source: "token", status: "paused", reason: "usage limit" });
});

test("a task given back MAX_GIVEN_BACK times in a row over GIVEN_BACK_SPAN blocks with one owner alert; a runner reporting it working resets the count", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const back = (at: number) => release(db, at, agent, { taskId: id, ...claim(db, at, agent, id), reason: "window open" });
  for (let i = 0; i < MAX_GIVEN_BACK - 1; i++) back(T0 + i);
  const c = claim(db, T0 + 100, agent, id);
  report(db, T0 + 100, agent, { taskId: id, ...c, outcome: "working" });
  exited(db, T0 + 101, agent, { taskId: id, ...c });
  for (let i = 0; i < MAX_GIVEN_BACK - 1; i++) back(T0 + 200 + i);
  expect(state(db, id)).toBe("open");
  // A runner fault (a forge outage, a failing clone) gives everything back quickly: no block until the run spreads over GIVEN_BACK_SPAN.
  for (let i = 0; i < 5; i++) back(T0 + 300 + i);
  back(T0 + 200 + GIVEN_BACK_SPAN);
  expect([state(db, id), alerts(db, "retries_exhausted")]).toEqual(["open", 0]);
  for (let i = 1; i < 5; i++) back(T0 + 200 + i * 10 * 60_000);
  expect([state(db, id), alerts(db, "retries_exhausted")]).toEqual(["blocked", 1]);
  expect(db.query("SELECT json_extract(data, '$.end_reason') AS r FROM events WHERE kind = 'task.blocked'").get()).toEqual({ r: "given_back" });
});

test("a runner's startup requeues at once every claim of its own it does not list: one never started is a give-back", () => {
  const { db, owner, agent, other } = hub();
  const [kept, lost, started, theirs] = ["Kept", "Lost", "Started", "Theirs"].map((t) => task(db, owner, t));
  const k = claim(db, T0, agent, kept!);
  claim(db, T0, agent, lost!);
  const s = claim(db, T0, agent, started!);
  report(db, T0, agent, { taskId: started!, ...s, outcome: "working" });
  claim(db, T0, other, theirs!);
  expect(startup(db, T0 + 1, agent, [{ taskId: kept!, attemptId: k.attemptId, fence: k.fence }, { taskId: started!, attemptId: s.attemptId, fence: s.fence + 1 }])).toEqual([lost!, started!]);
  expect(startup(db, T0 + 1, agent, [{ taskId: kept!, attemptId: k.attemptId, fence: k.fence }])).toEqual([]);
  expect([kept, lost, started, theirs].map((t) => state(db, t!))).toEqual(["claimed", "open", "requeued", "claimed"]);
  expect(ends(db)).toEqual([null, "given_back", "session_dead", null]);
  expect(claim(db, T0 + 2, other, started!).fence).toBe(s.fence + 1);
});

test("give-backs a pass apart block at MAX_GIVEN_BACK however long the passes are apart; a burst in a few spans never does", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const back = (at: number) => release(db, at, agent, { taskId: id, ...claim(db, at, agent, id), reason: "window open" });
  for (let i = 0; i < MAX_GIVEN_BACK - 1; i++) back(T0 + i * 14 * 60_000);
  expect(state(db, id)).toBe("open");
  back(T0 + (MAX_GIVEN_BACK - 1) * 14 * 60_000);
  expect([state(db, id), alerts(db, "retries_exhausted")]).toEqual(["blocked", 1]);
  const burst = task(db, owner, "Burst");
  for (let i = 0; i < 3 * MAX_GIVEN_BACK; i++) release(db, T0 + i * 60_000, agent, { taskId: burst, ...claim(db, T0 + i * 60_000, agent, burst), reason: "window open" });
  expect(state(db, burst)).toBe("open");
});

test("a renew's requeue_ms is never later than the sweep's requeue: a question asked while claimed, then answered, and a session's claim", () => {
  const { db, owner, agent } = hub();
  const id = task(db, owner);
  const h = { taskId: id, ...claim(db, T0, agent, id) };
  ask(db, T0 + 1, agent, { ...h, question: "Which DB?" });
  const told = renew(db, T0 + 2, agent, h);
  expect([told.state, told.requeue_ms]).toEqual(["blocked", 3 * LEASE]);
  answer(db, T0 + 3, owner, 1, "Postgres");
  expect(state(db, id)).toBe("working");
  expect(sweep(db, T0 + 1 + told.requeue_ms).requeued).toEqual([]);
  expect(sweep(db, T0 + 2 + told.requeue_ms).requeued).toEqual([id]);

  const mine = task(db, owner, "Session");
  const s = { taskId: mine, ...claim(db, T0, agent, mine, { session: true }) };
  const lease = renew(db, T0 + 1, agent, s);
  expect(lease.requeue_ms).toBe(LEASE);
  expect(sweep(db, T0 + 1 + lease.requeue_ms).requeued).toContain(mine);
});

const routing = () => {
  const db = memoryDb();
  const alice = createIdentity(db, T0, "human", "alice");
  const bob = createIdentity(db, T0, "human", "bob");
  const pool = enroll(db, T0, newPool(db, T0, "gpu", "alice", { max: 2 }), "box-1").agentId;
  const r = { db, alice, bob, a1: createIdentity(db, T0, "agent", "alice-1", alice), b1: createIdentity(db, T0, "agent", "bob-1", bob), pool };
  const routed = (labels: string[] | null, over: Partial<Proposal> = {}) => {
    const id = propose(db, T0, alice, { repo: "acme/web", title: `t ${labels}`, labels: labels ?? [], ...over }).task.id;
    if (labels === null) db.run("UPDATE tasks SET labels = NULL WHERE id = ?", [id]);
    return id;
  };
  const relabel = (id: number, labels: string[] | null) => db.run("UPDATE tasks SET labels = ? WHERE id = ?", [labels && JSON.stringify(labels), id]);
  const sql = (fragment: string, id: number, w: { name: string | null; pool: string | null }) => !!db.query<{ ok: number }, [number, string | null, string | null]>(`SELECT ${fragment} AS ok FROM tasks t WHERE t.id = ?1`).get(id, w.name, w.pool)!.ok;
  // Whether `actor`'s worker claim may take task `id`, asserting that ROUTED and ROUTED_HERE agree with their TS twins.
  const open = (id: number, actor: number) => {
    const w = whoIs(db, actor)!;
    const route = routeOf(db, findTask(db, `T-${id}`)!);
    const ts = routedTo(route, w);
    expect(sql(ROUTED("?2", "?3"), id, w)).toBe(ts);
    expect(sql(ROUTED_HERE("?2", "?3"), id, w)).toBe(routedHere(route, w));
    return ts;
  };
  const who = (id: number) => [r.a1, r.b1, r.pool].map((a) => open(id, a));
  // Whether task `id` is routed to each of alice-1, bob-1 and the pool instance, as a routed-only runner takes it.
  const here = (id: number) => [r.a1, r.b1, r.pool].map((a) => (open(id, a), routedHere(routeOf(db, findTask(db, `T-${id}`)!), whoIs(db, a)!)));
  return { ...r, routed, relabel, open, who, here };
};

test("runner: labels route a task to agents outside pools and to pools, in any case and trimmed; ROUTED and routedTo agree", () => {
  const { routed, who } = routing();
  expect(who(routed(["runner:bob-1"]))).toEqual([false, true, false]);
  expect(who(routed([" Runner: GPU "]))).toEqual([false, false, true]);
  expect(who(routed(["runner:alice-1", "RUNNER:Bob-1"]))).toEqual([true, true, false]);
  expect(who(routed(["runner:"]))).toEqual([false, false, false]);
  expect(who(routed(["runner:box-1"]))).toEqual([false, false, false]);
  expect(who(routed(["runner:nobody", "agent"]))).toEqual([false, false, false]);
  expect(who(routed(["agent", "runners:bob-1"]))).toEqual([true, true, true]);
  expect(who(routed(null))).toEqual([true, true, true]);
});

test("routedOnly: a worker's claimNext takes only tasks routed to it or its pool, never unrouted work or an intake run; ROUTED_HERE and routedHere agree", () => {
  const { db, alice, routed, here } = routing();
  expect(here(routed(["runner:bob-1"]))).toEqual([false, true, false]);
  expect(here(routed([" Runner: GPU "]))).toEqual([false, false, true]);
  expect(here(routed(["runner:"]))).toEqual([false, false, false]);
  expect(here(routed(["agent"]))).toEqual([false, false, false]);
  expect(here(routed(null))).toEqual([false, false, false]);
  const db2 = memoryDb();
  const owner = createIdentity(db2, T0, "human", "alice");
  const runner = createIdentity(db2, T0, "agent", "alice-1", owner);
  const plain = propose(db2, T0, owner, { repo: "acme/web", title: "plain", priority: 1 }).task.id;
  const judge = propose(db2, T0, owner, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1", priority: 1 }).task.id;
  const mine = propose(db2, T0, owner, { repo: "acme/web", title: "mine", labels: ["Runner:Alice-1"], priority: 5 }).task.id;
  const only = { repos: ["*"], intake: true, routedOnly: true };
  expect(claimNext(db2, T0, runner, only)!.task.id).toBe(mine);
  expect(claimNext(db2, T0, runner, only)).toBeUndefined();
  expect([state(db2, plain), state(db2, judge)]).toEqual(["open", "open"]);
  expect(claimNext(db2, T0, runner, { repos: ["*"], intake: true })!.task.id).toBe(plain);
  const laptop = createIdentity(db2, T0, "agent", "alice-laptop", owner);
  const reserved = propose(db2, T0, owner, { repo: "acme/web", title: "reserved", reservedFor: owner }).task.id;
  expect(claimNext(db2, T0, laptop, { repos: ["*"], reservedOnly: true, routedOnly: true })!.task.id).toBe(reserved);
  const open = propose(db2, T0, owner, { repo: "acme/web", title: "open" }).task.id;
  expect(claimNext(db2, T0, owner, { repos: ["*"], routedOnly: true })!.task.id).toBe(open);
  const child = propose(db, T0, alice, { repo: "acme/web", title: "child", parentId: routed(["runner:alice-1"]) }).task.id;
  expect(here(child)).toEqual([true, false, false]);
});

// alice owns alice-1 and the node alice-box; github 101 is alice (owner), 202 is nobody, 303 carol (other), 404 bob (allowlisted).
function authors() {
  const db = memoryDb();
  const [alice, bob, carol] = ["alice", "bob", "carol"].map((n) => createIdentity(db, T0, "human", n));
  const a1 = createIdentity(db, T0, "agent", "alice-1", alice!);
  const b1 = createIdentity(db, T0, "agent", "bob-1", bob!);
  const box = createIdentity(db, T0, "node", "alice-box", alice!);
  const adapter = createIdentity(db, T0, "adapter", "github");
  linkExternal(db, T0, alice!, alice!, "github", "101", "owner");
  linkExternal(db, T0, carol!, carol!, "github", "303", "other");
  linkExternal(db, T0, bob!, bob!, "github", "404", "allowlisted");
  let n = 0;
  const ticket = (by: number, author: string | null, p: Partial<Proposal> = {}, tracker = "github") => {
    const id = propose(db, T0, by, { repo: "acme/web", title: `t${++n}`, refs: [{ system: tracker, externalId: `acme/web#${n}`, kind: "ticket" }], ...p }).task.id;
    if (author) db.run("UPDATE tasks SET author_tracker = ?, author_id = ? WHERE id = ?", [tracker, author, id]);
    return id;
  };
  const plain = (by: number, p: Partial<Proposal> = {}) => propose(db, T0, by, { repo: "acme/web", title: `p${++n}`, ...p }).task.id;
  const human = (id: number) => authorOf(db, findTask(db, `T-${id}`)!).human;
  const sql = () => db.query<{ id: number; h: number | null }, []>(`SELECT t.id, ${AUTHOR} AS h FROM tasks t ORDER BY t.id`).all();
  const twin = () => sql().map(({ id }) => ({ id, h: human(id) }));
  const fromOwner = (actor: number, id: number) => refusal(() => claim(db, T0, actor, id, { fromOwner: true }));
  return { db, alice: alice!, bob: bob!, carol: carol!, a1, b1, box, adapter, ticket, plain, human, sql, twin, fromOwner };
}

test("from owner: a runner takes its owner's tickets only, by the ticket's creator linked as owner or allowlisted, refusing the rest 409 not_owner; AUTHOR and authorOf agree", () => {
  const { db, alice, bob, a1, b1, box, adapter, ticket, plain, human, sql, twin, fromOwner } = authors();
  const own = ticket(adapter, "101");
  const unlinked = ticket(adapter, "202");
  const other = ticket(adapter, "303");
  const bobs = ticket(adapter, "404");
  const none = ticket(adapter, null);
  const hubOnly = plain(a1);
  const byHuman = plain(alice);
  const proposed = ticket(a1, "202");
  const linked = plain(box);
  linkRef(db, T0, box, linked, { system: "github", externalId: "acme/web#99", kind: "ticket" });
  const unlinkedLater = plain(box);
  expect([own, unlinked, other, bobs, none, hubOnly, byHuman, proposed, linked, unlinkedLater].map(human)).toEqual([alice, null, null, bob, null, alice, alice, null, null, alice]);
  expect(sql()).toEqual(twin());
  expect(authorOf(db, findTask(db, `T-${unlinked}`)!)).toEqual({ human: null, ticket: { tracker: "github", id: "202" } });
  expect(authorOf(db, findTask(db, `T-${none}`)!)).toEqual({ human: null, ticket: null });
  expect(authorOf(db, findTask(db, `T-${hubOnly}`)!)).toEqual({ human: alice });
  expect(() => claim(db, T0, b1, own, { fromOwner: true })).toThrow(`T-${own}: bob-1 takes only bob's tickets (runner.accept.from); this one is alice's`);
  expect(fromOwner(a1, own)).toBe("accepted");
  expect(fromOwner(a1, hubOnly)).toBe("accepted");
  for (const id of [unlinked, other, bobs, none, proposed, linked]) expect([id, fromOwner(a1, id)]).toEqual([id, "409 not_owner"]);
  expect(() => claim(db, T0, b1, unlinked, { fromOwner: true })).toThrow(`T-${unlinked}: bob-1 takes only bob's tickets (runner.accept.from); its author github:202 is not linked as owner or allowlisted (hub link)`);
  expect(() => claim(db, T0, a1, none, { fromOwner: true })).toThrow("its ticket names no author");
  expect(fromOwner(b1, bobs)).toBe("accepted");
  expect(fromOwner(b1, unlinked)).toBe("409 not_owner");
  expect(refusal(() => claim(db, T0, b1, unlinked))).toBe("accepted");
  expect(fromOwner(alice, other)).toBe("accepted");
});

test("from owner: a ticket counts only when an adapter or its creator's own identities filed the task; another human's proposal or link, an adapter's ticketless task or a missing creator is nobody's", () => {
  const { db, alice, bob, a1, b1, box, adapter, ticket, plain, human, sql, twin, fromOwner } = authors();
  const byAlice = ticket(alice, "101");
  const byAgent = ticket(a1, "101");
  const byNode = ticket(box, "101");
  const linkedByNode = plain(box);
  linkRef(db, T0, box, linkedByNode, { system: "github", externalId: "acme/web#90", kind: "ticket" });
  const byBob = ticket(bob, "101");
  const byBobsAgent = ticket(b1, "101");
  const linkedByBob = plain(b1);
  linkRef(db, T0, b1, linkedByBob, { system: "github", externalId: "acme/web#91", kind: "ticket" });
  db.run("UPDATE tasks SET author_tracker = 'github', author_id = '101' WHERE id IN (?, ?)", [linkedByNode, linkedByBob]);
  const judge = propose(db, T0, adapter, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" }).task.id;
  const orphan = ticket(adapter, "101");
  db.run("UPDATE tasks SET created_by = NULL WHERE id = ?", [orphan]);
  const withPr = plain(a1);
  linkRef(db, T0, a1, withPr, { system: "github", externalId: "acme/web#pr-7", kind: "pr" });
  const otherTracker = ticket(adapter, "101", {}, "clickup");
  linkExternal(db, T0, alice, alice, "jira", "557058:F00D-cafe", "owner");
  const jira = ticket(adapter, userKey("jira", "557058:f00d-CAFE"), {}, "jira");
  const plugin = ticket(adapter, "Acct:Bob", {}, "files");
  linkExternal(db, T0, bob, bob, "files", "Acct:Bob", "allowlisted");
  const all = [byAlice, byAgent, byNode, linkedByNode, byBob, byBobsAgent, linkedByBob, judge, orphan, withPr, otherTracker, jira, plugin];
  expect(all.map(human)).toEqual([alice, alice, alice, alice, null, null, null, null, null, alice, null, alice, bob]);
  expect(sql()).toEqual(twin());
  expect(authorOf(db, findTask(db, `T-${byBob}`)!)).toEqual({ human: null, ticket: { tracker: "github", id: "101" }, filer: bob });
  expect(authorOf(db, findTask(db, `T-${orphan}`)!)).toEqual({ human: null, ticket: { tracker: "github", id: "101" }, filer: null });
  expect(authorOf(db, findTask(db, `T-${judge}`)!)).toEqual({ human: null });
  expect(() => claim(db, T0, a1, byBobsAgent, { fromOwner: true })).toThrow(`T-${byBobsAgent}: alice-1 takes only alice's tickets (runner.accept.from); bob filed this one, not its ticket's author github:101`);
  expect(() => claim(db, T0, a1, orphan, { fromOwner: true })).toThrow("nobody filed this one, not its ticket's author github:101");
  expect(() => claim(db, T0, a1, otherTracker, { fromOwner: true })).toThrow("its author clickup:101 is not linked as owner or allowlisted (hub link)");
  for (const id of [byBob, byBobsAgent, linkedByBob, orphan, otherTracker]) expect([id, fromOwner(a1, id)]).toEqual([id, "409 not_owner"]);
  for (const id of [byAlice, byAgent, byNode, linkedByNode, withPr, jira]) expect([id, fromOwner(a1, id)]).toEqual([id, "accepted"]);
  expect(fromOwner(b1, plugin)).toBe("accepted");
  expect(refusal(() => claim(db, T0, b1, byBob))).toBe("accepted");
});

test("from owner: children resolve through their parent, whoever proposed them and whatever their own ticket says", () => {
  const { db, alice, bob, a1, b1, adapter, ticket, plain, human, sql, twin, fromOwner } = authors();
  const parent = ticket(adapter, "101", { kind: PLANNER });
  const session = plain(b1, { parentId: parent });
  const planned = plain(a1, { parentId: parent });
  const foreign = ticket(adapter, "404", { kind: PLANNER });
  const underBob = plain(a1, { parentId: foreign });
  const ownTicket = ticket(adapter, "101", { parentId: foreign });
  expect([session, planned, underBob, ownTicket].map(human)).toEqual([alice, alice, bob, bob]);
  expect(authorOf(db, findTask(db, `T-${ownTicket}`)!)).toEqual({ human: bob, ticket: { tracker: "github", id: "404" }, via: foreign });
  expect(sql()).toEqual(twin());
  expect(fromOwner(a1, session)).toBe("accepted");
  expect(fromOwner(a1, planned)).toBe("accepted");
  expect(() => claim(db, T0, a1, ownTicket, { fromOwner: true })).toThrow(`this one is bob's (through T-${foreign})`);
  expect(fromOwner(a1, underBob)).toBe("409 not_owner");
});

test("from owner: claimNext leaves out foreign tasks ahead in the queue and intake runs, and a later hub link applies at the next claim", () => {
  const { db, alice, a1, adapter, ticket, fromOwner } = authors();
  const unlinked = ticket(adapter, "202", { priority: 1 });
  const bobs = ticket(adapter, "404", { priority: 1 });
  const judge = propose(db, T0, adapter, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1", priority: 1 }).task.id;
  const own = ticket(adapter, "101", { priority: 3 });
  const api = ticket(adapter, "404", { repo: "acme/api", priority: 1 });
  const tried: string[] = [];
  const o = { repos: ["*"], intake: true, fromOwner: true, pace: (repo: string) => (tried.push(repo), {}) };
  expect(claimNext(db, T0, a1, o)!.task.id).toBe(own);
  expect(claimNext(db, T0, a1, o)).toBeUndefined();
  expect(tried).toEqual(["acme/web"]);
  expect([state(db, unlinked), state(db, bobs), state(db, judge)]).toEqual(["open", "open", "open"]);
  linkExternal(db, T0 + 1, alice, alice, "github", "202", "allowlisted");
  expect(claimNext(db, T0 + 1, a1, o)!.task.id).toBe(unlinked);
  expect(fromOwner(a1, bobs)).toBe("409 not_owner");
  expect(claimNext(db, T0 + 1, a1, { repos: ["*"], intake: true })!.task.id).toBe(bobs);
  const laptop = createIdentity(db, T0, "agent", "alice-laptop", alice);
  const reserved = ticket(adapter, "202", { reservedFor: alice });
  db.run("DELETE FROM external_identities WHERE external_user_id = '202'");
  expect(claimNext(db, T0 + 2, laptop, { repos: ["*"], reservedOnly: true, fromOwner: true })!.task.id).toBe(reserved);
  expect(claimNext(db, T0 + 2, alice, { repos: ["*"], fromOwner: true })!.task.id).toBe(api);
});

test("a routed task: another worker skips it in claimNext and is refused 409 routed, a task behind it is still granted, and its label removed unroutes it", () => {
  const { db, a1, b1, pool, routed, relabel } = routing();
  const first = routed(["runner:bob-1"], { priority: 1 });
  const next = routed(["agent"], { priority: 2 });
  expect(claimNext(db, T0, a1, { repos: ["*"] })!.task.id).toBe(next);
  expect(refusal(() => claim(db, T0, a1, first))).toBe("409 routed");
  expect(() => claim(db, T0, pool, first)).toThrow(`T-${first} is routed to bob-1`);
  expect(claimNext(db, T0, pool, { repos: ["*"] })).toBeUndefined();
  const later = routed(["runner:bob-1"]);
  relabel(later, ["agent"]);
  expect(claimNext(db, T0, pool, { repos: ["*"] })!.task.id).toBe(later);
  expect(claimNext(db, T0, b1, { repos: ["*"] })!.task.id).toBe(first);
});

test("routing binds worker claims only: reserved stays reserved, scopes still apply, and human and interactive claims keep their rules", () => {
  const { db, alice, a1, b1, routed } = routing();
  const reserved = routed(["runner:bob-1"], { reservedFor: alice });
  expect(refusal(() => claim(db, T0, b1, reserved))).toBe("409 reserved");
  const laptop = createIdentity(db, T0, "agent", "alice-laptop", alice);
  expect(refusal(() => claim(db, T0, laptop, reserved, { reservedOnly: true }))).toBe("accepted");
  const pulled = routed(["runner:bob-1"], { reservedFor: alice });
  expect(claimNext(db, T0, laptop, { repos: ["*"], reservedOnly: true })!.task.id).toBe(pulled);
  const human = routed(["runner:bob-1"]);
  expect(claimNext(db, T0, alice, { repos: ["*"] })!.task.id).toBe(human);
  const scoped = routed(["runner:bob-1"]);
  expect(claimNext(db, T0, b1, { repos: ["*"], labels: ["gpu"] })).toBeUndefined();
  expect(claimNext(db, T0, b1, { repos: ["*"], kinds: ["bug"] })).toBeUndefined();
  expect(refusal(() => claim(db, T0, alice, scoped))).toBe("accepted");
  expect(refusal(() => claim(db, T0, a1, routed(["runner:bob-1"])))).toBe("409 routed");
});

test("a requeued task and a feedback round stay routed", () => {
  const { db, a1, b1, routed } = routing();
  const id = routed(["runner:bob-1"]);
  const c = claim(db, T0, b1, id);
  release(db, T0 + 1, b1, { taskId: id, ...c, reason: "window open" });
  expect(state(db, id)).toBe("open");
  expect(refusal(() => claim(db, T0 + 2, a1, id))).toBe("409 routed");
  const again = claim(db, T0 + 2, b1, id);
  report(db, T0 + 3, b1, { taskId: id, ...again, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  db.run("UPDATE tasks SET state = 'open', feedback = 'fix the test' WHERE id = ?", [id]);
  expect(claimNext(db, T0 + 4, a1, { repos: ["*"] })).toBeUndefined();
  expect(claimNext(db, T0 + 4, b1, { repos: ["*"] })!.task).toMatchObject({ id, feedback: "fix the test" });
});

test("a child with no runner: label of its own follows its parent's route; its own runner: label wins, even one naming nobody; nothing is copied", () => {
  const { db, a1, b1, routed, relabel, open, who } = routing();
  const planner = routed(["runner:bob-1"], { kind: PLANNER });
  const plannerChild = routed([], { parentId: planner });
  expect(who(plannerChild)).toEqual([false, true, false]);
  expect(findTask(db, `T-${plannerChild}`)!.labels).toBe("[]");
  expect(() => claim(db, T0, a1, plannerChild)).toThrow(`T-${plannerChild} is routed to bob-1 through T-${planner}`);
  const parent = routed(["runner:bob-1"]);
  const sessionChild = routed(null, { parentId: parent });
  expect(who(sessionChild)).toEqual([false, true, false]);
  relabel(sessionChild, ["agent"]);
  expect(who(sessionChild)).toEqual([false, true, false]);
  relabel(sessionChild, ["agent", "bug"]);
  expect(who(sessionChild)).toEqual([false, true, false]);
  relabel(sessionChild, ["runner:alice-1"]);
  expect(who(sessionChild)).toEqual([true, false, false]);
  relabel(sessionChild, ["runner:"]);
  expect(who(sessionChild)).toEqual([false, false, false]);
  relabel(sessionChild, []);
  const held = routed([], { parentId: parent });
  claim(db, T0, b1, held);
  relabel(parent, ["runner:alice-1"]);
  expect(who(sessionChild)).toEqual([true, false, false]);
  expect(claimNext(db, T0, b1, { repos: ["*"], skip: [planner, plannerChild] })).toBeUndefined();
  expect(state(db, held)).toBe("claimed");
  expect(open(held, b1)).toBe(false);
  relabel(parent, ["agent"]);
  expect(who(sessionChild)).toEqual([true, true, true]);
});

test("a silent claim requeues on time though its token was last used while the clock ran ahead, and one still used does not", () => {
  for (const [used, after] of [[T0 + 2 * 3_600_000, "requeued"], [T0 + LEASE + ORPHAN_GRACE, "orphaned"]] as const) {
    const { db, owner, agent } = hub();
    const id = task(db, owner);
    const token = issue(db, T0, agent, SESSION_LIFE).id;
    const c = claim(db, T0, agent, id, { tokenId: token });
    report(db, T0, agent, { taskId: id, attemptId: c.attemptId, fence: c.fence, outcome: "working" });
    db.run("UPDATE tokens SET last_used_at = ? WHERE id = ?", [used, token]);
    expect(sweep(db, T0 + LEASE).orphaned).toEqual([id]);
    sweep(db, T0 + LEASE + ORPHAN_GRACE - 1);
    expect(state(db, id)).toBe("orphaned");
    sweep(db, T0 + LEASE + ORPHAN_GRACE);
    expect(state(db, id)).toBe(after);
  }
});

test("runs asks the store as often for many tasks as for one", () => {
  const { db, owner, agent } = hub();
  let asked = 0;
  const counted = new Proxy(db, { get: (d, k) => (k === "query" ? (sql: string) => (asked++, d.query(sql)) : Reflect.get(d, k)) });
  const count = () => ((asked = 0), [runs(counted, 0, ["*"]).length, asked]);
  const finish = (n: number) => {
    const id = task(db, owner, `t${n}`);
    const c = claim(db, T0, agent, id);
    report(db, T0 + 1, agent, { taskId: id, attemptId: c.attemptId, fence: c.fence, outcome: "failed" });
  };
  finish(0);
  const [one, queries] = count();
  for (const n of [1, 2, 3, 4]) finish(n);
  expect([one, count()]).toEqual([1, [5, queries!]]);
});
