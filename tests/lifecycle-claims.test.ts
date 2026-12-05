import { expect, test } from "bun:test";
import { LEASE } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { nodeSetup, t1 } from "./lifecycle";

useTempRoot();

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
  // A released task waits for its ticket's next blocker read before it is claimed again.
  expect([a.starts(), h.state(), h.count("task.released")]).toEqual([0, "open", 1]);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.released")]).toEqual([1, "claimed", 1]);
  expect(a.rows().map((r) => [r.fence, r.state])).toEqual([[2, "held"]]);
});
