import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, openHubDb } from "../src/db";
import { hub as api } from "../src/hub/api";
import { createIdentity, HubError, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { trackerWrite } from "../src/hub/outbox";
import { runs } from "../src/hub/runs";
import { cancel, claim, claimNext, DUPLICATE_TITLE, exited, findTask, heartbeat, LEASE, linkRef, MAX_ORPHANED, park, propose, release, renew, reopen, report, sweep, unpark } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof HubError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "accepted";
};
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
        expect(sweep(db, T0 + LEASE).orphaned).toEqual(ids);
        expect(sweep(db, T0 + 3 * LEASE).requeued).toEqual(ids);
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
  expect(refusal(() => renew(db, T0 + 2 + LEASE, other, { taskId: id, ...second }))).toBe("409 fence_stale");
  expect(refusal(() => renew(db, T0, other, { taskId: 99, attemptId: 1, fence: 1 }))).toBe("404 not_found");
  expect(snapshot(db)).toEqual(before);

  expect(renew(db, T0 + 3, other, { taskId: id, ...second })).toBe(T0 + 3 + LEASE);
  release(db, T0 + 4, other, { taskId: id, ...second, reason: "gave up" });
  expect(state(db, id)).toBe("open");
  const after = snapshot(db);
  for (const w of writes({ taskId: id, attemptId: second.attemptId, fence: second.fence }, other)) expect(refusal(w)).toBe("409 fence_stale");
  expect(snapshot(db)).toEqual(after);
});

test("an expired lease orphans the task; it is requeued only by proof of exit or 2·L without a heartbeat, with a higher fence", () => {
  const { db, owner, agent, other } = hub();
  const id = task(db, owner);
  const first = claim(db, T0, agent, id);
  expect(sweep(db, T0 + LEASE - 1)).toEqual({ orphaned: [], requeued: [], blocked: [] });
  expect(sweep(db, T0 + LEASE)).toEqual({ orphaned: [id], requeued: [], blocked: [] });
  expect(state(db, id)).toBe("orphaned");
  expect(refusal(() => claim(db, T0 + LEASE, other, id))).toBe("409 not_claimable");
  expect(sweep(db, T0 + 3 * LEASE - 1)).toEqual({ orphaned: [], requeued: [], blocked: [] });
  expect(sweep(db, T0 + 3 * LEASE)).toEqual({ orphaned: [], requeued: [id], blocked: [] });
  const second = claim(db, T0 + 3 * LEASE, other, id);
  expect(second.fence).toBeGreaterThan(first.fence);
  expect(db.query("SELECT id, fence, ended_at, end_reason FROM attempts ORDER BY id").all()).toEqual([
    { id: first.attemptId, fence: 1, ended_at: T0 + 3 * LEASE, end_reason: "orphaned" },
    { id: second.attemptId, fence: 2, ended_at: null, end_reason: null },
  ]);

  const beating = task(db, owner, "Beat");
  const held = claim(db, T0, agent, beating);
  sweep(db, T0 + LEASE);
  heartbeat(db, T0 + 2 * LEASE, agent);
  expect(sweep(db, T0 + 3 * LEASE).requeued).toEqual([]);
  expect(sweep(db, T0 + 4 * LEASE - 1).requeued).toEqual([]);
  expect(sweep(db, T0 + 4 * LEASE).requeued).toEqual([beating]);
  expect(claim(db, T0 + 4 * LEASE, other, beating).fence).toBe(held.fence + 1);

  const dead = task(db, owner, "Dead");
  const live = claim(db, T0, agent, dead);
  exited(db, T0 + 1, agent, { taskId: dead, ...live });
  expect(claim(db, T0 + 2, other, dead).fence).toBe(live.fence + 1);
  expect(db.query("SELECT kind, json_extract(data, '$.cause') AS cause FROM events WHERE kind = 'task.requeued' ORDER BY id").all()).toEqual([
    { kind: "task.requeued", cause: "no_heartbeat" },
    { kind: "task.requeued", cause: "no_heartbeat" },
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
  report(db, T0, agent, { taskId: bad, ...claim(db, T0, agent, bad), outcome: "failed" });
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

test("a task is requeued once; its second orphaning blocks it and alerts the holder's owner, and a human's reopen resets the count", () => {
  expect(MAX_ORPHANED).toBe(2);
  const { db, owner, agent, other } = hub();
  const id = task(db, owner);
  const first = claim(db, T0, agent, id);
  exited(db, T0 + 1, agent, { taskId: id, ...first });
  claim(db, T0 + 2, other, id);
  expect(sweep(db, T0 + 2 + LEASE)).toEqual({ orphaned: [id], requeued: [], blocked: [] });
  expect(sweep(db, T0 + 2 + 3 * LEASE)).toEqual({ orphaned: [], requeued: [], blocked: [id] });
  expect([state(db, id), refusal(() => claim(db, T0 + 4 * LEASE, agent, id))]).toEqual(["blocked", "409 not_claimable"]);
  expect(db.query("SELECT kind, subject_type, subject_id, json_extract(data, '$.cause') AS cause, json_extract(data, '$.orphaned_by') AS orphaned_by FROM events WHERE kind IN ('task.blocked', 'alert.orphaned_twice') ORDER BY id").all()).toEqual([
    { kind: "task.blocked", subject_type: "task", subject_id: id, cause: "orphaned_twice", orphaned_by: "no_heartbeat" },
    { kind: "alert.orphaned_twice", subject_type: "identity", subject_id: owner, cause: "orphaned_twice", orphaned_by: "no_heartbeat" },
  ]);
  expect(refusal(() => reopen(db, T0 + 4 * LEASE, agent, id))).toBe("403 forbidden");
  reopen(db, T0 + 4 * LEASE, owner, id);
  expect(refusal(() => reopen(db, T0 + 4 * LEASE, owner, id))).toBe("409 not_blocked");
  const again = claim(db, T0 + 4 * LEASE, agent, id);
  exited(db, T0 + 4 * LEASE, agent, { taskId: id, ...again });
  expect([state(db, id), db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.requeued'").get()]).toEqual(["orphaned", { n: 2 }]);
});

test("after a restart, leases are read from the db and expire at the same instants", () => {
  const file = join(root, "tender.db");
  let db = openHubDb(file);
  const id = task(db, 1);
  const h = { taskId: id, ...claim(db, T0, 2, id) };
  renew(db, T0 + 60_000, 2, h);
  db.close();
  db = openHubDb(file);
  expect(sweep(db, T0 + 60_000 + LEASE - 1).orphaned).toEqual([]);
  expect(renew(db, T0 + 120_000, 2, h)).toBe(T0 + 120_000 + LEASE);
  db.close();
  db = openHubDb(file);
  expect(refusal(() => renew(db, T0 + 120_000 + LEASE, 2, h))).toBe("409 fence_stale");
  expect(sweep(db, T0 + 120_000 + LEASE)).toEqual({ orphaned: [id], requeued: [], blocked: [] });
  db.close();
  db = openHubDb(file);
  expect(sweep(db, T0 + 120_000 + 3 * LEASE)).toEqual({ orphaned: [], requeued: [id], blocked: [] });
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
  claim(db, T0, agent, claimed, false, { paths: ["src/feed/**"], mode: "shared" });
  expect(propose(db, T0, agent, { repo: "acme/web", title: "cache feed pages", paths: ["src/feed/x.ts"] }).duplicateOf).toEqual([claimed]);
  cancel(db, T0, owner, id);
  expect(propose(db, T0, agent, { repo: "acme/web", title: "Retry webhook delivery", paths: ["src/hub/**"] }).duplicateOf).toEqual([near.task.id]);
});

test("at its repo's cap of agent PRs in review, claim-next answers 204 for that repo and a claim there is refused until one closes", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  const h = api(db, () => T0, [], () => {}, undefined, undefined, (repo) => (repo === "acme/web" ? { maxInReview: 2 } : {}));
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
  trackerWrite(db, T0, agent, { taskId: first, attemptId: c.attemptId, fence: c.fence, op: "park" });
  exited(db, T0, agent, { taskId: first, attemptId: c.attemptId, fence: c.fence });
  expect(findTask(db, `T-${first}`)).toMatchObject({ state: "orphaned", requeue_ok: 1, paused: 1 });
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
  expect(refusal(() => claim(db, T0 + 2, other, b!, false, undefined, { staggerMs: 60_000 }))).toBe("accepted");
  const api0 = api(db, () => T0 + 3);
  const token = redeem(db, T0, newAgent(db, T0, "x")).token;
  const res = await api0.fetch(new Request(`http://hub/v1/claim-next`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": "k" }, body: "{}" }));
  expect(((await res.json()) as { grants: { task: { id: string; attempts: number } }[] }).grants[0]!.task).toMatchObject({ id: `T-${a}`, attempts: 1 });
  expect(runs(db, 0, ["*"]).map((r) => r.task)).toEqual([]);
  const w = claim(db, T0 + 4, agent, parent);
  report(db, T0 + 5, agent, { taskId: parent, ...w, outcome: "working" });
  expect(refusal(() => release(db, T0 + 6, agent, { taskId: parent, ...w, reason: "gave up" }))).toBe("409 not_releasable");
});
