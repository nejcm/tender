import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { enroll, newPool } from "../src/hub/pools";
import { propose } from "../src/hub/tasks";

const T0 = Date.UTC(2026, 0, 5, 10, 0, 0);
const HOUR = 3_600_000;
const PR = "https://github.com/acme/web/pull/1";
const parked = { code: "run_file.invalid", data: { file: "parked" } };

const setup = () => {
  let clock = T0;
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "w1")).token;
  const scoped = join(db, T0, newAgent(db, T0, "w2", undefined, { repos: ["acme/web"] })).token;
  propose(db, T0, 1, { repo: "acme/web", title: "Fix 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const api = hub(db, () => clock, [], () => {});
  const call = async (token: string, url: string, body: object) => {
    // Two seconds a call keeps a test under the per-minute write cap and inside one hour.
    clock += 2_000;
    const res = await api.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const warn = (body: object, token = agent) => call(token, "/v1/events", { kind: "warning", repo: "acme/web", ticket: "gh-1", data: parked, ...body });
  const claim = async () => {
    const { attempt_id, fence } = (await call(agent, "/v1/tasks/T-1/claim", {})).body as { attempt_id: number; fence: number };
    return { attempt_id, fence };
  };
  const rows = () =>
    db
      .query<{ ticket: string; data: string; once: string; host: string; subject_id: number | null }, []>("SELECT ticket, data, once, host, subject_id FROM events WHERE kind = 'warning' ORDER BY id")
      .all()
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
  return { db, agent, scoped, call, warn, claim, rows, step: (ms: number) => (clock += ms) };
};

test("a live claim stores one row per attempt and value across repeats, bound to T-<n> and its attempt; a second attempt stores a second", async () => {
  const h = setup();
  const first = await h.claim();
  for (let i = 0; i < 5; i++) expect((await h.warn({ task: "T-1" })).status).toBe(200);
  await h.warn({ task: "T-1", data: { code: "run_file.invalid", data: { file: "type" } } });
  expect(h.rows()).toEqual([
    { ticket: "T-1", data: { ...parked, attempt_id: first.attempt_id }, once: `run_file.invalid:{"file":"parked"}:a${first.attempt_id}`, host: "w1", subject_id: 1 },
    { ticket: "T-1", data: { code: "run_file.invalid", data: { file: "type" }, attempt_id: first.attempt_id }, once: `run_file.invalid:{"file":"type"}:a${first.attempt_id}`, host: "w1", subject_id: 1 },
  ]);

  expect((await h.call(h.agent, "/v1/tasks/T-1/release", { ...first, reason: "test" })).status).toBe(200);
  const second = await h.claim();
  expect(second.attempt_id).not.toBe(first.attempt_id);
  await h.warn({ task: "T-1" });
  await h.warn({ task: "T-1" });
  expect(h.rows().map((r) => r.data.attempt_id)).toEqual([first.attempt_id, first.attempt_id, second.attempt_id]);
});

test("every value of a code, sent many times, stores at most the code's enum product per attempt", async () => {
  const h = setup();
  await h.claim();
  for (let i = 0; i < 10; i++) for (const file of ["parked", "type", "phase-times"]) await h.warn({ task: "T-1", data: { code: "run_file.invalid", data: { file } } });
  expect(h.rows()).toHaveLength(3);
});

test("a task blocked awaiting its holder's answer still binds", async () => {
  const h = setup();
  const held = await h.claim();
  await h.call(h.agent, "/v1/tasks/T-1/report", { ...held, outcome: "working" });
  expect((await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", ...held })).status).toBe(200);
  await h.warn({ task: "T-1" });
  expect(h.rows().map((r) => [r.ticket, r.data.attempt_id])).toEqual([["T-1", held.attempt_id]]);
});

test("a task the caller once held, now in review, done, canceled or orphaned, stores an unbound row with no attempt", async () => {
  const h = setup();
  const held = await h.claim();
  expect((await h.call(h.agent, "/v1/tasks/T-1/report", { ...held, outcome: "in_review", pr: PR })).status).toBe(200);
  const states = ["in_review", "done", "canceled", "orphaned"];
  for (const state of states) {
    h.db.run("UPDATE tasks SET state = ? WHERE id = 1", [state]);
    expect(h.db.query<{ claimed_by: number; attempt_id: number }, []>("SELECT claimed_by, attempt_id FROM tasks WHERE id = 1").get()).toEqual({ claimed_by: 2, attempt_id: held.attempt_id });
    await h.warn({ task: "T-1", attempt_id: held.attempt_id });
    h.step(HOUR);
  }
  expect(h.rows().map((r) => [r.ticket, r.data.attempt_id, r.subject_id])).toEqual(states.map(() => ["-", null, null]));
});

test("50 posts differing only in ticket store one row bound and one per identity and hour unbound", async () => {
  const h = setup();
  await h.claim();
  for (let i = 0; i < 50; i++) await h.warn({ task: "T-1", ticket: `forged-${i}` });
  expect(h.rows()).toHaveLength(1);

  for (let i = 0; i < 50; i++) await h.warn({ ticket: `forged-${i}` });
  expect(h.rows().filter((r) => r.ticket === "-")).toEqual([{ ticket: "-", data: { ...parked, attempt_id: null }, once: `run_file.invalid:{"file":"parked"}:i2:h2026-01-05T10`, host: "w1", subject_id: null }]);
  h.step(HOUR);
  for (let i = 0; i < 5; i++) await h.warn({ ticket: `forged-${i}`, task: "T-99" });
  expect(h.rows().map((r) => r.once.split(":").at(-1))).toEqual(["a1", "h2026-01-05T10", "h2026-01-05T11"]);
});

test("a live T-1 binds only for its holder and in its own repo, and a blocked task only while awaiting its attempt's question", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/api", title: "Fix 2", refs: [{ system: "github", externalId: "acme/api#2", kind: "ticket" }] });
  await h.claim();
  await h.warn({ task: "T-1" }, h.scoped);
  await h.warn({ task: "T-1", repo: "acme/api" });
  h.db.run("UPDATE tasks SET state = 'blocked', block_cause = 'awaiting_human' WHERE id = 1");
  h.step(HOUR);
  await h.warn({ task: "T-1" });
  expect(h.rows().map((r) => [r.ticket, r.data.attempt_id, r.host])).toEqual([
    ["-", null, "w2"],
    ["-", null, "w1"],
    ["-", null, "w1"],
  ]);
});

test("agents of different owners with the same name each keep their own unbound row", async () => {
  const h = setup();
  ownerToken(h.db, T0, "ana");
  // Runner names are unique hub-wide, so the other w1 is a pool instance.
  const other = enroll(h.db, T0, newPool(h.db, T0, "ana-pool", "ana", { max: 1 }), "w1").token;
  await h.warn({});
  await h.warn({}, other);
  expect(h.rows().map((r) => r.host)).toEqual(["w1", "w1"]);
});

test("payload once, attempt_id and fence change nothing", async () => {
  const h = setup();
  const held = await h.claim();
  await h.warn({ task: "T-1", once: "mine", attempt_id: held.attempt_id + 7, fence: 99 });
  await h.warn({ task: "T-1", once: "other" });
  await h.warn({ once: "mine", attempt_id: held.attempt_id });
  expect(h.rows().map((r) => [r.once, r.data.attempt_id])).toEqual([
    [`run_file.invalid:{"file":"parked"}:a${held.attempt_id}`, held.attempt_id],
    [`run_file.invalid:{"file":"parked"}:i2:h2026-01-05T10`, null],
  ]);
});

test("a repo outside the token is 403, a repo with no tasks on the hub is 400, invalid data is 400, and a session token is 403", async () => {
  const h = setup();
  const outside = await h.warn({ repo: "acme/api" }, h.scoped);
  expect([outside.status, outside.body.error]).toEqual([403, "scope_denied"]);
  const unknown = await h.warn({ repo: "acme/none" });
  expect([unknown.status, unknown.body.error]).toEqual([400, "bad_request"]);
  for (const data of [undefined, { code: "nope", data: {} }, { code: "__proto__", data: {} }, { ...parked, note: "free text" }, { code: "run_file.invalid", data: { file: "parked", path: "/x" } }, { code: "run_file.invalid", data: { file: "other" } }]) {
    const res = await h.call(h.agent, "/v1/events", { kind: "warning", repo: "acme/web", ticket: "gh-1", data });
    expect([res.status, res.body.error], JSON.stringify(data)).toEqual([400, "bad_request"]);
  }

  const held = await h.claim();
  const session = (await h.call(h.agent, "/v1/tasks/T-1/session-token", held)).body.token as string;
  const denied = await h.warn({ task: "T-1" }, session);
  expect([denied.status, denied.body.error]).toEqual([403, "scope_denied"]);
  expect(h.rows()).toEqual([]);
});
