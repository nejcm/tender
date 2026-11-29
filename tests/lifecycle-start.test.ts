import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { LEASE } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { nodeSetup, t1 } from "./lifecycle";

useTempRoot();

test("a claim whose answer was lost, replayed after a human cancel, starts no session", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.drop = "/claim";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).toBe("claimed");
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.drop = "";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(0);
  expect(a.rows().map((r) => r.state)).toEqual(["lost"]);
  expect([h.state(), h.count("task.stopped")]).toEqual(["canceled", 1]);
  expect(existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1"))).toBe(false);
});

test("a start that outlives its lease starts no session, and the next node's claim runs alone", async () => {
  const h = nodeSetup();
  const [a, b] = [h.node("a"), h.node("b")];
  a.live.onClone = async () => {
    a.live.onClone = undefined;
    h.step(LEASE + 1);
    h.sweep();
    await a.w.tick();
    expect(a.rows().map((r) => r.state)).toEqual(["lost"]);
    await b.run(fakeTracker({ ready: [t1()] }).tr);
  };
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), b.starts()]).toEqual([0, 1]);
  expect(h.db.query<{ fence: number; claimed_by: number }, []>("SELECT fence, claimed_by FROM tasks").get()).toMatchObject({ fence: 2 });
  expect(b.rows().map((r) => r.state)).toEqual(["held"]);
});
