import { expect, test } from "bun:test";
import { join } from "node:path";
import { MIGRATIONS, openDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { claim, follow, LEASE, propose, sweep } from "../src/hub/tasks";
import { linear } from "../src/trackers/linear";
import { config, fakeIo, fakeTracker, lin, root, src, useTempRoot, withLinearKey } from "./helpers";
import { gateSetup, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();

const outcomes = (db: ReturnType<typeof openDb>) => db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all().map((r) => `${r.op}:${r.outcome}`);

test("a park queued and delivered while the gate's last label read is in flight still holds the merge", async () => {
  for (const fallback of [false, true]) {
    const g = gateSetup();
    let queued = false;
    // Every read answers what it saw before the park landed.
    g.f.tr.parked = async () => {
      if (!queued && g.merges().length === (fallback ? 1 : 0)) {
        queued = true;
        trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 1 });
        await drain(g.db, () => T0, g.route, () => {});
      }
      return false;
    };
    if (fallback) g.gh.onMerge = (a) => (a.includes("--delete-branch") ? { code: 1, err: QUEUE_ERR } : undefined);
    await g.round();
    expect(g.merges().length).toBe(fallback ? 1 : 0);
  }
});

test("a resume leaves a label put back by hand after an earlier hand-off's park added it", async () => {
  const g = gateSetup();
  const { tracker: tr, ticket: t } = g.route("github", "acme/web#1")!;
  tr.unpark = async () => void (t.labels = (t.labels ?? []).filter((l) => l !== "needs-human"));
  const flush = () => drain(g.db, () => T0, g.route, () => {});
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 1 });
  await flush();
  t.labels = ["needs-human"];
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 2 });
  await flush();
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "unpark", handoff: 2 });
  await flush();
  expect(t.labels).toEqual(["needs-human"]);
  expect(outcomes(g.db)).toEqual(["park:added", "park:present", "unpark:kept"]);
});

test("a holder's park queued before the upgrade is dropped by the migration, even when its requester claimed again in the same millisecond", async () => {
  const file = join(root, "hub.db");
  const old = openDb(file, undefined, MIGRATIONS.slice(0, -1));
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
