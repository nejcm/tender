import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { claim, follow, propose } from "../src/hub/tasks";
import { fakeTracker } from "./helpers";
import { T0, t1 } from "./lifecycle";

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
