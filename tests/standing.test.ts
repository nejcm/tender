import { expect, test } from "bun:test";
import { append, memoryDb, tx } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { claim, endAttempt, exited, follow, propose } from "../src/hub/tasks";
import { fakeTracker } from "./helpers";
import { T0, t1 } from "./lifecycle";

function hub() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1);
  return { db, h: { taskId: 1, attemptId: c.attemptId, fence: c.fence } };
}
const state = (db: ReturnType<typeof memoryDb>) => db.query<{ state: string }, []>("SELECT state FROM tasks WHERE id = 1").get()!.state;

test("a park or to_review is not sent for a review row with no PR, which the gate never reviews", async () => {
  const { db, h } = hub();
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  db.run("UPDATE tasks SET state = 'in_review', lease_expires_at = NULL WHERE id = 1");
  endAttempt(db, T0, h.attemptId, "completed");
  tx(db, () => append(db, { at: T0, actorId: 1, kind: "task.in_review", subjectType: "task", subjectId: 1, payload: { attempt_id: h.attemptId, fence: h.fence, pr: null } }));
  const f = fakeTracker({ inProgress: [t1()] });
  await drain(db, () => T0, () => ({ tracker: f.tr, ticket: t1() }), () => {});
  expect(f.calls).toEqual([]);
  expect(db.query<{ outcome: string }, []>("SELECT op || ':' || outcome AS outcome FROM outbox ORDER BY id").all().map((r) => r.outcome)).toEqual(["park:superseded", "to_review:superseded"]);
});

test.each(["taken", "closed"] as const)("following the tracker (%s) moves a requeued task on", (seen) => {
  const { db, h } = hub();
  exited(db, T0, 1, h);
  expect(state(db)).toBe("requeued");
  expect(follow(db, T0, 1, 1, seen)).toBe(true);
  expect(state(db)).toBe(seen === "taken" ? "blocked" : "canceled");
});
