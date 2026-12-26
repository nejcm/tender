import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { memoryDb, SCHEMA, tx, upgrade } from "../src/db";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { drain, hubMarker } from "../src/hub/outbox";
import { insert, type Row, storeV20 } from "./fixtures/store-v20";
import { fakeTracker, refusal, ticket } from "./helpers";
import { T0 } from "./lifecycle";

const migrate = (db: Database, schema = SCHEMA) => tx(db, () => upgrade(db, schema, "hub.db"));
const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const tables = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
const shape = (db: Database) => ({
  master: db.query<{ sql: string | null }, []>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all().map((r) => ({ ...r, sql: r.sql?.replace(/\s+/g, " ") })),
  columns: tables(db).map((t) => [t, db.query(`PRAGMA table_xinfo(${t})`).all()]),
});
const rows = (db: Database) => Object.fromEntries(tables(db).map((t) => [t, db.prepare<Record<string, unknown>, []>(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
const state = (db: Database) => ({ version: version(db), ...shape(db), rows: rows(db) });
const agent = (id: number, name: string, owner_id: number, over: Row = {}): Row => ({ id, kind: "agent", name, owner_id, created_at: T0, ...over });
const pool = (id: number, name: string, over: Row = {}): Row => ({ id, name, owner_id: 1, secret_hash: `p${id}`, scopes: "{}", max_instances: 1, created_at: T0, ...over });

const storeAt = (at: number) => {
  const db = storeV20();
  migrate(db, { ...SCHEMA, version: at, migrations: SCHEMA.migrations!.slice(0, at - SCHEMA.floor!) });
  return db;
};

test("the tender store has one migration for each version since its floor", () => {
  expect(SCHEMA.migrations!.length).toBe(SCHEMA.version - SCHEMA.floor!);
});

test.each([20, 21, 22, 23, 24, 25, 26, 27])("a store upgraded from schema %d has the schema of a new one", (from) => {
  const db = storeAt(from);
  expect(version(db)).toBe(from);
  expect(migrate(db)).toBe(from);
  expect(version(db)).toBe(SCHEMA.version);
  expect(shape(db)).toEqual(shape(memoryDb()));
});

test("an upgrade keeps every row of every table and leaves the new columns null", () => {
  const db = storeV20();
  const before = rows(db);
  expect(Object.entries(before).filter(([, r]) => !r.length)).toEqual([]);
  migrate(db);
  expect(rows(db)).toEqual({
    ...before,
    identities: before.identities!.map((r) => ({ ...r, accept: null })),
    tasks: before.tasks!.map(({ requeue_ok: _, ...r }) => ({ ...r, block_cause: null, author_tracker: null, author_id: null })),
    external_refs: before.external_refs!.map((r) => ({ ...r, completed: null })),
    intake_seen: before.intake_seen!.map((r) => ({ ...r, seq: 1 })),
    intake_runs: before.intake_runs!.map(({ pending_state: _, ...r }) => ({ ...r, next_state: null, unfiled: null })),
  });
});

test.each([20, 25])("from schema %d, an intake finding in every old state keeps its row, and a begun reopen becomes a recheck's", (from) => {
  const db = storeAt(from);
  db.run("DELETE FROM intake_seen");
  const states = ["filing", "open", "done", "reopening", "reopened", "closed", "canceled", "quarantined"];
  for (const s of states) insert(db, "intake_seen", { rule: "r", key: s, state: s, ticket_url: `u/${s}`, done_at: "d", facts: "{}" });
  const before = rows(db).intake_seen!;
  migrate(db);
  expect(rows(db).intake_seen).toEqual(before.map((r) => ({ ...r, seq: 1, state: r.state === "reopening" ? "rechecking" : r.state })));
});

test.each([20, 25])("from schema %d, an intake run's pending state is the rule's next state while a task holds the run, else an unfiled result", (from) => {
  const db = storeAt(from);
  db.run("DELETE FROM intake_runs");
  const run = { ran_at: "t", state: "old", filed: 1 };
  insert(db, "intake_runs", { ...run, rule: "repo", task_id: 1, pending_state: "bmV4dA==" });
  insert(db, "intake_runs", { ...run, rule: "repo waiting", task_id: 2 });
  insert(db, "intake_runs", { ...run, rule: "host:x", pending_state: '{"result":{}}' });
  insert(db, "intake_runs", { ...run, rule: "idle" });
  migrate(db);
  const kept = { ...run, error: null, task_id: null, next_state: null, unfiled: null };
  expect(rows(db).intake_runs).toEqual([
    { ...kept, rule: "repo", task_id: 1, next_state: "bmV4dA==" },
    { ...kept, rule: "repo waiting", task_id: 2 },
    { ...kept, rule: "host:x", unfiled: '{"result":{}}' },
    { ...kept, rule: "idle" },
  ]);
});

test.each([20, 25, 26])("from schema %d, a task in every old state keeps its row: a blocked one gains its cause, and a requeued orphan its own state", (from) => {
  const db = storeAt(from);
  db.run("DELETE FROM tasks");
  const cases: [state: string, blocks: (object | null)[], want: { state?: string; block_cause?: string }, over?: Row][] = [
    ...["open", "claimed", "working", "in_review", "verifying", "done", "failed", "canceled"].map((s): (typeof cases)[number] => [s, [], {}]),
    ["orphaned", [], {}],
    ["orphaned", [], { state: "requeued" }, { requeue_ok: 1 }],
    // Left by a cancel of a requeued orphan.
    ["canceled", [], {}, { requeue_ok: 1 }],
    ["working", [{ by: "hub", cause: "awaiting_human" }], {}],
    ...["awaiting_human", "scope", "retries_exhausted", "agent_model", "possible_duplicate", "pr_unmergeable"].map((c): (typeof cases)[number] => ["blocked", [{ by: "hub", cause: c }], { block_cause: c }]),
    ["blocked", [{ by: "tracker", seen: "taken" }], { block_cause: "tracker" }],
    ["blocked", [{ by: "tracker", seen: "open" }, { by: "hub", cause: "possible_duplicate" }], { block_cause: "possible_duplicate" }],
    ["blocked", [{ by: "hub", cause: "scope" }, { by: "tracker", seen: "taken" }], { block_cause: "tracker" }],
    ["blocked", [null], { block_cause: "tracker" }],
    ["blocked", [], { block_cause: "tracker" }],
  ];
  cases.forEach(([state, blocks, , over], i) => {
    const id = 100 + i;
    insert(db, "tasks", { id, repo_id: 1, title: `t${id}`, body: "b", kind: "task", state, parent_id: 1, dedupe_key: `k${id}`, claimed_by: 3, attempt_id: id, fence: i, lease_expires_at: T0, created_at: T0, updated_at: T0, paths: '["src/**"]', blocked: "blocked by #3", blocked_at: T0, feedback: "f", feedback_cursor: "{}", ...over });
    for (const data of blocks) insert(db, "events", { at: "t", host: "", repo: "", ticket: "", kind: "task.blocked", ...(data && { data: JSON.stringify(data) }), subject_type: "task", subject_id: id });
  });
  // Another subject's event of the same id is not the task's.
  insert(db, "events", { at: "t", host: "", repo: "", ticket: "", kind: "task.blocked", data: '{"cause":"scope"}', subject_type: "run", subject_id: 100 + cases.length - 1 });
  const before = rows(db);
  expect(before.tasks!.length).toBe(cases.length);
  migrate(db);
  const after = rows(db);
  expect(after.tasks).toEqual(before.tasks!.map(({ requeue_ok: _, ...r }, i) => ({ author_tracker: null, author_id: null, ...r, block_cause: null, ...cases[i]![2] })));
  for (const t of ["events", "attempts", "external_refs", "task_needs"]) expect(after[t]!.length).toBe(before[t]!.length);
});

test.each([20, 25, 27])("from schema %d, a tracker write in every old state keeps its row: a sent one says so, and one that may have landed keeps its first try", (from) => {
  const db = storeAt(from);
  db.run("DELETE FROM outbox");
  const cases: [old: Row, want?: Record<string, unknown>][] = [
    [{}],
    [{ attempts: 3, error: "HTTP 502" }],
    [{ op: "file", payload: '{"triage":true}' }],
    [{ attempts: 6, result: "", maybe_try: 2 }, { result: null }],
    // No release wrote these two: the first counted as maybe sent, the second as never sent.
    [{ attempts: 4, result: "" }, { result: null, maybe_try: 4 }],
    [{ attempts: 4, maybe_try: 2 }, { maybe_try: null }],
    [{ attempts: 2, result: "u/1", maybe_try: 1 }],
    [{ attempts: 1, done_at: T0 }, { outcome: "sent" }],
    [{ attempts: 1, done_at: T0, result: "u/2", maybe_try: 1 }, { outcome: "sent" }],
    [{ attempts: 1, done_at: T0, result: "u/3" }, { outcome: "sent" }],
    [{ attempts: 5, done_at: T0, result: "", maybe_try: 1, outcome: "unconfirmed" }, { result: null }],
    ...["superseded", "unsupported", "triaged", "skipped"].map((outcome): (typeof cases)[number] => [{ done_at: T0, outcome }]),
  ];
  cases.forEach(([old], i) => insert(db, "outbox", { adapter_id: "gh", task_id: 1, op: "phase", payload: "{}", idempotency_key: `k${i}`, next_try_at: T0, created_at: T0, ...old }));
  const before = rows(db).outbox!;
  migrate(db);
  expect(rows(db).outbox).toEqual(before.map((r, i) => ({ ...r, ...cases[i]![1] })));
  expect(db.query("SELECT id FROM outbox WHERE (done_at IS NULL) <> (outcome IS NULL)").all()).toEqual([]);
});

test("a finding that may have been filed before the upgrade is only looked up after it; one that was not is filed once", async () => {
  const db = storeAt(27);
  db.run("DELETE FROM outbox");
  const write = (key: string, over: Row) => insert(db, "outbox", { adapter_id: "gh", task_id: 1, op: "file", payload: JSON.stringify({ external_id: "acme/web#1", title: key, body: "" }), idempotency_key: key, next_try_at: T0, created_at: T0, ...over });
  write("maybe", { attempts: 1, result: "", maybe_try: 1 });
  write("unsent", { attempts: 2 });
  write("stored", { attempts: 1, result: "https://x/acme/web/issues/9", maybe_try: 1 });
  migrate(db);
  const f = fakeTracker({});
  const looked: string[] = [];
  f.tr.markerTickets = async (_t, m) => (looked.push(m), []);
  await drain(db, () => T0, () => ({ tracker: f.tr, ticket: ticket(1) }), () => {});
  expect(looked).toEqual([hubMarker(1, "maybe")]);
  expect(f.calls.filter((c) => c.startsWith("file ")).map((c) => c.split(" ")[2])).toEqual(["unsent"]);
  expect(db.query("SELECT outcome FROM outbox WHERE op = 'file' ORDER BY id").all()).toEqual([{ outcome: null }, { outcome: "sent" }, { outcome: "sent" }]);
});

test("a triage summary after the upgrade does not say a finding was filed when it was sent with no ref", async () => {
  const db = storeAt(27);
  db.run("DELETE FROM outbox");
  const write = (title: string, over: Row) => insert(db, "outbox", { adapter_id: "gh", task_id: 1, op: "file", payload: JSON.stringify({ external_id: "acme/web#1", title, body: "", batch: 9 }), idempotency_key: title, next_try_at: T0, created_at: T0, ...over });
  write("no ref", { attempts: 2, done_at: T0, result: "", maybe_try: 1 });
  write("stored", { attempts: 1, result: "https://x/acme/web/issues/9", maybe_try: 1 });
  migrate(db);
  await drain(db, () => T0, () => ({ tracker: fakeTracker({}).tr, ticket: ticket(1) }), () => {});
  const { body } = db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE idempotency_key = 'triage:T-9:summary'").get()!;
  expect(body.split("\n").slice(1)).toEqual(["- not filed (error): no ref", "- filed https://x/acme/web/issues/9: stored"]);
});

test("an upgraded store still marks a ticket's task unread once claimable again, and drops the round of a failed one", () => {
  const db = storeV20();
  migrate(db);
  const task = (id: number, over: Row) => insert(db, "tasks", { id, repo_id: 1, title: "t", body: "", kind: "task", created_at: T0, updated_at: T0, ...over });
  task(100, { state: "orphaned" });
  insert(db, "external_refs", { task_id: 100, system: "github", kind: "ticket", external_id: "acme/web#100", role: "origin", linked_at: T0 });
  db.run("UPDATE tasks SET state = 'requeued' WHERE id = 100");
  expect(db.query("SELECT blocked FROM tasks WHERE id = 100").get()).toEqual({ blocked: "blockers not read yet" });
  db.run("UPDATE tasks SET blocked = NULL WHERE id = 100");
  db.run("UPDATE tasks SET state = 'open' WHERE id = 100");
  expect(db.query("SELECT blocked FROM tasks WHERE id = 100").get()).toEqual({ blocked: null });
  task(101, { state: "working", feedback: "f" });
  db.run("UPDATE tasks SET state = 'failed' WHERE id = 101");
  expect(db.query("SELECT feedback FROM tasks WHERE id = 101").get()).toEqual({ feedback: null });
});

test("an upgraded store refuses a case-variant runner name and takes a task from proposal to review", async () => {
  const db = storeV20();
  migrate(db);
  expect(refusal(() => newAgent(db, T0, "mac", "ana"))).toBe("409 name_taken");
  const owner = ownerToken(db, T0, "nejc");
  const runner = join(db, T0, newAgent(db, T0, "box", "nejc")).token;
  const api = hub(db, () => T0, [], () => {});
  const call = async (token: string, method: string, path: string, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  expect(await call(owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "New" })).toMatchObject({ status: 200, body: { result: "created", task: { id: "T-3" } } });
  const claimed = await call(runner, "POST", "/v1/claim-next", { max: 2, accept: { from: "owner" } });
  expect(claimed).toMatchObject({ status: 200, body: { grants: [{ task: { id: "T-2" } }, { task: { id: "T-3" } }] } });
  expect(db.query("SELECT accept FROM identities WHERE name = 'box'").get()).toEqual({ accept: '{"from":"owner"}' });
  const { attempt_id, fence } = claimed.body.grants[1];
  expect((await call(runner, "POST", "/v1/tasks/T-3/report", { attempt_id, fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/8" })).status).toBe(200);
  const listed = await call(owner, "GET", "/v1/tasks");
  expect(listed.body.tasks.map((t: { id: string; state: string }) => [t.id, t.state])).toEqual([["T-1", "done"], ["T-2", "claimed"], ["T-3", "in_review"]]);
});

test.each<[string, [string, Row][], string[]]>([
  ["agents of two owners", [["identities", agent(5, "mac", 2)]], ["agent Mac (id 3)", "agent mac (id 5)"]],
  ["an agent and a live pool", [["pools", pool(3, "Mac")]], ["agent Mac (id 3)", "pool Mac (id 3)"]],
  ["two live pools", [["pools", pool(3, "cloud")]], ["pool Cloud (id 1)", "pool cloud (id 3)"]],
  ["two names at once", [["identities", agent(5, "mac", 2)], ["pools", pool(3, "cloud")]], ["Mac", "mac", "Cloud", "cloud"]],
])("runner names that clash refuse the upgrade and change nothing: %s", (_, added, named) => {
  const db = storeV20();
  for (const [table, row] of added) insert(db, table, row);
  const before = state(db);
  let message = "";
  try {
    migrate(db);
  } catch (e) {
    message = (e as Error).message;
  }
  for (const name of named) expect(message).toContain(name);
  expect(before.version).toBe(20);
  expect(state(db)).toEqual(before);
});

test("a revoked pool, a pool's instance and a human never clash with a runner's name", () => {
  const db = storeV20();
  insert(db, "pools", pool(3, "mac", { revoked_at: T0 }));
  insert(db, "identities", agent(5, "MAC", 1, { pool_id: 1 }));
  insert(db, "identities", { id: 6, kind: "human", name: "mac", created_at: T0 });
  expect(migrate(db)).toBe(20);
});

test("a step that fails undoes the steps before it", () => {
  const db = storeV20();
  const before = state(db);
  const fail = () => {
    throw new Error("boom");
  };
  expect(() => migrate(db, { ...SCHEMA, migrations: [...SCHEMA.migrations!.slice(0, 2), fail] })).toThrow("boom");
  expect(state(db)).toEqual(before);
});

test("a store at the current schema is left as it is", () => {
  const db = memoryDb();
  const before = state(db);
  expect(migrate(db)).toBe(SCHEMA.version);
  expect(state(db)).toEqual(before);
});

test("a newer store is refused by both schema numbers, with no advice to delete it", () => {
  const db = memoryDb();
  db.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  expect(() => migrate(db)).toThrow(new RegExp(`^(?!.*delete)hub\\.db is a tender store at schema ${SCHEMA.version + 1}, newer than this tender's schema ${SCHEMA.version};`));
});

test.each([["user_version", 19, SCHEMA.id, 19], ["application_id", 7, 7, 20]])("a store below the floor or of another kind is refused with the delete hint: %s %d", (pragma, value, id, schema) => {
  const db = storeV20();
  db.run(`PRAGMA ${pragma} = ${value}`);
  expect(() => migrate(db)).toThrow(`hub.db is not a tender store of this tender version (application_id ${id}, schema ${schema}); delete it and its -wal and -shm to start fresh`);
});

test("upgrade throws outside a transaction", () => {
  expect(() => upgrade(storeV20(), SCHEMA, "hub.db")).toThrow("hub.db upgraded outside a transaction");
});
