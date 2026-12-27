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
  let told = 0;
  const run = (ms: number) => {
    for (const end = clock.up + ms; clock.up < end; ) {
      clock.up += MIN;
      clock.now += MIN;
      if (check(clock.now)) told++;
    }
  };
  const task = (title: string, over: object = {}) => propose(db, clock.now, 1, { repo: "acme/web", title, ...over }).task.id;
  const alerts = () => db.query<{ subject_id: number; data: string }, []>("SELECT subject_id, data FROM events WHERE kind = 'alert.no_runner' ORDER BY id").all().map((e) => ({ to: e.subject_id, ...(JSON.parse(e.data) as { task: string; hours: number; more: number }) }));
  const heard = (id = agentId) => db.run("UPDATE tokens SET last_used_at = ? WHERE identity_id = ?", [clock.now, id]);
  return { db, clock, hold, told: () => told, run, task, alerts, heard, restart: () => (check = start()) };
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
  expect(h.told()).toBe(2);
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
  h.run(DAY - 5 * MIN);
  h.clock.now -= 2 * MIN;
  h.run(15 * MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

for (const [name, hold, free] of [
  ["the PR cap", (h) => (h.hold.on = true), (h) => (h.hold.on = false)],
  ["a pause", (h) => h.db.run("UPDATE tasks SET paused = 1"), (h) => h.db.run("UPDATE tasks SET paused = 0")],
  ["a ticket's blocker", (h) => h.db.run("UPDATE tasks SET blocked = 'blocked by #3'"), (h) => h.db.run("UPDATE tasks SET blocked = NULL")],
] as [string, (h: ReturnType<typeof setup>) => unknown, (h: ReturnType<typeof setup>) => unknown][])
  test(`a task held for days by ${name} raises none, and its 24 hours start when the hold ends`, () => {
    const h = setup();
    h.task("Waits");
    hold(h);
    h.run(2 * DAY);
    free(h);
    h.run(DAY - MIN);
    expect(h.alerts()).toEqual([]);
    h.run(MIN);
    expect(h.alerts()).toHaveLength(1);
  });

test("a held task that no runner may take does not keep a later outage from alerting", () => {
  const h = setup();
  h.task("Waits");
  h.db.run("UPDATE tasks SET paused = 1 WHERE id = ?", [h.task("Paused", { labels: ["runner:typo"] })]);
  h.run(DAY);
  expect(h.alerts()).toMatchObject([{ task: "T-1", more: 0 }]);
  h.heard();
  h.run(5 * MIN);
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = 1");
  h.task("Later");
  h.run(DAY + MIN);
  expect(h.alerts().map((a) => a.task)).toEqual(["T-1", "T-3"]);
});

test("a task ready for under 24 hours raises none, though no runner was heard for longer", () => {
  const h = setup();
  h.run(DAY);
  h.task("New");
  h.run(DAY - MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("a reserved task raises none while its owner has a live interactive token, however long unused", () => {
  const h = setup();
  join(h.db, T0, newAgent(h.db, T0, "laptop", "nejc", { interactive: true }));
  h.db.run("UPDATE tasks SET reserved_for = 1 WHERE id = ?", [h.task("Mine")]);
  h.run(3 * DAY);
  expect(h.alerts()).toEqual([]);
});

test("with nobody to tell, the alert waits for somebody", () => {
  const h = setup();
  h.task("Waits");
  h.db.run("UPDATE tasks SET created_by = NULL");
  h.db.run("UPDATE identities SET disabled_at = 1 WHERE id = 1");
  h.run(DAY);
  expect(h.alerts()).toEqual([]);
  h.db.run("UPDATE identities SET disabled_at = NULL WHERE id = 1");
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("it goes to the human a task is reserved for, else its ticket author's, else the first owner", () => {
  const h = setup();
  ownerToken(h.db, T0, "ana");
  const ana = h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'ana'").get()!.id;
  linkExternal(h.db, T0, 1, ana, "github", "77", "owner");
  const adapter = h.db.run("INSERT INTO identities (kind, name, created_at) VALUES ('adapter', 'gh', ?)", [T0]).lastInsertRowid;
  const reserved = h.task("Reserved", { repo: "acme/a", refs: [{ system: "github", externalId: "acme/a#1", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET reserved_for = ?, blocked = NULL WHERE id = ?", [ana, reserved]);
  const by = (author: string, repo: string) => {
    const id = h.task(`By ${author}`, { repo, refs: [{ system: "github", externalId: `${repo}#1`, kind: "ticket" }] });
    h.db.run("UPDATE tasks SET created_by = ?, author_tracker = 'github', author_id = ?, blocked = NULL WHERE id = ?", [adapter, author, id]);
  };
  by("77", "acme/b");
  by("99", "acme/c");
  h.run(DAY);
  expect(h.alerts().map((a) => [a.task, a.to])).toEqual([["T-1", ana], ["T-2", ana], ["T-3", 1]]);

  expect(notifyOwners(h.db, h.clock.now)).toBe(3);
  const comments = h.db.query<{ task_id: number; payload: string }, []>("SELECT task_id, payload FROM outbox ORDER BY id").all();
  expect(comments.map((c) => c.task_id)).toEqual([1, 2, 3]);
  expect(comments[0]!.payload).toContain("T-1: it has been ready for 24 hours, but the person it is reserved for has no live interactive token");
  expect(comments[1]!.payload).toContain("T-2: no runner that may take it has been heard from for 24 hours; `tender why T-2` lists");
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

test("an alert wakes the waiting feeds, also when it queues no comment", async () => {
  const db = memoryDb();
  const api = hub(db, () => T0);
  let woken = 0;
  await loops(db, { ...api, checkRunners: () => true, notify: () => void woken++ }, () => {}, { route: () => undefined, watches: [], gate: async () => 0, gateMs: MIN, now: () => T0 })();
  expect(woken).toBe(1);
});
