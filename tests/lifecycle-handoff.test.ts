import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { trackerWrite } from "../src/hub/outbox";
import { cancel, findTask, handedOver, handOff, resumeHold } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { gateSetup, nodeSetup, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();

// TakenOverNeverMergedByGate: the node records the hand-off on the hub, which holds it with no tracker write.
test("a hand-off before the gate approves is not merged, and writes nothing to the tracker", async () => {
  const g = gateSetup();
  handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
  await g.round();
  await g.round();
  expect([g.state(), g.merges(), g.f.calls]).toEqual(["in_review", [], []]);
});

test("a hand-off while the task is verifying sends it back to in_review with no second merge", async () => {
  const g = gateSetup();
  g.gh.onMerge = () => ({ code: 1, err: "GraphQL: merge refused" });
  await g.round();
  expect(g.state()).toBe("verifying");
  g.gh.onMerge = undefined;
  handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
  await g.round();
  expect([g.state(), g.merges().length]).toEqual(["in_review", 1]);
});

test("a cancel or park during gh pr merge enqueues nothing on a merge-queue branch", async () => {
  for (const stop of ["cancel", "handoff"] as const) {
    const g = gateSetup();
    g.gh.onMerge = (a) => {
      if (!a.includes("--delete-branch")) return;
      if (stop === "cancel") cancel(g.db, T0, 1, 1);
      else handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
      return { code: 1, err: QUEUE_ERR };
    };
    await g.round();
    expect(g.merges()).toEqual([`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]);
    expect(g.logs).toContain("merge gh-1: parked or closed during gh pr merge, so not enqueued");
  }
});

test("a node records its hand-off on the hub once per marker and ends it on resume", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
  const marker = join(repoDir(a.cfg, "acme/web"), "gh-1.handoff");
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(false);
  writeFileSync(marker, "claude\n");
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(true);
  // The pass sends it again every pass; the hub keeps one.
  a.live.wins = [];
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(handedOver(h.db, 1)).toBe(true);
  expect(Number(readFileSync(marker, "utf8").split("\n")[1])).toBe(1);
  expect(await a.w.resume("acme/web", "gh-1")).toBe(true);
  expect([handedOver(h.db, 1), findTask(h.db, "T-1")!.state]).toEqual([false, "claimed"]);
  expect(h.db.query("SELECT count(*) AS n FROM outbox").get()).toEqual({ n: 0 });
});

test("the attempt in review may hand off and resume; an old attempt or another identity may not, and it may no longer park the label", () => {
  const g = gateSetup();
  expect(handOff(g.db, T0, 1, { ...g.hold, stamp: 1 })).toEqual({ handed_off: true, stamp: 1 });
  expect(() => handOff(g.db, T0, 1, { ...g.hold, fence: 9, stamp: 1 })).toThrow("no longer holds");
  expect(() => resumeHold(g.db, T0, 2, { ...g.hold, stamp: 1 })).toThrow();
  expect(() => trackerWrite(g.db, T0, 1, { ...g.hold, op: "park" })).toThrow("no longer holds");
  expect(resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 })).toEqual({ handed_off: false });
});
