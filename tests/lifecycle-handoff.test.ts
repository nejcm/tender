import { expect, test } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { drain, trackerWrite } from "../src/hub/outbox";
import { cancel, findTask } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { gateSetup, nodeSetup, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();

// TakenOverNeverMergedByGate: the node queues the hand-off's park through the hub, so the gate holds it before the label lands.
test("a hand-off before the gate approves is not merged, before and after its park is delivered", async () => {
  const g = gateSetup();
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" });
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);
  await drain(g.db, () => T0, g.route, () => {});
  expect(g.f.calls).toEqual(["park gh-1"]);
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);
});

test("a hand-off while the task is verifying sends it back to in_review with no second merge", async () => {
  const g = gateSetup();
  g.gh.onMerge = () => ({ code: 1, err: "GraphQL: merge refused" });
  await g.round();
  expect(g.state()).toBe("verifying");
  g.gh.onMerge = undefined;
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" });
  await g.round();
  expect([g.state(), g.merges().length]).toEqual(["in_review", 1]);
});

test("a cancel or park during gh pr merge enqueues nothing on a merge-queue branch", async () => {
  for (const stop of ["cancel", "park"] as const) {
    const g = gateSetup();
    g.gh.onMerge = (a) => {
      if (!a.includes("--delete-branch")) return;
      if (stop === "cancel") cancel(g.db, T0, 1, 1);
      else trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" });
      return { code: 1, err: QUEUE_ERR };
    };
    await g.round();
    expect(g.merges()).toEqual([`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]);
    expect(g.logs).toContain("merge gh-1: parked or closed during gh pr merge, so not enqueued");
  }
});

test("a node parks its handed-off ticket through the hub once per hand-off and unparks it on resume", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
  const marker = join(repoDir(a.cfg, "acme/web"), "gh-1.handoff");
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(false);
  writeFileSync(marker, "claude\n");
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(true);
  // The pass sends it again every pass; the hub replays it.
  a.live.wins = [];
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const rows = () => h.db.query<{ op: string; done: number }, []>("SELECT op, done_at IS NOT NULL AS done FROM outbox ORDER BY id").all();
  expect(rows()).toEqual([{ op: "park", done: 0 }]);
  expect(await a.w.handoff("acme/web", "gh-1", statSync(marker).mtimeMs)).toBe(true);
  expect(rows()).toEqual([{ op: "park", done: 1 }, { op: "unpark", done: 0 }]);
  expect(findTask(h.db, "T-1")!.state).toBe("claimed");
});

test("the attempt in review may park and unpark its ticket; an old attempt or another identity may not", async () => {
  const g = gateSetup();
  expect(trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" })).toBeGreaterThan(0);
  expect(() => trackerWrite(g.db, T0, 1, { ...g.hold, fence: 9, op: "park" })).toThrow("no longer holds");
  expect(() => trackerWrite(g.db, T0, 1, { ...g.hold, op: "comment", body: "hi" })).toThrow("no longer holds");
  const unparked: string[] = [];
  g.f.tr.unpark = async (t) => void unparked.push(t.id);
  await drain(g.db, () => T0, g.route, () => {});
  trackerWrite(g.db, T0, 1, { ...g.hold, op: "unpark" });
  await drain(g.db, () => T0, g.route, () => {});
  expect(unparked).toEqual(["gh-1"]);
});
