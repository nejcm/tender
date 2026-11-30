import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb, MIGRATIONS, openDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { claim, exited, follow, LEASE, propose, report, sweep } from "../src/hub/tasks";
import { jira } from "../src/trackers/jira";
import { linear } from "../src/trackers/linear";
import type { JiraSource } from "../src/types";
import { config, fakeIo, fakeTracker, lin, root, src, useTempRoot, withLinearKey } from "./helpers";
import { T0, t1 } from "./lifecycle";

useTempRoot();

function hubOnly() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const f = fakeTracker({ inProgress: [t1()] });
  const logs: string[] = [];
  return { db, f, logs, flush: () => drain(db, () => T0, () => ({ tracker: f.tr, ticket: t1() }), (m) => void logs.push(m)) };
}
const outcomes = (db: Database) => db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all().map((r) => `${r.op}:${r.outcome}`);

test("a park queued under fence 1 is not delivered once a fence 2 claim holds the task", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c1 = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c1.attemptId, fence: c1.fence, op: "park" });
  expect(follow(db, T0, 1, 1, "taken")).toBe(true);
  expect(follow(db, T0, 1, 1, "ready")).toBe(true);
  const c2 = claim(db, T0, 1, 1);
  expect(c2.fence).toBe(2);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c2.attemptId, fence: c2.fence, op: "comment", body: "mine" });
  const f = fakeTracker({ inProgress: [t1()] });
  expect(await drain(db, () => T0, () => ({ tracker: f.tr, ticket: t1() }), () => {})).toBe(1);
  expect(f.calls.filter((c) => c.startsWith("park"))).toEqual([]);
  expect(f.calls.some((c) => c.startsWith("comment gh-1 mine"))).toBe(true);
  expect(db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all()).toEqual([
    { op: "park", outcome: "superseded" },
    { op: "comment", outcome: null },
  ]);
});

test("a park or to_review queued before its attempt exited is not sent, and each drop is logged", async () => {
  const { db, f, logs, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  exited(db, T0, 1, h);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded", "to_review:superseded"]]);
  expect(logs).toEqual([1, 2].map((id, i) => `outbox ${id} (T-1 ${["park", "to_review"][i]}) dropped: attempt ${c.attemptId} no longer holds the task`));
});

test("a park and to_review queued before the same attempt reported its PR are still sent", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  report(db, T0, 1, { ...h, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  await flush();
  expect([f.calls.length, outcomes(db)]).toEqual([2, ["to_review:null", "park:null"]]);
});

test("jira's status comment is not sent when the write was superseded, even with the ticket already in review", async () => {
  const sent: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (url: string, init: any) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return Response.json({ fields: { status: { name: "In Review" } }, transitions: [] });
  }) as any;
  const env = { JIRA_EMAIL: process.env.JIRA_EMAIL, JIRA_API_TOKEN: process.env.JIRA_API_TOKEN };
  Object.assign(process.env, { JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt" });
  try {
    const s = config({ sources: [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" })] }).sources[0] as JiraSource;
    const go = () => {
      throw new Error("superseded");
    };
    await expect(jira(s, "box", io, true).toReview({ ...t1(), id: "ENG-1", ref: "ENG-1" }, "pr", go)).rejects.toThrow("superseded");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(sent.filter((x) => x.startsWith("POST"))).toEqual([]);
});

test("a park queued before taken then ready is dropped even before the next claim", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "park" });
  expect([follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
});

test("a park whose attempt is replaced inside the adapter, before its mutation, is dropped", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "park" });
  const park = f.tr.park;
  f.tr.park = async (t, o) => (follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready"), claim(db, T0, 1, 1), o?.go?.(), park(t));
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
});

test("a holder's park queued before the upgrade is dropped by the migration, even when its requester claimed again in the same millisecond", async () => {
  const file = join(root, "hub.db");
  const old = openDb(file, undefined, MIGRATIONS.slice(0, 15));
  ownerToken(old, T0, "nejc");
  propose(old, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  claim(old, T0, 1, 1);
  old.run("INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at) VALUES ('github', 1, 'park', ?, 'legacy', 1, ?, ?)", [JSON.stringify({ external_id: "acme/web#1" }), T0, T0]);
  expect([follow(old, T0, 1, 1, "taken"), follow(old, T0, 1, 1, "ready")]).toEqual([true, true]);
  claim(old, T0, 1, 1);
  old.close();
  const db = openDb(file);
  const f = fakeTracker({ inProgress: [t1()] });
  await drain(db, () => T0, () => ({ tracker: f.tr, ticket: t1() }), () => {});
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
  db.close();
});

test("a to_review is not sent once its lease ran out, before or after the sweep orphans the task", async () => {
  for (const swept of [false, true]) {
    const db = openDb(join(root, `r${swept}.db`));
    ownerToken(db, T0, "nejc");
    propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
    const c = claim(db, T0, 1, 1);
    trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "to_review", note: "ready" });
    const late = T0 + LEASE + 1;
    if (swept) sweep(db, late);
    const f = fakeTracker({ inProgress: [t1()] });
    await drain(db, () => late, () => ({ tracker: f.tr, ticket: t1() }), () => {});
    expect([f.calls, outcomes(db)]).toEqual([[], ["to_review:superseded"]]);
    db.close();
  }
});

test("a Linear park whose attempt is replaced during its label lookup sends no mutation", async () => {
  const db = openDb(join(root, "lin.db"));
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "park" });
  const sent: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const q: string = JSON.parse(init.body).query;
    sent.push(q.trim().split(/[ ({]/)[0]!);
    if (q.includes("issueLabels")) {
      follow(db, T0, 1, 1, "taken");
      follow(db, T0, 1, 1, "ready");
      claim(db, T0, 1, 1);
      return Response.json({ data: { issueLabels: { nodes: [{ id: "lab-1", parent: null }] } } });
    }
    if (q.includes("labels")) return Response.json({ data: { issue: { labels: { nodes: [] } } } });
    return Response.json({ data: { issueAddLabel: { success: true } } });
  }) as any;
  const tr = linear(lin(config({ sources: [src({ tracker: "linear", team: "ENG" })] })), "box", io, true);
  await withLinearKey(() => drain(db, () => T0, () => ({ tracker: tr, ticket: { ...t1(), ref: "u-1" } }), () => {}));
  expect(sent).not.toContain("mutation");
  expect(outcomes(db)).toEqual(["park:superseded"]);
  db.close();
});
