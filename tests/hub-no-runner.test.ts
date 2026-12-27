import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { readBlockers } from "../src/hub/intake";
import { notifyOwners } from "../src/hub/outbox";
import { NO_RUNNER_HOURS, noRunnerCheck } from "../src/hub/queue";
import { loops } from "../src/hub/serve";
import { alert, propose } from "../src/hub/tasks";
import { INTAKE_KIND, PLANNER } from "../src/protocol";
import { fakeTracker, gateRig, prView, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;
const DAY = NO_RUNNER_HOURS * 60 * MIN;

const setup = () => {
  // The wall clock and the elapsed one move apart in a test that jumps the wall clock.
  const clock = { now: T0, up: 0 };
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "box"));
  const hold = { on: false, staggerMs: 0 };
  const start = () => noRunnerCheck(db, { pace: () => ({ staggerMs: hold.staggerMs, ...(hold.on && { maxInReview: 0 }) }), ticketHold: () => undefined }, () => clock.up);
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

for (const every of [6, 30])
  test(`a task nobody may take gets one alert, after 24 hours not held, in a repo whose work reaches the PR cap every ${every} hours, also over restarts`, () => {
    const h = setup();
    h.task("Misrouted", { labels: ["runner:typo"] });
    let free = 0;
    let first: number | undefined;
    for (let up = 0; up < 10 * DAY; up += every * 60 * MIN) {
      for (const [on, ms] of [[false, every * 60 * MIN - 30 * MIN], [true, 30 * MIN]] as const) {
        h.hold.on = on;
        for (let i = 0; i < ms / MIN; i++) {
          h.heard();
          h.run(MIN);
          if (!on) free += MIN;
          if (h.alerts().length) first ??= free;
        }
        // Under the cap, after the alert: what it named must survive the restart.
        if (on && first !== undefined) {
          h.restart();
          h.run(20 * MIN);
        }
      }
    }
    expect(h.alerts()).toMatchObject([{ task: "T-1" }]);
    expect(first).toBe(DAY);
  });

test("time a runner still called does not count, so a pool scaled to zero over a long cap raises none when it ends", () => {
  const h = setup();
  h.task("Waits");
  for (let i = 0; i < 40; i++) {
    h.heard();
    h.run(60 * MIN);
  }
  h.hold.on = true;
  h.run(2 * DAY);
  h.hold.on = false;
  h.run(DAY - 61 * MIN);
  expect(h.alerts()).toEqual([]);
  h.run(2 * MIN);
  expect(h.alerts()).toHaveLength(1);
});

for (const [name, sql] of [["the PR cap", ""], ["a pause", "UPDATE tasks SET paused = "]])
  test(`a restart while ${name} holds a task, which ends in the quiet minutes, starts its 24 hours there`, () => {
    const h = setup();
    const hold = (on: boolean) => (sql ? h.db.run(sql + Number(on)) : (h.hold.on = on));
    h.task("Waits");
    h.task("Waits too");
    hold(true);
    h.run(2 * DAY);
    h.restart();
    h.run(5 * MIN);
    hold(false);
    h.run(DAY - MIN);
    expect(h.alerts()).toEqual([]);
    h.run(MIN);
    expect(h.alerts()).toHaveLength(1);
  });

test("the PR cap keeps an alerted task's outage open, the task's own pause ends it", () => {
  const h = setup();
  h.task("Misrouted", { labels: ["runner:typo"] });
  h.task("Misrouted too", { labels: ["runner:typo"] });
  h.run(DAY);
  h.hold.on = true;
  h.run(DAY);
  h.hold.on = false;
  h.run(2 * DAY);
  expect(h.alerts()).toHaveLength(1);
  h.hold.on = true;
  h.db.run("UPDATE tasks SET paused = 1");
  h.run(5 * MIN);
  h.db.run("UPDATE tasks SET paused = 0");
  h.hold.on = false;
  h.run(DAY);
  expect(h.alerts().map((a) => a.task)).toEqual(["T-1", "T-1"]);
});

test("failed blocker reads only stop the clock", async () => {
  const h = setup();
  h.task("Waits", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const s = { blocked: {} as Record<string, string[] | Error> };
  const route = () => ({ tracker: fakeTracker(s).tr, ticket: ticket(12) });
  const minutes = async (from: number, to: number) => {
    for (let m = from; m < to; m++) {
      s.blocked = m % (20 * 60) < 2 ? { "gh-12": new Error("502") } : {};
      await readBlockers(h.db, () => h.clock.now, route, () => {});
      h.run(MIN);
    }
  };
  await minutes(1, 24 * 60 + 3);
  expect(h.alerts()).toEqual([]);
  await minutes(24 * 60 + 3, 3 * 24 * 60);
  expect(h.alerts()).toHaveLength(1);
});

test("a stagger only stops the clock", () => {
  const h = setup();
  const [parent, first, next] = [h.task("Parent"), h.task("First"), h.task("Next")];
  h.db.run("UPDATE tasks SET state = 'done' WHERE id IN (?, ?)", [parent, first]);
  h.db.run("UPDATE tasks SET parent_id = ? WHERE id IN (?, ?)", [parent, first, next]);
  h.run(DAY / 2);
  h.db.run("INSERT INTO attempts (task_id, fence, agent_id, started_at) VALUES (?, 1, 1, ?)", [first, h.clock.now]);
  h.hold.staggerMs = DAY;
  h.run(DAY);
  h.run(DAY / 2 - 2 * MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("the alert names the task ready longest, not the oldest, and leaves out a held one", () => {
  const h = setup();
  const need = h.task("Need", { repo: "acme/api" });
  const [late] = [h.task("Ready last"), h.task("Ready first"), h.task("Held")];
  h.db.run("INSERT INTO task_needs (task_id, needs_task_id) VALUES (?, ?)", [late, need]);
  h.db.run("UPDATE tasks SET state = 'done', updated_at = ? WHERE id = ?", [T0 + MIN, need]);
  h.clock.now += 2 * DAY;
  h.restart();
  h.run(10 * MIN);
  h.db.run("UPDATE tasks SET blocked = 'blockers unknown: 502' WHERE title = 'Held'");
  h.run(10 * MIN);
  expect(h.alerts()).toMatchObject([{ task: "T-3", more: 1 }]);
});

for (const [name, joins] of [["the runner", 0], ["a runner that joined since", 1]] as const)
  test(`a wall clock set back hides no calls of ${name} and repeats no alert`, () => {
    const h = setup();
    h.clock.now += 2 * DAY;
    const enroll = () => join(h.db, h.clock.now, newAgent(h.db, h.clock.now, `new${h.clock.now}`)).token;
    let token = enroll();
    h.task("Waits");
    h.run(MIN);
    h.clock.now -= 1.5 * DAY;
    if (joins) {
      h.db.run("DELETE FROM tokens WHERE last_used_at > ?", [h.clock.now]);
      token = enroll();
    }
    for (let i = 0; i < 30 * 60; i++) {
      authenticate(h.db, h.clock.now, token);
      h.run(MIN);
    }
    expect(h.alerts()).toEqual([]);
    h.run(2 * DAY);
    expect(h.alerts()).toHaveLength(1);
    h.clock.now -= 2 * 60 * MIN;
    h.run(DAY);
    expect(h.alerts()).toHaveLength(1);
  });

test("after a restart, the last call of a runner whose token has ended since still counts", () => {
  const h = setup();
  h.task("Waits");
  for (let i = 0; i < 48; i++) {
    h.heard();
    h.run(60 * MIN);
  }
  h.db.run("UPDATE tokens SET revoked_at = ?", [h.clock.now]);
  h.restart();
  h.run(DAY - 61 * MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("a task that is held when its alert is due gets it after the hold", () => {
  const h = setup();
  h.task("Waits");
  h.clock.now += 2 * DAY;
  h.restart();
  h.run(10 * MIN);
  h.hold.on = true;
  h.run(DAY);
  expect(h.alerts()).toEqual([]);
  h.hold.on = false;
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("the 24 hours count again from the task's last change", () => {
  const h = setup();
  h.task("Waits");
  h.run(DAY / 2);
  h.db.run("UPDATE tasks SET updated_at = ?", [h.clock.now]);
  h.run(DAY - MIN);
  expect(h.alerts()).toEqual([]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("the 24 hours count from the last call of any runner that may take the task", () => {
  const h = setup();
  const { agentId } = join(h.db, T0, newAgent(h.db, T0, "box2"));
  h.task("Waits");
  h.heard();
  h.run(DAY / 2);
  h.heard(agentId);
  h.hold.on = true;
  h.run(2 * DAY);
  h.hold.on = false;
  h.run(DAY - 2 * MIN);
  expect(h.alerts()).toEqual([]);
  h.run(2 * MIN);
  expect(h.alerts()).toHaveLength(1);
});

test("a wall clock set back by days does not put the alert off", () => {
  const h = setup();
  h.clock.now += 2 * DAY;
  h.task("Waits");
  h.db.run("UPDATE tasks SET paused = 1");
  h.run(60 * MIN);
  h.db.run("UPDATE tasks SET paused = 0");
  h.task("Newer", { repo: "acme/api" });
  h.clock.now -= DAY / 2;
  h.run(DAY - MIN);
  expect(h.alerts()).toEqual([]);
  h.run(2 * MIN);
  expect(h.alerts()).toMatchObject([{ task: "T-1" }, { task: "T-2" }]);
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
  h.db.run("UPDATE tokens SET last_used_at = ?1, revoked_at = ?1 WHERE identity_id = (SELECT id FROM identities WHERE name = 'laptop')", [h.clock.now]);
  h.run(MIN);
  expect(h.alerts()).toHaveLength(1);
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
  linkExternal(h.db, T0, 1, 1, "github", "55", "owner");
  h.db.run("UPDATE tasks SET reserved_for = ?, blocked = 'blockers unknown: 502', author_tracker = 'github', author_id = '55' WHERE id = ?", [ana, reserved]);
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

test("for a task with no ticket it stays in the feed, also when a feedback round reopened its PR, where other alerts still go", async () => {
  const d = gateRig({ noTicket: true });
  d.gh.pr = prView({ headRefName: "agent/T-1", statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/web/actions/runs/42/job/1" }] });
  await d.round();
  expect(d.task()).toMatchObject({ state: "open", feedback: expect.anything() });
  notifyOwners(d.db, d.clock.now);
  const rows = () => d.db.query<{ adapter_id: string }, []>("SELECT adapter_id FROM outbox WHERE idempotency_key LIKE 'alert:%'").all();
  const before = rows().length;
  let up = 0;
  const check = noRunnerCheck(d.db, { pace: () => ({}), ticketHold: () => undefined }, () => up);
  for (; up <= DAY + MIN; up += MIN) check(d.clock.now + up);
  expect(d.db.query("SELECT json_extract(data, '$.task') AS task, json_extract(data, '$.thread') AS thread FROM events WHERE kind = 'alert.no_runner'").all()).toEqual([{ task: "T-1", thread: null }]);
  notifyOwners(d.db, d.clock.now + up);
  expect(rows()).toHaveLength(before);
  d.db.transaction(() => alert(d.db, d.clock.now + up, 1, 1, "stall", {}, "stalled"))();
  notifyOwners(d.db, d.clock.now + up);
  expect(rows().slice(before)).toEqual([{ adapter_id: "@pr" }]);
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
