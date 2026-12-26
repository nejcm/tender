import { expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LEASE, propose } from "../src/hub/tasks";
import { INTAKE_KIND, START_LEASE } from "../src/protocol";
import { fakeTracker, useTempRoot } from "./helpers";
import { nodeSetup, stateOf, T0, t1 } from "./lifecycle";

useTempRoot();

test("a start whose lease ran out before the sweep opens no window", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.onClone = async () => void (h.step(LEASE + 1), setSystemTime(Date.now() + LEASE + 1));
  try {
    await a.run(fakeTracker({ ready: [t1()] }).tr);
  } finally {
    setSystemTime();
  }
  expect([a.starts(), a.rows().map((r) => r.state)]).toEqual([0, ["lost"]]);
});

test("a gateway 504 on a granted claim-next is resent with its key, and the replay starts the one attempt", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const res = await real(r);
    return new URL(r.url).pathname.endsWith("/claim-next") ? new Response("bad gateway", { status: 504 }) : res;
  }) as typeof fetch;
  await expect(a.run(fakeTracker({ ready: [t1()] }).tr)).resolves.toBeUndefined();
  a.io.fetch = real;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.claimed"), h.state()]).toEqual([1, 1, "working"]);
});

test("a replayed grant whose renew got a 503 is given back, and claimed again later", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/renew") ? new Response("{}", { status: 503 }) : real(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.io.fetch = real;
  // A released task waits for its ticket's next blocker read before it is claimed again.
  expect([a.starts(), h.state(), h.count("task.released"), a.rows()]).toEqual([0, "open", 1, []]);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.released")]).toEqual([1, "working", 1]);
  expect(a.rows().map((r) => [r.fence, r.state])).toEqual([[2, "held"]]);
});

type Setup = ReturnType<typeof nodeSetup>;
type Node = ReturnType<Setup["node"]>;
const pull = (a: Node) => a.w.next({ max: 1, repos: ["acme/web"] });
const granted = async (a: Node) => (await pull(a))[0]!;
const cut = async (a: Node, path: RegExp, f: () => Promise<unknown>) => {
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (path.test(new URL(r.url).pathname) ? Promise.reject(new Error("connection reset")) : real(r))) as typeof fetch;
  await f().finally(() => (a.io.fetch = real));
};
const dropped = async (a: Node, path: string, f: () => Promise<unknown>) => {
  a.live.drop = path;
  await f().finally(() => (a.live.drop = ""));
};
const renewals = (a: Node) => {
  const got: number[][] = [];
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    if (r.url.endsWith("/renew")) got.push(((await r.clone().json()) as { holds: { attempt_id: number }[] }).holds.map((x) => x.attempt_id));
    return real(r);
  }) as typeof fetch;
  return got;
};
const calls = (a: Node, from: number) => a.fetched.slice(from).map((p) => p.replace("/v1/", ""));

for (const [phase, leave, before] of [
  ["granted and not started", granted, "claimed"],
  ["being given back, its release never sent", async (a) => { const g = await granted(a); await cut(a, /release$/, () => a.w.giveBack(g, "test")); }, "claimed"],
  ["being given back, its release's answer lost", async (a) => { const g = await granted(a); await dropped(a, "/release", () => a.w.giveBack(g, "test")); }, "open"],
  ["being given back, its lease lapsed and its exit proof never sent", async (a, h) => { const g = await granted(a); h.step(START_LEASE + 1); await cut(a, /exited$/, () => a.w.giveBack(g, "test")); }, "claimed"],
  ["claimed by a request whose answer was lost", (a) => dropped(a, "/claim-next", () => pull(a)), "claimed"],
] as [string, (a: Node, h: Setup) => Promise<unknown>, string][])
  test(`a worker restarted with a grant ${phase} leaves its task given back once, and starts it on a new attempt`, async () => {
    const h = nodeSetup();
    const a = h.node("a");
    await leave(a, h);
    expect([h.state(), a.rows()]).toEqual([before, []]);
    a.restart();
    const from = a.fetched.length;
    await a.w.tick();
    expect(calls(a, from)).toEqual(["renew", "startup"]);
    expect([h.state(), h.count("task.released"), h.count("task.requeued"), a.rows()]).toEqual(["open", 1, 0, []]);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect([a.starts(), h.state(), h.count("task.released"), a.rows().map((r) => [r.fence, r.state])]).toEqual([1, "working", 1, [[2, "held"]]]);
  });

for (const cloned of [false, true])
  test(`a worker restarted while a held claim starts, ${cloned ? "cloned, but with no window left and never reported working" : "with no clone yet"}, keeps it over the startup call and gives it back in its first pass`, async () => {
    const h = nodeSetup();
    const a = h.node("a");
    if (cloned) await cut(a, /report$/, () => a.run(fakeTracker({ ready: [t1()] }).tr));
    else await a.w.hold("acme/web", "gh-1", await granted(a));
    expect(existsSync(join(a.ws, "acme/web/gh-1"))).toBe(cloned);
    a.restart();
    await a.w.tick();
    expect([h.state(), h.count("task.released"), a.rows().map((r) => [r.fence, r.state])]).toEqual(["claimed", 0, [[1, "held"]]]);
    const starts = a.starts();
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect([a.starts() - starts, h.state(), h.count("task.released"), h.count("task.requeued"), a.rows().map((r) => [r.fence, r.state])]).toEqual([1, "working", 1, 0, [[2, "held"]]]);
  });

test("a worker restarted with an intake grant not started leaves it to its start lease, and the sweep requeues it once", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const id = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" }).task.id;
  expect((await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true })).map((g) => g.task.id)).toEqual([`T-${id}`]);
  a.restart();
  await a.w.tick();
  expect(stateOf(h.db, id)).toBe("claimed");
  h.step(START_LEASE + 1);
  expect([h.sweep().requeued, h.sweep().requeued, stateOf(h.db, id)]).toEqual([[id], [], "requeued"]);
});

test("a release still on its way when its worker restarts does not end the task's next claim", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const g = await granted(a);
  const real = a.io.fetch;
  let land!: () => void;
  const late = new Promise<void>((r) => (land = r));
  let sent!: () => void;
  const out = new Promise<void>((r) => (sent = r));
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/release") && (sent(), await late), real(r))) as typeof fetch;
  const giving = a.w.giveBack(g, "test");
  await out;
  a.io.fetch = real;
  a.restart();
  await a.w.tick();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state()]).toEqual([1, "working"]);
  land();
  await giving;
  expect([h.state(), h.count("task.released"), h.count("task.requeued"), a.rows().map((r) => [r.fence, r.state])]).toEqual(["working", 1, 0, [[2, "held"]]]);
});

for (const next of ["is held", "is not started yet", "is not started yet when the worker restarts"])
  test(`a task granted again while its last attempt is still being given back keeps only the new attempt, which ${next}`, async () => {
    const h = nodeSetup();
    const a = h.node("a");
    const g1 = await granted(a);
    // The hub gives g1 back while the node, whose every try fails, still thinks it owes that.
    await cut(a, /(release|exited)$/, async () => {
      await a.w.giveBack(g1, "test");
      expect((await h.send(a.token, "/v1/tasks/T-1/release", { attempt_id: g1.attempt_id, fence: g1.fence, reason: "test" })).status).toBe(200);
      const g2 = await granted(a);
      expect([g2.task.id, g2.fence]).toEqual(["T-1", g1.fence + 1]);
      if (next === "is held") await a.w.hold("acme/web", "gh-1", g2);
    });
    if (next.endsWith("restarts")) {
      a.restart();
      await a.w.tick();
      return void expect([h.state(), h.count("task.released"), a.rows()]).toEqual(["open", 2, []]);
    }
    const from = a.fetched.length;
    const renews = renewals(a);
    await a.w.tick();
    await a.w.tick();
    expect(renews).toEqual([[g1.attempt_id + 1], [g1.attempt_id + 1]]);
    // The old attempt's give-back goes out once, refused both ways, and is dropped.
    expect(calls(a, from)).toEqual(["renew", "tasks/T-1/release", "tasks/T-1/exited", "renew"]);
    expect([h.state(), h.count("task.released"), h.count("task.requeued"), a.rows().map((r) => [r.fence, r.state])]).toEqual(["claimed", 1, 0, next === "is held" ? [[2, "held"]] : []]);
  });

test("a tick waiting on a give-back that then fails renews that grant no more and gives it back itself, once", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const g = await granted(a);
  const renews = renewals(a);
  const real = a.io.fetch;
  let fail!: (e: Error) => void;
  const failing = new Promise<never>((_, no) => (fail = no));
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/release") ? failing : real(r))) as typeof fetch;
  const from = a.fetched.length;
  const giving = a.w.giveBack(g, "test");
  const ticking = a.w.tick();
  await Bun.sleep(20);
  expect(renews).toEqual([]);
  a.io.fetch = real;
  fail(new Error("connection reset"));
  await Promise.all([giving, ticking]);
  await a.w.tick();
  expect([renews, calls(a, from)]).toEqual([[[], []], ["renew", "tasks/T-1/release", "renew"]]);
  expect([h.state(), h.count("task.released")]).toEqual(["open", 1]);
});
