import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { trackerWrite } from "../src/hub/outbox";
import { claim, exited, follow, propose } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { gateSetup, nodeSetup, stateOf, T0, t1 } from "./lifecycle";

useTempRoot();

// TLC paths of the v6 HubTask model, each a rule that breaks without one of the fixes, replayed against the real code.

test("RequeuedOnceUntilOwnerReopens: claim, session ends, ticket closed, ready, claim, session ends blocks the task", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const end = () => {
    const c = claim(db, T0, 1, 1);
    exited(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence });
  };
  end();
  expect(stateOf(db)).toBe("orphaned");
  expect([follow(db, T0, 1, 1, "closed"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  end();
  expect(stateOf(db)).toBe("blocked");
});

test("CanceledNeverStartsAgain: claim, a human cancels, then the start opens no window", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.onClone = async () => {
    expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  };
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.stopped")]).toEqual([0, "canceled", 1]);
});

test("TakenOverNeverMergedByGate: claim, hand-off while claimed, PR reported, the gate approves nothing", async () => {
  const g = gateSetup([], (db, hold) => void trackerWrite(db, T0, 1, { ...hold, op: "park" }));
  await g.round();
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);
});

test("OneLiveClaim: a claim whose answer was lost, then taken and ready in the tracker and claimed by b, is given back by a's replay", async () => {
  const h = nodeSetup();
  const [a, b] = [h.node("a"), h.node("b")];
  a.live.drop = "/claim";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  expect([follow(h.db, h.now(), 1, 1, "taken"), follow(h.db, h.now(), 1, 1, "ready")]).toEqual([true, true]);
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  a.restart();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), b.starts(), h.state()]).toEqual([0, 1, "claimed"]);
  expect(a.rows().map((r) => r.state)).toEqual(["lost"]);
  expect(b.rows().map((r) => [r.fence, r.state])).toEqual([[2, "held"]]);
});
