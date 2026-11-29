import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, notifyOwners, trackerWrite } from "../src/hub/outbox";
import { cancel, claim, follow, LEASE, propose } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { gateSetup, nodeSetup, PR, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();

const outcomes = (db: ReturnType<typeof memoryDb>) => db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all().map((r) => `${r.op}:${r.outcome}`);

test("a park queued while the gate reads the label holds the merge, first try and merge-queue retry", async () => {
  const g = gateSetup();
  const read = g.f.tr.parked;
  g.f.tr.parked = async (t) => (trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" }), read(t));
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);

  const q = gateSetup();
  const qread = q.f.tr.parked;
  q.f.tr.parked = async (t) => (q.merges().length === 1 && trackerWrite(q.db, T0, 1, { ...q.hold, op: "park" }), qread(t));
  q.gh.onMerge = (a) => (a.includes("--delete-branch") ? { code: 1, err: QUEUE_ERR } : undefined);
  await q.round();
  expect(q.merges().length).toBe(1);
});

function labeled(labels: string[]) {
  const g = gateSetup(labels);
  const { tracker: tr, ticket: t } = g.route("github", "acme/web#1")!;
  tr.unpark = async (x) => void ((t.labels = (t.labels ?? []).filter((l) => l !== "needs-human")), g.f.calls.push(`unpark ${x.id}`));
  return { g, t, f: g.f, flush: () => drain(g.db, () => T0, g.route, () => {}) };
}

test("a resume leaves a needs-human label the hand-off did not add", async () => {
  const { g, t, f, flush } = labeled(["needs-human"]);
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 1 });
  await flush();
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "unpark", handoff: 1 });
  await flush();
  expect([t.labels, f.calls]).toEqual([["needs-human"], []]);
  expect(outcomes(g.db)).toEqual(["park:present", "unpark:kept"]);
});

test("a resume's unpark that arrives after the next hand-off's park is dropped", async () => {
  const { g, t, flush } = labeled([]);
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 1 });
  await flush();
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park", handoff: 2 });
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "unpark", handoff: 1 });
  await flush();
  expect(t.labels).toContain("needs-human");
  expect(outcomes(g.db)).toEqual(["park:added", "park:added", "unpark:superseded"]);
  await g.round();
  expect(g.merges()).toEqual([]);
});

test("a start whose lease ran out before the sweep opens no window", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.onClone = async () => void h.step(LEASE + 1);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), a.rows().map((r) => r.state)]).toEqual([0, ["lost"]]);
});

test("a gateway 504 on a granted claim keeps its key, and the replay starts the one attempt", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const res = await real(r);
    return new URL(r.url).pathname.endsWith("/claim") ? new Response("bad gateway", { status: 504 }) : res;
  }) as typeof fetch;
  await expect(a.run(fakeTracker({ ready: [t1()] }).tr)).resolves.toBeUndefined();
  a.io.fetch = real;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.claimed"), h.state()]).toEqual([1, 1, "claimed"]);
});

test("a claim recorded but never started (its replay's renew got a 503) is given back and claimed again", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.drop = "/claim";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/renew") ? new Response("{}", { status: 503 }) : real(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.io.fetch = real;
  expect(a.rows().map((r) => r.state)).toEqual(["held"]);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.released")]).toEqual([1, "claimed", 1]);
  expect(a.rows().map((r) => [r.fence, r.state])).toEqual([[2, "held"]]);
});

test("a hand-off whose hub park fails is not reported until a later pass parks it", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  writeFileSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"), "claude\n");
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/tracker") ? new Response("{}", { status: 503 }) : real(r))) as typeof fetch;
  a.live.wins = [];
  a.live.pr = PR;
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(h.state()).toBe("claimed");
  a.io.fetch = real;
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(h.state()).toBe("in_review");
});

function hubOnly() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const f = fakeTracker({ inProgress: [t1()] });
  return { db, f, flush: () => drain(db, () => T0 + 10, () => ({ tracker: f.tr, ticket: t1() }), () => {}) };
}

test("a park queued before taken then ready is dropped even before the next claim", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "park" });
  expect([follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
});

test("a park whose attempt is replaced while its delivery reads the tracker is dropped", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  trackerWrite(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, op: "park" });
  const read = f.tr.parked;
  f.tr.parked = async (t) => (follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready"), claim(db, T0, 1, 1), read(t));
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
});

test("a park queued before the outbox recorded attempts is read as its requester's attempt then", async () => {
  const { db, f, flush } = hubOnly();
  claim(db, T0, 1, 1);
  db.run("INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at) VALUES ('github', 1, 'park', ?, 'legacy', 1, ?, ?)", [JSON.stringify({ external_id: "acme/web#1" }), T0, T0]);
  expect([follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  claim(db, T0 + 1, 1, 1);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded"]]);
});

test("a need_closed alert names the closed prerequisite and its state", () => {
  const { db } = hubOnly();
  propose(db, T0, 1, { repo: "acme/web", title: "Base", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  cancel(db, T0, 1, 2);
  db.run("INSERT INTO task_needs (task_id, needs_task_id) VALUES (1, 2)");
  claim(db, T0, 1, 1);
  notifyOwners(db, T0);
  const body = db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE op = 'comment'").get()!.payload;
  expect(JSON.parse(body).body).toContain("T-2 (canceled)");
});
