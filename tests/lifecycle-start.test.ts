import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { claim, LEASE, propose, report } from "../src/hub/tasks";
import { fakeTracker, ticket, useTempRoot } from "./helpers";
import { nodeSetup, T0, t1 } from "./lifecycle";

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

test("hub tasks with no ticket start after tracker tickets with a priority and before those without, oldest first", async () => {
  const h = nodeSetup();
  const native = () => propose(h.db, T0, 1, { repo: "acme/web", title: "native" }).task.id;
  native();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 3", refs: [{ system: "github", externalId: "acme/web#3", kind: "ticket" }] });
  native();
  const a = h.node("a");
  a.cfg.maxConcurrent = 9;
  await a.run(fakeTracker({ ready: [{ ...ticket(3), externalId: "acme/web#3" }, { ...t1(), priority: 2 }] }).tr);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6])).toEqual(["acme/web/gh-1", "acme/web/T-2", "acme/web/T-4", "acme/web/gh-3"]);
});

test("an id two trackers both list starts from neither and is logged once", async () => {
  const h = nodeSetup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "native" });
  const a = h.node("a");
  const clash = { ...ticket(2), id: "T-2" };
  await a.run(fakeTracker({ ready: [clash] }).tr);
  await a.run(fakeTracker({ ready: [clash] }).tr);
  expect(a.starts() + a.cmds.filter((c) => c.includes("acme/web/T-2")).length).toBe(0);
  expect(a.logs.filter((l) => l.includes("skip T-2: sources tender, web of different trackers both list it"))).toHaveLength(1);
});

const claims = (a: { io: { fetch: typeof fetch } }) => {
  const sent: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = ((r: Request) => (r.url.endsWith("/claim") && sent.push(decodeURIComponent(new URL(r.url).pathname.split("/")[3]!)), fetch0(r))) as typeof fetch;
  return sent;
};

test("hub tasks waiting on an open task are not tried: 130 of them cost no claim, and the ready ticket starts", async () => {
  const h = nodeSetup();
  const blocker = propose(h.db, T0, 1, { repo: "acme/other", title: "blocker" }).task.id;
  for (let i = 0; i < 130; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `waits ${i}`, needs: [blocker] });
  const a = h.node("a");
  const sent = claims(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent).toEqual(["github:acme/web#1"]);
  expect(a.starts()).toBe(1);
  expect(a.logs.filter((l) => l.includes("rate_limited"))).toEqual([]);
});

test("130 hub tasks the hub refuses cost three claims a pass, so the ready ticket starts and the held lease still renews", async () => {
  const pace = { on: false };
  const h = nodeSetup(undefined, (repo) => (pace.on && repo === "acme/api" ? { maxInReview: 0 } : {}));
  for (let i = 0; i < 130; i++) propose(h.db, T0, 1, { repo: "acme/api", title: `refused ${i}` });
  const a = h.node("a");
  a.cfg.repos["acme/api"] = { ...a.cfg.repos["acme/web"]! };
  a.cfg.maxConcurrent = 4;
  pace.on = true;
  const sent = claims(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent).toEqual(["tender:T-2", "tender:T-3", "tender:T-4", "github:acme/web#1"]);
  expect(a.starts()).toBe(1);
  expect(a.logs.filter((l) => l.includes("the rest wait for the next"))).toEqual(["[tender] acme/api: the hub refused 3 hub tasks this pass; the rest wait for the next"]);
  a.live.wins = ["acme/web/gh-1"];
  for (let i = 0; i < 3; i++) {
    h.step(60_000);
    await a.run(fakeTracker({ inProgress: [t1()] }).tr);
    await a.w.tick();
  }
  expect(a.logs.filter((l) => l.includes("rate_limited") || l.includes("renew"))).toEqual([]);
  expect(h.db.query("SELECT state, lease_expires_at - ? AS left FROM tasks WHERE id = 1").get(h.now())).toMatchObject({ state: "claimed", left: LEASE });
});

test("refused tracker tickets do not count toward the hub task cap: a hub task in the same repo still starts", async () => {
  const h = nodeSetup();
  const id = propose(h.db, T0, 1, { repo: "acme/web", title: "native" }).task.id;
  const a = h.node("a");
  a.cfg.maxConcurrent = 9;
  await a.run(fakeTracker({ ready: [5, 6, 7].map((n) => ({ ...ticket(n), externalId: `acme/web#${n}`, priority: 1 })) }).tr);
  expect(a.cmds.some((c) => c.includes(`acme/web/T-${id}`))).toBe(true);
});

test("a claim the hub refuses for its write rate ends the pass's claims", async () => {
  const h = nodeSetup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  const a = h.node("a");
  a.cfg.maxConcurrent = 4;
  const sent: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    if (!r.url.endsWith("/claim")) return fetch0(r);
    sent.push(r.url);
    return Response.json({ error: { code: "rate_limited", message: "more than 120 writes a minute" } }, { status: 429 });
  }) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1(), { ...ticket(2), externalId: "acme/web#2" }] }).tr);
  expect(sent).toHaveLength(1);
});

test("maxInReview counts only this node's hub tasks in review", async () => {
  const h = nodeSetup();
  const other = propose(h.db, T0, 1, { repo: "acme/web", title: "theirs" }).task.id;
  const b = h.node("b");
  const bId = h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'b'").get()!.id;
  const c = claim(h.db, T0, bId, other);
  report(h.db, T0, bId, { taskId: other, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/9" });
  void b;
  const a = h.node("a");
  a.cfg.maxInReview = 1;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
});
