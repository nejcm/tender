import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { notifyOwners } from "../src/hub/outbox";
import { NO_RUNNER_HOURS, noRunnerCheck } from "../src/hub/queue";
import { loops } from "../src/hub/serve";
import { propose } from "../src/hub/tasks";
import { INTAKE_KIND, PLANNER } from "../src/protocol";

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;
const DAY = NO_RUNNER_HOURS * 60 * MIN;

const setup = () => {
  // The wall clock and the elapsed one move apart in a test that jumps the wall clock.
  const clock = { now: T0, up: 0 };
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "box"));
  const hold = { on: false };
  const start = () => noRunnerCheck(db, { pace: () => (hold.on ? { maxInReview: 0 } : {}), ticketHold: () => undefined }, () => clock.up);
  let check = start();
  const run = (ms: number) => {
    for (const end = clock.up + ms; clock.up < end; ) {
      clock.up += MIN;
      clock.now += MIN;
      check(clock.now);
    }
  };
  const task = (title: string, over: object = {}) => propose(db, clock.now, 1, { repo: "acme/web", title, ...over }).task.id;
  const alerts = () => db.query<{ subject_id: number; data: string }, []>("SELECT subject_id, data FROM events WHERE kind = 'alert.no_runner' ORDER BY id").all().map((e) => ({ to: e.subject_id, ...(JSON.parse(e.data) as { task: string; hours: number; more: number }) }));
  const heard = (id = agentId) => db.run("UPDATE tokens SET last_used_at = ? WHERE identity_id = ?", [clock.now, id]);
  return { db, clock, hold, run, task, alerts, heard, restart: () => (check = start()) };
};

test("one alert per repo, on its oldest task, says how many more wait; a day after a runner was last heard", () => {
  const h = setup();
  h.task("Oldest");
  h.task("Next");
  h.task("Third");
  h.task("Other repo", { repo: "acme/api" });
  h.task("Plan", { kind: PLANNER, repo: "acme/plan" });
  h.task("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1", repo: "acme/plan" });
  h.run(DAY - MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toEqual([{ to: 1, task: "T-1", hours: 24, more: 2 }, { to: 1, task: "T-4", hours: 24, more: 0 }]);
  h.run(3 * DAY);
  h.restart();
  h.run(60 * MIN);
  expect(h.alerts()).toHaveLength(2);
});

test("a busy fleet raises none, however long tasks wait; one no heard runner may take does", () => {
  const h = setup();
  h.task("Waits");
  for (let i = 0; i < 4; i++) {
    h.run(DAY / 2);
    h.heard();
  }
  expect(h.alerts()).toEqual([]);
  h.task("Routed", { labels: ["runner:gone"] });
  for (let i = 0; i < 3; i++) {
    h.run(DAY / 2);
    h.heard();
  }
  expect(h.alerts()).toMatchObject([{ task: "T-2", more: 0 }]);
});

test("after a runner is heard again, a later outage alerts again", () => {
  const h = setup();
  h.task("Waits");
  h.run(DAY);
  h.heard();
  h.run(DAY - MIN);
  expect(h.alerts()).toHaveLength(1);
  h.run(2 * MIN);
  expect(h.alerts()).toHaveLength(2);
});

test("none in the first 15 minutes after start, nor after the wall clock jumps", () => {
  const h = setup();
  h.task("Waits");
  h.clock.now += 3 * DAY;
  h.restart();
  h.run(14 * MIN);
  expect(h.alerts()).toEqual([]);
  h.heard();
  h.clock.now += 3 * DAY;
  h.run(15 * MIN);
  expect(h.alerts()).toEqual([]);
  h.heard();
  h.run(DAY / 2);
  h.clock.now -= DAY / 4;
  h.run(DAY / 2);
  expect(h.alerts()).toEqual([]);
});

test("a held task gets no alert, and a hold that comes and goes sends no second one", () => {
  const h = setup();
  h.hold.on = true;
  h.task("Waits");
  h.run(2 * DAY);
  expect(h.alerts()).toEqual([]);
  for (const on of [false, true, false]) {
    h.hold.on = on;
    h.run(5 * MIN);
  }
  expect(h.alerts()).toHaveLength(1);
});

test("it goes to the human a task is reserved for, else its ticket author's, else the first owner", () => {
  const h = setup();
  ownerToken(h.db, T0, "ana");
  const ana = h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'ana'").get()!.id;
  linkExternal(h.db, T0, 1, ana, "github", "77", "owner");
  const adapter = h.db.run("INSERT INTO identities (kind, name, created_at) VALUES ('adapter', 'gh', ?)", [T0]).lastInsertRowid;
  const reserved = h.task("Reserved", { repo: "acme/a" });
  h.db.run("UPDATE tasks SET reserved_for = ? WHERE id = ?", [ana, reserved]);
  const by = (author: string, repo: string) => {
    const id = h.task(`By ${author}`, { repo, refs: [{ system: "github", externalId: `${repo}#1`, kind: "ticket" }] });
    h.db.run("UPDATE tasks SET created_by = ?, author_tracker = 'github', author_id = ?, blocked = NULL WHERE id = ?", [adapter, author, id]);
  };
  by("77", "acme/b");
  by("99", "acme/c");
  h.run(DAY);
  expect(h.alerts().map((a) => [a.task, a.to])).toEqual([["T-1", ana], ["T-2", ana], ["T-3", 1]]);

  expect(notifyOwners(h.db, h.clock.now)).toBe(2);
  const comments = h.db.query<{ task_id: number; payload: string }, []>("SELECT task_id, payload FROM outbox ORDER BY id").all();
  expect(comments.map((c) => c.task_id)).toEqual([2, 3]);
  expect(comments[0]!.payload).toContain("T-2: no runner that may take it has been heard from for 24 hours; `tender why T-2` lists");
});

test("hub serve's loop runs the check, and one that throws stops nothing else", async () => {
  const db = memoryDb();
  const api = hub(db, () => T0);
  const logs: string[] = [];
  let checked = 0;
  const failing = { ...api, checkRunners: (at: number) => {
    checked = at;
    throw new Error("boom");
  } };
  await loops(db, failing, (m) => void logs.push(m), { route: () => undefined, watches: [], gate: async () => 0, gateMs: MIN, now: () => T0 })();
  expect(checked).toBe(T0);
  expect(logs).toEqual(["runner check failed: boom"]);
  expect(db.query("SELECT 1 FROM read_positions WHERE scope = 'alerts'").get()).not.toBeNull();
});
