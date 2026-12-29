import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb, openDb, tx } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, enqueue, resumeReview, trackerWrite } from "../src/hub/outbox";
import { plan } from "../src/hub/planner";
import { claim, exited, follow, LEASE, propose, report, sweep } from "../src/hub/tasks";
import { PLANNER } from "../src/protocol";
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
    { op: "comment", outcome: "sent" },
  ]);
});

test("a park or to_review queued before its attempt exited is not sent", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  exited(db, T0, 1, h);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded", "to_review:superseded"]]);
});

test("a park or claim queued before its lease ran out still goes while the orphan may be revived; once requeued it is superseded", async () => {
  for (const requeued of [false, true]) {
    const { db, f } = hubOnly();
    const c = claim(db, T0, 1, 1);
    const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
    trackerWrite(db, T0, 1, { ...h, op: "park" });
    trackerWrite(db, T0, 1, { ...h, op: "claim" });
    sweep(db, T0 + LEASE);
    if (requeued) sweep(db, T0 + 4 * LEASE);
    await drain(db, () => T0 + 4 * LEASE, () => ({ tracker: f.tr, ticket: t1() }), () => {});
    expect([db.query<{ state: string }, []>("SELECT state FROM tasks").get()!.state, outcomes(db)]).toEqual(requeued ? ["requeued", ["park:superseded", "claim:superseded"]] : ["orphaned", ["park:sent", "claim:sent"]]);
  }
});

test("a park and to_review queued before the same attempt reported its PR are still sent", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  report(db, T0, 1, { ...h, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  await flush();
  expect([f.calls.length, outcomes(db)]).toEqual([2, ["to_review:sent", "park:sent"]]);
});

test("a round's report sends the cut-off move to review again under its own marker: not after a landed comment, a canceled task or a sent move", async () => {
  for (const at of ["queued", "landed", "canceled", "sent"] as const) {
    const { db, f, flush } = hubOnly();
    const c = claim(db, T0, 1, 1);
    const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
    trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "PR: x" });
    report(db, T0, 1, { ...h, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
    const marker = `tender-hub: T-1 ${db.query<{ k: string }, []>("SELECT idempotency_key AS k FROM outbox").get()!.k}`;
    if (at === "sent") await flush();
    if (at === "landed") {
      f.tr.comments = async () => [{ id: "c1", body: `tender: PR: x\n\n${marker}`, createdAt: new Date(T0).toISOString(), author: "tender" }];
      db.run("UPDATE outbox SET attempts = 1");
    }
    db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'fix it'");
    await flush();
    if (at !== "sent") expect(outcomes(db)).toEqual(["to_review:superseded"]);
    const c2 = claim(db, T0, 1, 1);
    const h2 = { taskId: 1, attemptId: c2.attemptId, fence: c2.fence };
    report(db, T0, 1, { ...h2, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
    resumeReview(db, T0, h2);
    if (at === "canceled") db.run("UPDATE tasks SET state = 'canceled'");
    await flush();
    expect([at, f.calls, outcomes(db)]).toEqual([at, at === "queued" || at === "sent" ? [`review gh-1 PR: x\n\n${marker}`] : [], [`to_review:${at === "canceled" ? "superseded" : "sent"}`]]);
  }
});

// The PR in review with its first move queued; `open` starts a feedback round, `reported` claims it and reports.
const reviewed = () => {
  const h = hubOnly();
  const c = claim(h.db, T0, 1, 1);
  const hold = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  const pr = "https://github.com/acme/web/pull/7";
  trackerWrite(h.db, T0, 1, { ...hold, op: "to_review", note: "PR: x" });
  report(h.db, T0, 1, { ...hold, outcome: "in_review", pr });
  const open = () => h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'fix it'");
  const reported = () => {
    const c2 = claim(h.db, T0, 1, 1);
    report(h.db, T0, 1, { taskId: 1, attemptId: c2.attemptId, fence: c2.fence, outcome: "in_review", pr });
    resumeReview(h.db, T0, { taskId: 1, attemptId: c2.attemptId, fence: c2.fence });
  };
  const moves = () => h.f.calls.map((x) => x.split("\n")[0]);
  return { ...h, hold, open, reported, moves };
};

for (const by of ["the holder", "the hub"])
  test(`a round's report sends the cut-off first move to review, never the later move back from Ready to merge by ${by}`, async () => {
    for (const first of ["sent", "superseded"]) {
      const { db, hold, open, reported, flush, moves } = reviewed();
      if (first === "sent") await flush();
      tx(db, () => enqueue(db, T0, null, 1, { op: "to_ready", note: "ready", head: "a" }, "k2", hold));
      const back = (by?: typeof hold) => tx(db, () => enqueue(db, T0, null, 1, { op: "to_review", note: "back", ready: true }, "k3", by));
      if (by === "the holder") back(hold);
      open();
      if (by === "the hub") back();
      await flush();
      const before = [...(first === "sent" ? ["review gh-1 PR: x"] : []), ...(by === "the hub" ? ["review gh-1 back"] : [])];
      expect(moves()).toEqual(before);
      reported();
      await flush();
      expect(moves()).toEqual(first === "sent" ? before : [...before, "review gh-1 PR: x"]);
    }
  });

test("a first move to review still queued when a round reports goes out once, at once or when its retry is due", async () => {
  for (const wait of [0, 3_600_000]) {
    const { db, f, open, reported, flush, moves } = reviewed();
    if (wait) db.run("UPDATE outbox SET attempts = 3, next_try_at = ?", [T0 + wait]);
    open();
    reported();
    await flush();
    expect(moves()).toEqual(wait ? [] : ["review gh-1 PR: x"]);
    await drain(db, () => T0 + wait, () => ({ tracker: f.tr, ticket: t1() }), () => {});
    expect([moves(), outcomes(db)]).toEqual([["review gh-1 PR: x"], ["to_review:sent"]]);
  }
});

test("a send that a round cut off midway does not drop the move the round's report made due again", async () => {
  const { db, f, logs, open, reported, flush, moves } = reviewed();
  db.run("UPDATE outbox SET attempts = 1");
  let reads = 0;
  f.tr.comments = async () => {
    if (!reads++) open(), reported();
    return [];
  };
  await flush();
  expect([moves(), outcomes(db), logs]).toEqual([["review gh-1 PR: x"], ["to_review:sent"], []]);
});

test("each holder write dropped as superseded is logged", async () => {
  const { db, logs, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  exited(db, T0, 1, h);
  await flush();
  expect(logs).toEqual([`outbox 1 (T-1 park) dropped: attempt ${c.attemptId} no longer holds the task`]);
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
    const s = config({ hub: { sources: [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" })] } }).sources[0] as JiraSource;
    const go = () => {
      throw new Error("superseded");
    };
    await expect(jira(s, io).toReview({ ...t1(), id: "ENG-1", ref: "ENG-1" }, "pr", go)).rejects.toThrow("superseded");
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
  f.tr.park = async (t, go) => (follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready"), claim(db, T0, 1, 1), go?.(), park(t));
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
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
  const tr = linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io);
  await withLinearKey(() => drain(db, () => T0, () => ({ tracker: tr, ticket: { ...t1(), ref: "u-1" } }), () => {}));
  expect(sent).not.toContain("mutation");
  expect(outcomes(db)).toEqual(["park:superseded"]);
  db.close();
});

test("a planner's park and to_review are not sent once its plan, which has no PR, is reported", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Plan it", kind: PLANNER, refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  plan(db, T0, 1, { ...h, plan: { children: [{ title: "Child" }] } });
  const f = fakeTracker({ inProgress: [t1()] });
  await drain(db, () => T0 + LEASE + 1, () => ({ tracker: f.tr, ticket: t1() }), () => {});
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded", "to_review:superseded"]]);
});
