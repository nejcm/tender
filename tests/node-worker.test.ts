import { expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../src/config/config";
import { canonCache } from "../src/forges/github";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { readBlockers } from "../src/hub/intake";
import { drain, notifyOwners, type Route } from "../src/hub/outbox";
import { claim, LEASE, propose, sweep, unpark } from "../src/hub/tasks";
import { START_LEASE } from "../src/protocol";
import { LOCAL_HUB, NODE_DB } from "../src/node/client";
import { RENEW_MS, STOP_MS, worker } from "../src/node/worker";
import { pass } from "../src/pass";
import type { Ticket, Tracker } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { config, fakeApp, fakeIo, fakeTracker, noPr, raw, root, ticket, useTempRoot, windowsOut, nodeStore } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1 = (): Ticket => ({ ...ticket(1), externalId: "acme/web#1" });
const NEW = "tmux new-window -d -t =tender: -n acme/web/gh-1";

const setup = () => {
  let clock = T0;
  let renewed = 0;
  let beats = 0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const cur = { tr: undefined as Tracker | undefined };
  const marker = /\n\ntender-hub: T-\d+ \S+$/;
  const unmarked = (tr: Tracker) => Object.fromEntries(Object.entries(tr).map(([k, v]) => [k, typeof v === "function" ? (...a: unknown[]) => v(...a.map((x) => (typeof x === "string" ? x.replace(marker, "") : x))) : v])) as Tracker;
  const route: Route = (s, id) => {
    const n = s === "github" && cur.tr && /^acme\/web#(\d+)$/.exec(id)?.[1];
    return n ? { tracker: unmarked(cur.tr!), ticket: { ...ticket(Number(n)), externalId: id }, label: "needs-human" } : undefined;
  };
  const api = hub(db, () => clock, [], () => {}, undefined, undefined, undefined, route, fakeApp());
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const send = async (token: string, path: string, body: object = {}) => {
    const res = await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const node = (name: string, interactive = false, over: object = {}, local = false) => {
    const ws = join(root, name);
    mkdirSync(ws, { recursive: true });
    const token = redeem(db, T0, newAgent(db, T0, name, undefined, { interactive })).token;
    writeFileSync(join(ws, "token"), token);
    const parsed = config({ workspaceRoot: ws, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` }, ...over });
    const cfg = local ? { ...parsed, node: { ...parsed.node!, hub: LOCAL_HUB, local: true as const } } : parsed;
    const live = { wins: [] as string[], pr: "", clone: 0, kill: 0, listFail: false, drop: "", down: false, view: undefined as object | undefined, files: "", noForge: false };
    const f = fakeIo((a) => {
      if (a[1] === "repo" && a[2] === "view" && live.noForge) return { code: 1, err: "gh: HTTP 502" };
      if (a[1] === "list-windows") return live.listFail ? { code: 1, err: "server busy" } : windowsOut(live.wins);
      if (a[1] === "kill-window" && live.kill) return { code: live.kill, err: "kill failed" };
      if (a.includes("clone") && live.clone) return { code: live.clone, err: "clone failed" };
      if (a[1] === "pr" && a[2] === "view" && live.view) return { out: JSON.stringify(live.view) };
      if (a[1] === "api" && a[2] === "--paginate" && live.files) return { out: live.files };
      if (a[1] === "pr" && live.pr) return { out: JSON.stringify([{ url: live.pr, state: "OPEN" }]) };
      return a[5] === "--quiet" ? { code: 1 } : noPr(a);
    });
    // `drop`: the hub handles the call and its answer is lost; `down`: the hub is unreachable.
    f.io.fetch = (async (r: Request) => {
      if (live.down) throw new Error("connection refused");
      const renew = new URL(r.url).pathname.endsWith("/renew") && ((await r.clone().json()) as { holds: unknown[] }).holds.length;
      const res = await api.fetch(r);
      // An empty renew is an idle runner's heartbeat, not a renew.
      if (res.status === 200 && renew !== false) renew ? renewed++ : beats++;
      if (live.drop && new URL(r.url).pathname.endsWith(live.drop)) throw new Error("timeout: answer lost");
      return res;
    }) as typeof fetch;
    const ndb = nodeStore(join(ws, NODE_DB));
    const w = worker({ ...cfg, node: cfg.node! }, f.io, ndb);
    const run = async (tr: Tracker) => {
      cur.tr = tr;
      await readBlockers(db, () => clock, route, () => {});
      await pass(cfg, f.io, w, "/tender");
      notifyOwners(db, clock);
      await drain(db, () => clock, route, () => {});
    };
    const hold = () => ndb.query<{ attempt_id: number; fence: number; state: string }, []>("SELECT attempt_id, fence, state FROM attempts").get()!;
    // The same node.db and token under a new worker, as after `tender runner run` restarts.
    const restart = () => worker({ ...cfg, node: cfg.node! }, f.io, ndb);
    return { ...f, w, live, run, token, hold, restart, ndb, starts: () => f.cmds.filter((c) => c.startsWith(NEW)).length };
  };
  const count = (kind: string) => db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = ?").get(kind)!.n;
  const renews = () => renewed;
  const heartbeats = () => beats;
  const state = () => db.query<{ state: string }, []>("SELECT state FROM tasks WHERE id = 1").get()!.state;
  return { db, api, owner, send, node, count, renews, heartbeats, state, step: (ms: number) => (clock += ms), sweep: () => sweep(db, clock) };
};

test("two worker nodes racing for one ready ticket start exactly one session, every run", async () => {
  for (let i = 0; i < 10; i++) {
    const h = setup();
    const [a, b] = [h.node(`a${i}`), h.node(`b${i}`)];
    const [ta, tb] = [fakeTracker({ ready: [t1()] }), fakeTracker({ ready: [t1()] })];
    await Promise.all([a.run(ta.tr), b.run(tb.tr)]);
    expect(a.starts() + b.starts()).toBe(1);
    expect([...ta.calls, ...tb.calls]).toEqual(["claim gh-1"]);
      expect(h.count("task.claimed")).toBe(1);
  }
});

test("a dead session's report requeues its task at once and only once", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
  const tr = fakeTracker({ inProgress: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual(["comment gh-1 T-1: its session ended without a PR or a report; it was requeued for another try"]);
  expect(h.count("task.requeued")).toBe(1);
  expect(a.hold().state).toBe("ended");
  h.step(3 * LEASE);
  h.sweep();
  const b = h.node("b");
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  expect(b.starts()).toBe(1);
  await a.run(tr.tr);
  expect([a.starts(), h.count("task.requeued")]).toEqual([1, 1]);
});

test("a killed worker's task is requeued once after the grace period, and its old attempt's PR report and tracker write are refused", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const old = a.hold();
  h.step(LEASE);
  h.sweep();
  expect([h.state(), h.count("task.requeued")]).toEqual(["orphaned", 0]);
  h.step(2 * LEASE);
  h.sweep();
  h.sweep();
  expect(h.count("task.requeued")).toBe(1);
  const b = h.node("b");
  const tb = fakeTracker({ inProgress: [t1()] });
  await b.run(tb.tr);
  expect(b.starts()).toBe(1);
  expect(tb.calls).toEqual(["claim gh-1"]);

  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  const tr = fakeTracker({ inProgress: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual([]);
  expect(a.cmds).toContain("tmux kill-window -t @0");
  expect(a.hold().state).toBe("lost");
  expect(h.db.query("SELECT 1 FROM external_refs WHERE system = 'pr'").all()).toEqual([]);
  expect((await h.send(a.token, "/v1/tasks/T-1/tracker", { attempt_id: old.attempt_id, fence: old.fence, op: "park" })).body.error).toBe("fence_stale");
  await a.run(fakeTracker({ inProgress: [t1()], inReview: [t1()] }).tr);
  expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(1);
});

test("a requeued task restarts from in progress; its fourth dead session blocks it and alerts the owner once until reopened", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  const progress = () => fakeTracker({ inProgress: [t1()] });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.run(progress().tr);
  expect([h.state(), h.count("task.requeued")]).toEqual(["orphaned", 1]);
  for (const n of [b, a, b]) {
    await n.run(progress().tr);
    await n.run(progress().tr);
  }
  expect([a.starts(), b.starts()]).toEqual([2, 2]);
  expect([h.state(), h.count("task.requeued"), h.count("alert.retries_exhausted")]).toEqual(["blocked", 3, 1]);
  expect(h.db.query("SELECT subject_id, json_extract(data, '$.cause') AS cause, json_extract(data, '$.end_reason') AS end_reason FROM events WHERE kind = 'alert.retries_exhausted'").get()).toEqual({ subject_id: 1, cause: "retries_exhausted", end_reason: "session_dead" });
  await Promise.all([a.run(progress().tr), b.run(progress().tr)]);
  expect(a.starts() + b.starts()).toBe(4);

  expect((await h.send(b.token, "/v1/tasks/T-1/reopen")).body.error).toBe("forbidden");
  expect((await h.send(h.owner, "/v1/tasks/T-1/reopen")).status).toBe(200);
  await a.run(progress().tr);
  expect(a.starts()).toBe(3);
  await a.run(progress().tr);
  expect([h.state(), h.count("task.requeued"), h.count("alert.retries_exhausted")]).toEqual(["orphaned", 4, 1]);
});

test("a reported attempt stays its node's only while the hub task is in review: a canceled or blocked one is stopped", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state()]).toEqual(["ended", "in_review"]);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  const tr = fakeTracker({ inReview: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual([]);
  expect(a.cmds).toContain("tmux kill-window -t @0");

  const g = setup();
  const [b, c] = [g.node("b"), g.node("c")];
  const progress = () => fakeTracker({ inProgress: [t1()] });
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  await b.run(progress().tr);
  for (const n of [c, b, c]) {
    await n.run(progress().tr);
    await n.run(progress().tr);
  }
  expect(g.state()).toBe("blocked");
  c.live.pr = "https://pr/1";
  const tc = progress();
  await c.run(tc.tr);
  expect(tc.calls).toEqual([]);
  expect(c.hold().state).toBe("lost");
});

test("a worker sends its merge file with the PR report and leaves merging and done to the hub's gate", async () => {
  const h = setup();
  const a = h.node("a", false, { repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const merge = JSON.stringify({ confidence: "high", critical: false, reviewed: true, reviewer: "gpt-5", reason: "small fix" });
  mkdirSync(join(root, "a/acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(root, "a/acme/web/gh-1/.tender/run/merge.json"), merge);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://github.com/acme/web/pull/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(h.db.query<{ m: string }, []>("SELECT json_extract(data, '$.merge') AS m FROM events WHERE kind = 'task.in_review'").get()!.m).toBe(merge);
  a.live.view = { number: 1, url: "https://github.com/acme/web/pull/1", state: "MERGED", isDraft: false, isCrossRepository: false, baseRefName: "main", headRefOid: "a".repeat(40), mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1, statusCheckRollup: [], labels: [] };
  const tr = fakeTracker({ inReview: [t1()] });
  await a.run(tr.tr);
  expect([h.state(), tr.calls.filter((c) => c.startsWith("done")), a.cmds.filter((c) => c.startsWith("gh pr merge"))]).toEqual(["in_review", [], []]);
});

test("a worker sends its merge file again once it changes while the task is in review", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const run = join(root, "a/acme/web/gh-1/.tender/run");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "merge.json"), "first");
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://github.com/acme/web/pull/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const sent = () => h.db.query<{ m: string | null }, []>("SELECT json_extract(data, '$.merge') AS m FROM events WHERE kind = 'task.in_review' ORDER BY id").all().map((e) => e.m);
  writeFileSync(join(run, "merge.json"), "second");
  await a.run(fakeTracker({ inReview: [t1()] }).tr);
  await a.run(fakeTracker({ inReview: [t1()] }).tr);
  expect([h.state(), sent()]).toEqual(["in_review", ["first", "second"]]);
});

test("a parked in-progress ticket whose task was requeued is not restarted", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(h.state()).toBe("orphaned");
  h.db.run(`UPDATE tasks SET labels = '["needs-human"]' WHERE id = 1`);
  await b.run(fakeTracker({ inProgress: [{ ...t1(), labels: ["needs-human"] }] }).tr);
  expect([b.starts(), h.state()]).toEqual([0, "orphaned"]);
});

test("a claim lost on renew drops <ID>.parked with the session, though no listing shows the ticket", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  const mark = join(root, "a", "acme/web", "gh-1.parked");
  writeFileSync(mark, JSON.stringify({ reason: "label", since: 1 }));
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  await a.w.tick();
  expect(a.logs).toContainEqual(expect.stringMatching(/^stopped acme\/web\/gh-1: T-1 lease lost/));
  expect(existsSync(mark)).toBe(false);
});

test("a claim lost on renew drops <ID>.parked even when the exit proof's answer is lost", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  const mark = join(root, "a", "acme/web", "gh-1.parked");
  writeFileSync(mark, JSON.stringify({ reason: "label", since: 1 }));
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.drop = "/exited";
  await a.w.tick();
  expect(a.logs).toContainEqual(expect.stringMatching(/^stop acme\/web\/gh-1 failed: timeout/));
  expect(existsSync(mark)).toBe(false);
});

test("a renew refused with fence_stale stops the session on that tick; a dead window is not renewed", async () => {
  expect(RENEW_MS).toBeLessThanOrEqual(LEASE / 5);
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.w.tick();
  expect(h.renews()).toBe(0);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  expect(h.renews()).toBe(1);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  await a.w.tick();
  expect(a.cmds).toContain("tmux kill-window -t @0");
  expect(a.logs).toContainEqual(expect.stringMatching(/^stopped acme\/web\/gh-1: T-1 lease lost: hub: fence_stale/));
  const tr = fakeTracker({ inProgress: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual([]);
});

test("an owner cancel stops a working session and its node acks the stop once, within one renew interval", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const canceledAt = h.step(1000);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  h.step(RENEW_MS);
  await a.w.tick();
  expect(a.cmds).toContain("tmux kill-window -t @0");
  expect(a.hold().state).toBe("lost");
  const acks = () => h.db.query<{ at: string; actor_id: number; data: string }, []>("SELECT at, actor_id, data FROM events WHERE kind = 'task.stopped'").all();
  expect(acks()).toHaveLength(1);
  expect(Date.parse(acks()[0]!.at) - canceledAt).toBeLessThanOrEqual(RENEW_MS);
  expect(JSON.parse(acks()[0]!.data)).toEqual({ attempt_id: 1, fence: 1 });
  const hold = { attempt_id: 1, fence: 1 };
  expect((await h.send(a.token, "/v1/tasks/T-1/exited", hold)).status).toBe(200);
  expect((await h.send(b.token, "/v1/tasks/T-1/exited", hold)).body.error).toBe("fence_stale");
  expect([acks().length, h.state()]).toEqual([1, "canceled"]);
});

test("a start that fails gives its hub claim back", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.clone = 128;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(0);
  expect([h.state(), h.count("task.released")]).toEqual(["open", 1]);
});

test("a claimed session's clone gets a pre-push hook naming the areas other tasks hold", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Rework api" });
  claim(h.db, T0, 1, 2, false, { paths: ["src/api/**"], mode: "exclusive" });
  const a = h.node("a");
  mkdirSync(join(root, "a", "acme", "web", "gh-1", ".git"), { recursive: true });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
  const hook = join(root, "a", "acme", "web", "gh-1", ".git", "hooks", "pre-push");
  expect(readFileSync(hook, "utf8")).toContain("grep -Ei -e '^src/api/.*$'");
  expect(statSync(hook).mode & 0o100).toBe(0o100);
});

test("an interactive node starts only tasks reserved for its owner, and a worker node leaves those alone", async () => {
  const h = setup();
  const t2 = { ...ticket(2), externalId: "acme/web#2" };
  propose(h.db, T0, 1, { repo: "acme/web", title: "Mine", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }], reservedFor: 1 });
  const [laptop, vps] = [h.node("laptop", true), h.node("vps")];
  const tv = fakeTracker({ ready: [t2] });
  await vps.run(tv.tr);
  expect([vps.starts(), tv.calls]).toEqual([1, ["claim gh-1"]]);
  const tr = fakeTracker({ ready: [t2] });
  await laptop.run(tr.tr);
  expect([vps, laptop].map((n) => n.cmds.filter((c) => c.startsWith("tmux new-window -d -t =tender: -n acme/web/gh-2")).length)).toEqual([0, 1]);
  expect([laptop.starts(), tr.calls, h.count("task.claimed")]).toEqual([0, ["claim gh-2"], 2]);
});

test("a worker leaves alone the in-progress and in-review tickets another worker claimed", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  expect(b.starts()).toBe(1);
  const tr = fakeTracker({ inProgress: [t1()], inReview: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual([]);
  expect(a.cmds.filter((c) => c.startsWith("gh pr"))).toEqual([]);
  expect(h.count("task.requeued")).toBe(0);
});

test("a canceled attempt is stopped and acked before it looks for, opens or syncs a PR", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.pr = "https://pr/1";
  const seen = a.cmds.length;
  const tr = fakeTracker({ inProgress: [t1()] });
  await a.run(tr.tr);
  expect(tr.calls).toEqual([]);
  expect(a.cmds.slice(seen).filter((c) => c.startsWith("gh pr"))).toEqual([]);
  expect([h.count("task.stopped"), a.hold().state]).toEqual([1, "ended"]);
});

test("a renew racing a report never stops the reported session", async () => {
  for (let i = 0; i < 10; i++) {
    const h = setup();
    const a = h.node(`a${i}`);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const [, reported] = await Promise.all([a.w.tick(), a.w.report("acme/web", "gh-1", "https://pr/1")]);
    await a.w.tick();
    expect([reported, a.hold().state]).toEqual([true, "ended"]);
    expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toEqual([]);
  }
});

test("a stop that fails keeps the claim held, so the next tick stops it again", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.kill = 1;
  await a.w.tick();
  expect(a.hold().state).toBe("held");
  expect(a.logs).toContainEqual(expect.stringMatching(/^stop acme\/web\/gh-1 failed: /));
  a.live.kill = 0;
  await a.w.tick();
  expect(a.hold().state).toBe("lost");
});

test("an orphaned task's holder revives it with its next renew; once the hub requeued it, the renew is refused and the session stopped", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  h.step(LEASE);
  h.sweep();
  await a.w.tick();
  expect([a.hold().state, h.state(), h.count("task.revived")]).toEqual(["held", "working", 1]);
  h.step(LEASE);
  h.sweep();
  h.step(3 * LEASE);
  h.sweep();
  await a.w.tick();
  expect([a.hold().state, h.state(), h.count("task.requeued"), a.cmds.filter((c) => /kill-window/.test(c))]).toEqual(["lost", "orphaned", 1, ["tmux kill-window -t @0"]]);
});

test("a pass that reaches the hub before the renew keeps a session whose claim lapsed: its orphan is revived, and its refused report renews the lease and goes through", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const kills = () => a.cmds.filter((c) => /kill-window/.test(c));
  h.step(LEASE);
  h.sweep();
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state(), h.count("task.revived"), h.count("alert.session_dead"), kills()]).toEqual(["held", "working", 1, 0, []]);
  h.step(LEASE + 1);
  a.live.pr = "https://github.com/acme/web/pull/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state(), h.count("alert.session_dead"), kills()]).toEqual(["ended", "in_review", 0, []]);
});

test("a resume of a hand-off whose claim was orphaned meanwhile renews it and opens, rather than stopping it", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  h.step(LEASE);
  h.sweep();
  let opened = 0;
  expect([await a.w.resumed("acme/web", "gh-1", async () => void opened++), opened, a.hold().state, h.state(), h.count("task.revived")]).toEqual([true, 1, "held", "working", 1]);
});

test("a renew answered after the stop timer stopped the session still ends the claim, so a revived claim never outlives its session", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const real = a.io.fetch;
  let renews = 0;
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/renew") && renews++ === 0) return Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "working" }] });
    if (new URL(r.url).pathname.endsWith("/renew")) await Bun.sleep(300);
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  await a.w.tick();
  await Bun.sleep(50);
  expect([a.hold().state, a.cmds.includes("tmux kill-window -t @0"), h.count("task.requeued")]).toEqual(["lost", true, 1]);
});

test("a report the hub took whose answer was lost keeps its session, found by the next renew or pass; the hub moved the ticket to review with the report", async () => {
  for (const finder of ["tick", "pass"]) {
    const h = setup();
    const a = h.node(`a-${finder}`);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    a.live.pr = "https://pr/1";
    const started = a.cmds.length;
    const tr = fakeTracker({ inProgress: [t1()] });
    a.live.drop = "/report";
    await a.run(tr.tr);
    a.live.drop = "";
    expect([h.state(), a.hold().state, tr.calls]).toEqual(["in_review", "held", ["review gh-1 PR: https://pr/1"]]);
    if (finder === "tick") await a.w.tick();
    await a.run(tr.tr);
    expect([a.hold().state, tr.calls]).toEqual(["ended", ["review gh-1 PR: https://pr/1"]]);
    expect(a.cmds.slice(started).filter((c) => /kill/.test(c))).toEqual([]);
  }
});

test("a claim whose answer was lost is sent again with its key, so the hub replays it and the session starts", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  expect([h.state(), a.starts()]).toEqual(["claimed", 0]);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.claimed"), a.hold().state]).toEqual([1, 1, "held"]);
});

test("a pull passes over a paused task and grants it once a human unparks it", async () => {
  const h = setup();
  const a = h.node("a");
  h.db.run("UPDATE tasks SET paused = 1 WHERE id = 1");
  const pull = () => a.w.next({ max: 1, repos: ["acme/web"] });
  expect(await pull()).toEqual([]);
  unpark(h.db, T0, 1, 1);
  expect((await pull()).map((g) => g.task.id)).toEqual(["T-1"]);
  expect(h.state()).toBe("claimed");
});

test("a claim is renewed while its session still starts, with no window yet", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  expect(await a.w.hold("acme/web", "gh-1", g!)).toEqual({ taken: [] });
  await a.w.tick();
  expect(h.renews()).toBe(1);
  a.w.started("acme/web", "gh-1");
  await a.w.tick();
  expect(h.renews()).toBe(1);
});

test("a pull whose answer was lost is sent again unchanged but for its wait, so the hub replays its grant; a stored refusal is not", async () => {
  const h = setup();
  const a = h.node("a");
  const sent: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/claim-next") && sent.push(`${r.headers.get("idempotency-key")} ${await r.clone().text()}|${new URL(r.url).search}`), fetch0(r))) as typeof fetch;
  a.live.drop = "/claim-next";
  expect(await a.w.next({ max: 2, repos: ["acme/web"], wait: 0.01 })).toEqual([]);
  a.live.drop = "";
  expect((await a.w.next({ max: 1, repos: ["acme/web"] })).map((g) => g.task.id)).toEqual(["T-1"]);
  expect([sent[0]!.split("|")[0] === sent[1]!.split("|")[0], sent.map((x) => x.split("|")[1]), h.count("task.claimed")]).toEqual([true, ["?wait=0.01", ""], 1]);
  expect(await a.w.next({ max: 0, repos: ["acme/web"] })).toEqual([]);
  await a.w.next({ max: 1, repos: ["acme/web"] });
  expect(sent.at(-1)).toContain('"max":1');
});

test("a pull refused before the hub ran it (429) leaves nothing to resend: the next pull asks anew", async () => {
  const h = setup();
  const a = h.node("a");
  const bodies: string[] = [];
  const fetch0 = a.io.fetch;
  let limited = true;
  a.io.fetch = (async (r: Request) => {
    if (!new URL(r.url).pathname.endsWith("/claim-next")) return fetch0(r);
    bodies.push(await r.clone().text());
    return limited ? Response.json({ error: "rate_limited", message: "slow down" }, { status: 429 }) : fetch0(r);
  }) as typeof fetch;
  expect(await a.w.next({ max: 1, repos: ["acme/api"] })).toEqual([]);
  limited = false;
  expect((await a.w.next({ max: 2, repos: ["acme/web"] })).map((g) => g.task.id)).toEqual(["T-1"]);
  expect(JSON.parse(bodies[1]!)).toEqual({ max: 2, repos: ["acme/web"], skip: [] });
  expect(h.count("task.claimed")).toBe(1);
});

test("a give-back that never reached the hub is sent again before the next pull; one refused for a lapsed lease falls back to proof of exit, which gives it back", async () => {
  const h = setup();
  const a = h.node("a");
  const fetch0 = a.io.fetch;
  let cut = true;
  a.io.fetch = (async (r: Request) => {
    if (cut && new URL(r.url).pathname.endsWith("/release")) throw new Error("connection refused");
    return fetch0(r);
  }) as typeof fetch;
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.giveBack(g!, "window open");
  expect(h.state()).toBe("claimed");
  cut = false;
  expect(await a.w.next({ max: 1, repos: ["acme/other"] })).toEqual([]);
  expect([h.state(), h.count("task.released")]).toEqual(["open", 1]);
  const b = h.node("b");
  const [g2] = await b.w.next({ max: 1, repos: ["acme/web"] });
  h.step(LEASE + 1);
  await b.w.giveBack(g2!, "window open");
  expect([h.count("task.released"), h.count("task.requeued"), h.count("alert.session_dead")]).toEqual([2, 0, 0]);
  expect((await a.w.next({ max: 1, repos: ["acme/web"] })).map((x) => x.task.id)).toEqual(["T-1"]);
});

test("a give-back sent again waits at most 5 s on a hub that never answers", async () => {
  const h = setup();
  const a = h.node("a");
  const fetch0 = a.io.fetch;
  let hang = false;
  a.io.fetch = (async (r: Request) => {
    if (!new URL(r.url).pathname.endsWith("/release")) return fetch0(r);
    if (!hang) throw new Error("connection refused");
    return new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
  }) as typeof fetch;
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.giveBack(g!, "window open");
  hang = true;
  const t0 = Date.now();
  await a.w.next({ max: 1, repos: ["acme/other"] });
  expect(Date.now() - t0).toBeLessThan(7000);
}, 10_000);

test("a replayed grant whose lease lapsed is renewed while the hub has not requeued it; once requeued it is not started, with no alert", async () => {
  for (const swept of [false, true]) {
    const h = setup();
    const a = h.node("a");
    a.live.drop = "/claim-next";
    await a.w.next({ max: 1, repos: ["acme/web"] });
    a.live.drop = "";
    h.step(LEASE + 1);
    if (swept) h.sweep();
    expect([(await a.w.next({ max: 1, repos: ["acme/web"] })).map((g) => g.task.id), h.state(), h.count("alert.session_dead")]).toEqual([swept ? [] : ["T-1"], swept ? "orphaned" : "claimed", 0]);
  }
});

test("a session whose claim went unrenewed (hub down) is stopped before the hub may requeue it; proof of exit follows once the hub answers", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.down = true;
  const started = a.cmds.length;
  const now = Date.now();
  try {
    // The hub requeues a working claim 2 leases after it lapses; the worker stops it STOP_MS before.
    setSystemTime(now + 3 * LEASE - RENEW_MS);
    await a.w.tick();
    expect(a.cmds.slice(started).filter((c) => /kill/.test(c))).toEqual([]);
    setSystemTime(now + 3 * LEASE - STOP_MS);
    await a.w.tick();
    expect(a.cmds).toContain("tmux kill-window -t @0");
    expect(a.hold().state).toBe("held");
    a.live.down = false;
    a.live.wins = [];
    h.step(LEASE);
    h.sweep();
    await a.run(fakeTracker({ inProgress: [t1()] }).tr);
    expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "orphaned", 1]);
  } finally {
    setSystemTime();
  }
});

test("a lost lease is not reported as exited while tmux cannot list windows", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.listFail = true;
  await a.w.tick();
  expect(a.hold().state).toBe("held");
  expect(a.logs).toContainEqual(expect.stringMatching(/^stop acme\/web\/gh-1 failed: tmux windows unknown/));
  a.live.listFail = false;
  await a.w.tick();
  expect([a.hold().state, a.cmds.includes("tmux kill-window -t @0")]).toEqual(["lost", true]);
});

test("a worker reports working once the session window opens, ending its start lease; one whose answer was lost is not sent again, as the hub's lease shows it landed", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.drop = "/report";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  expect([a.starts(), h.state(), h.count("task.working"), h.db.query("SELECT lease_expires_at FROM tasks").get()]).toEqual([1, "working", 1, { lease_expires_at: T0 + LEASE }]);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  await a.w.tick();
  expect(h.count("task.working")).toBe(1);
});

test("a worker's startup call lists the claims it holds before its first pull, once; one that fails is sent again before the next pull", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.down = true;
  expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
  a.live.down = false;
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  await a.w.next({ max: 1, repos: ["acme/web"] });
  expect(h.db.query("SELECT body FROM idempotency WHERE body LIKE '{\"requeued\":%'").all()).toEqual([{ body: '{"requeued":[]}' }]);
  expect(h.state()).toBe("claimed");
});

test("a worker's first tick sends its startup call, so a runner at capacity that never pulls still frees the claims it no longer holds", async () => {
  const h = setup();
  const a = h.node("a");
  expect((await h.send(a.token, "/v1/tasks/T-1/claim")).status).toBe(200);
  a.live.down = true;
  await a.w.tick();
  a.live.down = false;
  expect(h.state()).toBe("claimed");
  await a.w.tick();
  expect([h.state(), h.count("task.released")]).toEqual(["open", 1]);
});

test("every grant of a batch is renewed by the tick until it is held or given back, so none lapses as never started while another starts", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await readBlockers(h.db, () => T0, () => undefined, () => {});
  h.db.run("UPDATE tasks SET blocked = NULL");
  const a = h.node("a");
  const grants = await a.w.next({ max: 2, repos: ["acme/web"] });
  expect(grants.length).toBe(2);
  await a.w.hold("acme/web", "gh-1", grants[0]!);
  const now = Date.now();
  try {
    for (const ms of [RENEW_MS, 2 * RENEW_MS]) {
      setSystemTime(now + ms);
      h.step(RENEW_MS);
      await a.w.tick();
    }
    h.step(START_LEASE - 2 * RENEW_MS);
    expect(h.sweep().requeued).toEqual([]);
    await a.w.giveBack(grants[1]!, "test");
    const before = h.renews();
    setSystemTime(now + 3 * RENEW_MS);
    await a.w.tick();
    expect(h.renews()).toBe(before + 1);
  } finally {
    setSystemTime();
  }
});

test("a working report refused for now (429) is sent again; a restarted worker reports every held claim still claimed again; an answered question puts its task back working", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/report") ? Response.json({ error: "rate_limited", message: "slow down" }, { status: 429 }) : real(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.io.fetch = real;
  expect([a.starts(), h.state()]).toEqual([1, "claimed"]);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  expect(h.state()).toBe("working");

  h.db.run("UPDATE tasks SET state = 'claimed'");
  await a.restart().tick();
  expect([h.state(), h.count("task.working")]).toEqual(["working", 2]);

  h.db.run("UPDATE tasks SET state = 'claimed'");
  const b = a.restart();
  await b.ask("acme/web", "gh-1", "Which DB?");
  let reports = 0;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/report") && reports++, real(r))) as typeof fetch;
  for (const _ of [1, 2, 3]) await b.tick();
  expect([h.state(), h.count("task.working"), reports]).toEqual(["blocked", 2, 0]);
  expect((await h.send(h.owner, "/v1/asks/1/answer", { answer: "Postgres" })).status).toBe(200);
  await b.tick();
  expect([h.state(), h.count("task.working")]).toEqual(["working", 2]);
});

test("a session whose working report never landed is stopped after a start lease unrenewed, as the hub requeues it then", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/report") ? Promise.reject(new Error("timeout")) : real(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.io.fetch = real;
  expect(h.state()).toBe("claimed");
  a.live.wins = ["acme/web/gh-1"];
  a.live.down = true;
  const now = Date.now();
  try {
    setSystemTime(now + START_LEASE);
    await a.w.tick();
    expect(a.cmds).toContain("tmux kill-window -t @0");
  } finally {
    setSystemTime();
  }
});

test("a held working claim whose clone is gone is stopped with proof of exit, not left refused by release", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([h.state(), existsSync(join(root, "a", "acme/web/gh-1"))]).toEqual(["working", true]);
  rmSync(join(root, "a", "acme/web/gh-1"), { recursive: true, force: true });
  await expect(a.w.check({ ...t1(), repo: "acme/web" })).resolves.toBeUndefined();
  expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "orphaned", 1]);
});

test("a repo whose forge lookup fails is left out of the pull for a minute, so a forge outage gives nothing back", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.noForge = true;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.claimed"), h.count("task.released"), h.state()]).toEqual([0, 0, 0, "open"]);
  a.live.noForge = false;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(0);
  canonCache.clear();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
});

test("a pull racing the tick sends one startup call and claims only once it lands, so the startup never frees the new claim", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  let startups = 0;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname === "/v1/startup" && startups++, real(r))) as typeof fetch;
  a.live.down = true;
  await a.w.tick();
  a.live.down = false;
  const [grants] = await Promise.all([a.w.next({ max: 1, repos: ["acme/web"] }), a.w.tick()]);
  expect(startups).toBe(2);
  expect(grants.map((g) => g.task.id)).toEqual(["T-1"]);
  expect([h.state(), h.count("task.released")]).toEqual(["claimed", 0]);
});

test("a batch grant's renew moves its time, and a stale renew refused never drops the task's newer grant", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  const now = Date.now();
  try {
    setSystemTime(now + RENEW_MS);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  expect(g!.at).toBeGreaterThanOrEqual(now + RENEW_MS);
  const real = a.io.fetch;
  let g2: Awaited<ReturnType<typeof a.w.next>>[number] | undefined;
  a.io.fetch = (async (r: Request) => {
    if (!g2 && new URL(r.url).pathname.endsWith("/renew")) {
      expect((await h.send(a.token, "/v1/tasks/T-1/release", { attempt_id: g!.attempt_id, fence: g!.fence, reason: "test" })).status).toBe(200);
      [g2] = await a.w.next({ max: 1, repos: ["acme/web"] });
    }
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  a.io.fetch = real;
  expect(g2!.attempt_id).not.toBe(g!.attempt_id);
  const before = h.renews();
  await a.w.tick();
  expect(h.renews()).toBe(before + 1);
});

test("a give-back that got no answer is sent again by the tick, so a runner that pulls no more never lets it lapse as never started", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await readBlockers(h.db, () => T0, () => undefined, () => {});
  h.db.run("UPDATE tasks SET blocked = NULL");
  const a = h.node("a");
  const grants = await a.w.next({ max: 2, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", grants[0]!);
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/release") ? Promise.reject(new Error("timeout")) : real(r))) as typeof fetch;
  await a.w.giveBack(grants[1]!, "test");
  a.io.fetch = real;
  expect(h.count("task.released")).toBe(0);
  await a.w.tick();
  expect(h.count("task.released")).toBe(1);
});

const batch = async (h: ReturnType<typeof setup>, n: number) => {
  for (let i = 2; i <= n; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `Fix thing ${i}`, refs: [{ system: "github", externalId: `acme/web#${i}`, kind: "ticket" }] });
  await readBlockers(h.db, () => T0, () => undefined, () => {});
  h.db.run("UPDATE tasks SET blocked = NULL");
};

test("a worker restarted while the hub is down keeps a working session until near the hub's requeue, from the deadline node.db kept", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).toBe("working");
  a.live.wins = ["acme/web/gh-1"];
  a.live.down = true;
  const b = a.restart();
  const now = Date.now();
  try {
    for (const ms of [1000, RENEW_MS + 1000, START_LEASE + RENEW_MS]) {
      setSystemTime(now + ms);
      await b.tick();
    }
    expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual([]);
    setSystemTime(now + 3 * LEASE);
    await b.tick();
    expect(a.cmds).toContain("tmux kill-window -t @0");
  } finally {
    setSystemTime();
  }
});

test("a worker restarted after its claim's start lease ran out, with the hub down, stops the session at its first tick", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  a.w.started("acme/web", "gh-1");
  a.live.wins = ["acme/web/gh-1"];
  a.live.down = true;
  const now = Date.now();
  try {
    setSystemTime(now + START_LEASE);
    await a.restart().tick();
    expect(a.cmds).toContain("tmux kill-window -t @0");
  } finally {
    setSystemTime();
  }
});

test("a claim on its start lease outlives one renew that timed out, but not two", async () => {
  for (const misses of [1, 2]) {
    const h = setup();
    const a = h.node(`a${misses}`);
    const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
    await a.w.hold("acme/web", "gh-1", g!);
    const real = a.io.fetch;
    let fails = misses;
    a.io.fetch = (async (r: Request) => {
      if (!fails || !new URL(r.url).pathname.endsWith("/renew")) return real(r);
      fails--;
      setSystemTime(Date.now() + 30_000);
      throw new Error("timeout");
    }) as typeof fetch;
    const now = Date.now();
    let hub = 0;
    try {
      for (const s of [61, 151, 211]) {
        h.step(s * 1000 - hub);
        hub = s * 1000;
        h.sweep();
        setSystemTime(now + s * 1000);
        await a.w.tick();
        if (s === 151) expect(a.hold().state).toBe("held");
      }
    } finally {
      setSystemTime();
    }
    expect([a.hold().state, h.state()]).toEqual(misses === 1 ? ["held", "claimed"] : ["lost", "orphaned"]);
  }
});

test("a worker restarted after a stop longer than its claim's lease, short of the hub's requeue, revives the orphaned claim with its first renew; a worker that never ticks stops nothing", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const now = Date.now();
  try {
    setSystemTime(now + 2 * LEASE);
    h.step(2 * LEASE);
    h.sweep();
    expect(h.state()).toBe("orphaned");
    const b = a.restart();
    await Bun.sleep(20);
    expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual([]);
    await b.tick();
  } finally {
    setSystemTime();
  }
  expect([a.cmds.filter((c) => /kill-window/.test(c)), a.hold().state, h.state(), h.count("task.revived"), h.count("task.requeued")]).toEqual([[], "held", "working", 1, 0]);
});

test("a restarted worker stops a claim with no kept deadline as soon as its first renew fails, before a slow startup call answers", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.ndb.run("UPDATE attempts SET lease_until = NULL");
  a.io.fetch = (async (r: Request): Promise<Response> => {
    if (new URL(r.url).pathname.endsWith("/startup")) await Bun.sleep(1000);
    throw new Error("connection refused");
  }) as typeof fetch;
  const ticked = a.restart().tick();
  await Bun.sleep(300);
  expect(a.cmds).toContain("tmux kill-window -t @0");
  await ticked;
});

test("a stop timer firing while the session's PR report is in flight, or after its answer was lost, leaves the claim ended", async () => {
  for (const lost of [false, true]) {
    const h = setup();
    const a = h.node(`a${lost}`);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const real = a.io.fetch;
    let first = true;
    a.io.fetch = (async (r: Request) => {
      const path = new URL(r.url).pathname;
      if (first && path.endsWith("/renew")) return (first = false), Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "working" }] });
      const res = await real(r);
      if (path.endsWith("/report")) {
        await Bun.sleep(300);
        if (lost) throw new Error("timeout: answer lost");
      }
      return res;
    }) as typeof fetch;
    await a.w.tick();
    await a.w.report("acme/web", "gh-1", "https://pr/1").catch(() => {});
    await Bun.sleep(100);
    expect([h.state(), a.hold().state]).toEqual(["in_review", "ended"]);
  }
});

test("a claim whose refused renew fails outright never frees the queue while the batch's other claims are still settling", async () => {
  const h = setup();
  await batch(h, 2);
  const a = h.node("a");
  for (const g of await a.w.next({ max: 2, repos: ["acme/web"] })) {
    const ticket = `gh-${g.task.id.slice(2)}`;
    await a.w.hold("acme/web", ticket, g);
    a.w.started("acme/web", ticket);
    a.live.wins.push(`acme/web/${ticket}`);
  }
  h.db.run("UPDATE tasks SET fence = fence + 1 WHERE id = 1");
  const real = a.io.fetch;
  let answered = false;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/v1/tasks/T-1") return Response.json({ error: "busy", message: "retry" }, { status: 503 });
    if (path === "/v1/tasks/T-2/report") {
      await Bun.sleep(200);
      answered = true;
    }
    return real(r);
  }) as typeof fetch;
  await a.w.tick().catch(() => {});
  expect(answered).toBe(true);
});

test("a tick renews every claim in one request and sends their proofs of exit at once, briefly, so 4 claims on a hanging hub take one call's time", async () => {
  const h = setup();
  await batch(h, 4);
  const a = h.node("a");
  const grants = await a.w.next({ max: 4, repos: ["acme/web"] });
  expect(grants.length).toBe(4);
  for (const g of grants) {
    const ticket = `gh-${g.task.id.slice(2)}`;
    await a.w.hold("acme/web", ticket, g);
    a.w.started("acme/web", ticket);
    a.live.wins.push(`acme/web/${ticket}`);
  }
  let pending = 0;
  let most = 0;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path.endsWith("/renew")) {
      most = Math.max(most, ++pending);
      await Bun.sleep(300);
      pending--;
      throw new Error("timeout");
    }
    return new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
  }) as typeof fetch;
  const now = Date.now();
  const t0 = performance.now();
  try {
    setSystemTime(now + START_LEASE);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  expect([most, a.cmds.filter((c) => /kill-window/.test(c)).length]).toEqual([1, 4]);
  expect(performance.now() - t0).toBeLessThan(9000);
}, 30_000);

test("a give-back sent again never drops a newer grant of its task", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  let cut = true;
  a.io.fetch = (async (r: Request) => (cut && /\/(release|exited)$/.test(new URL(r.url).pathname) ? Promise.reject(new Error("timeout")) : real(r))) as typeof fetch;
  const [g1] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.giveBack(g1!, "test");
  expect((await h.send(a.token, "/v1/tasks/T-1/release", { attempt_id: g1!.attempt_id, fence: g1!.fence, reason: "test" })).status).toBe(200);
  const [g2] = await a.w.next({ max: 1, repos: ["acme/web"] });
  expect(g2!.attempt_id).not.toBe(g1!.attempt_id);
  cut = false;
  await a.w.tick();
  const before = h.renews();
  await a.w.tick();
  expect(h.renews()).toBe(before + 1);
});

test("a give-back that fails again keeps the newer grant of its task over an older one still unreturned", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  let cut = true;
  a.io.fetch = (async (r: Request) => (cut && /\/(release|exited)$/.test(new URL(r.url).pathname) ? Promise.reject(new Error("timeout")) : real(r))) as typeof fetch;
  const [g1] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.giveBack(g1!, "test");
  expect((await h.send(a.token, "/v1/tasks/T-1/release", { attempt_id: g1!.attempt_id, fence: g1!.fence, reason: "test" })).status).toBe(200);
  const [g2] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.giveBack(g2!, "test");
  await a.w.giveBack(g1!, "test");
  cut = false;
  await a.w.tick();
  expect([h.state(), h.count("task.released")]).toEqual(["open", 2]);
});

test("a stopped claim empties its App token file, and no token refresh or push goes through a claim that is lost or past its stop deadline", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const file = join(root, "a/acme/web/gh-1.ghtoken");
  writeFileSync(file, "ghs_x");
  await a.w.fresh("acme/web", "gh-1");
  a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now()]);
  await expect(a.w.fresh("acme/web", "gh-1")).rejects.toThrow("no live claim of this node to push with");
  a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now() + LEASE]);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  await a.w.tick();
  expect([a.hold().state, readFileSync(file, "utf8")]).toEqual(["lost", ""]);
  await expect(a.w.fresh("acme/web", "gh-1")).rejects.toThrow("no live claim of this node to push with");
});

test("a claim's stop deadline holds on the monotonic clock: a wall clock stepped back never lets the session outlive the hub's requeue", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const real = a.io.fetch;
  let first = true;
  a.io.fetch = (async (r: Request) => {
    if (first && new URL(r.url).pathname.endsWith("/renew")) return (first = false), Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "working" }] });
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  try {
    setSystemTime(Date.now() - 10 * 60_000);
    await Bun.sleep(300);
  } finally {
    setSystemTime();
  }
  expect(a.cmds).toContain("tmux kill-window -t @0");
});

test("the stop timer keeps a starting claim, which has no window to stop, when a renew answered meanwhile", async () => {
  const h = setup();
  await batch(h, 1);
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  const real = a.io.fetch;
  let renews = 0;
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/renew") && renews++ === 0) return Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "claimed" }] });
    if (new URL(r.url).pathname.endsWith("/renew")) await Bun.sleep(300);
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  await a.w.tick();
  await Bun.sleep(50);
  expect([a.hold().state, h.state(), a.cmds.filter((c) => c.includes("kill-window"))]).toEqual(["held", "claimed", []]);
});

test("a window a resume is opening when its claim's stop timer fires is left to the stop's queued turn, which a hanging working report holds for no more than a second", async () => {
  const h = setup();
  await batch(h, 1);
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  const real = a.io.fetch;
  let first = true;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (first && path.endsWith("/renew")) return (first = false), Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 300, state: "claimed" }] });
    if (path.endsWith("/report")) return new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  a.w.started("acme/web", "gh-1");
  const t = performance.now();
  let during: string[] = [];
  const opened = await a.w.resumed("acme/web", "gh-1", async () => {
    await Bun.sleep(600);
    during = a.cmds.filter((c) => /systemctl|kill-window/.test(c));
    a.live.wins = ["acme/web/gh-1"];
  });
  await Bun.sleep(50);
  expect([opened, during, a.hold().state, a.cmds.includes("tmux kill-window -t @0")]).toEqual([true, [], "lost", true]);
  expect(performance.now() - t).toBeLessThan(2_500);
}, 10_000);

test("the stop timer stops a claim whose window it cannot rule out, as when tmux fails to list windows, even while a resume opens it", async () => {
  const h = setup();
  await batch(h, 1);
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  const real = a.io.fetch;
  let first = true;
  a.io.fetch = (async (r: Request) => {
    if (first && new URL(r.url).pathname.endsWith("/renew")) return (first = false), Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 300, state: "claimed" }] });
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  a.w.started("acme/web", "gh-1");
  let during: string[] = [];
  await a.w.resumed("acme/web", "gh-1", async () => {
    a.live.listFail = true;
    await Bun.sleep(600);
    during = a.cmds.filter((c) => c.startsWith("systemctl"));
  });
  expect(during).toHaveLength(1);
}, 10_000);

test("a start opens no window once its stop deadline here is near, even when the hub still says it holds", async () => {
  const h = setup();
  await batch(h, 1);
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now()]);
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/renew")) throw new Error("timeout");
    return real(r);
  }) as typeof fetch;
  let opened = false;
  expect(await a.w.held("acme/web", "gh-1", async () => (opened = true))).toBe(false);
  expect([opened, a.logs.some((l) => l.includes("claim unconfirmed: timeout"))]).toEqual([false, true]);
});

test("a pass does not revive the orphan of a session whose window is gone: proof of exit follows at once", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = [];
  h.step(LEASE);
  h.sweep();
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.count("task.revived"), h.count("task.requeued")]).toEqual(["ended", 0, 1]);
});

test("a claim's monotonic deadline is taken when its renew is sent, and from node.db at a restart, so a wall clock stepped back meanwhile never stretches it", async () => {
  for (const when of ["answer", "restart"]) {
    const h = setup();
    const a = h.node(`a${when}`);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const real = a.io.fetch;
    let first = true;
    let w = a.w;
    try {
      if (when === "answer")
        a.io.fetch = (async (r: Request) => {
          if (!first || !new URL(r.url).pathname.endsWith("/renew")) return real(r);
          first = false;
          setSystemTime(Date.now() - 10 * 60_000);
          return Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "working" }] });
        }) as typeof fetch;
      else {
        a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now() + STOP_MS + 100]);
        a.live.down = true;
        w = a.restart();
      }
      await w.tick();
      if (when === "restart") setSystemTime(Date.now() - 10 * 60_000);
      await Bun.sleep(300);
    } finally {
      setSystemTime();
    }
    expect([when, a.cmds.includes("tmux kill-window -t @0")]).toEqual([when, true]);
  }
});

test("a held claim past its stop deadline with no PR file and no window still sends proof of exit, with no PR attempt", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now()]);
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.count("task.requeued"), a.logs.filter((l) => l.includes("open pr"))]).toEqual(["ended", 1, []]);
});

test("a replayed grant's time is when its renew was sent, not when the answer came", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.w.next({ max: 1, repos: ["acme/web"] });
  a.live.drop = "";
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const res = await real(r);
    if (new URL(r.url).pathname.endsWith("/renew")) setSystemTime(Date.now() + 20_000);
    return res;
  }) as typeof fetch;
  const before = Date.now();
  try {
    const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
    expect(g!.at).toBeLessThan(before + 10_000);
  } finally {
    setSystemTime();
  }
});

test("a session is stopped STOP_MS before the hub may requeue its claim, by its own timer, while every hub call hangs", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const real = a.io.fetch;
  let first = true;
  let over = false;
  const hung: (() => void)[] = [];
  a.io.fetch = (async (r: Request) => {
    if (first && new URL(r.url).pathname.endsWith("/renew")) return (first = false), Response.json({ leases: [{ task: "T-1", lease_expires_at: 0, requeue_ms: STOP_MS + 100, state: "working" }] });
    if (over) throw new Error("test over");
    return first ? real(r) : new Promise((_, no) => (hung.push(() => no(new Error("test over"))), r.signal.addEventListener("abort", () => no(r.signal.reason))));
  }) as typeof fetch;
  await a.w.tick();
  expect(a.cmds).not.toContain("tmux kill-window -t @0");
  const hanging = a.w.tick();
  await Bun.sleep(300);
  expect(a.cmds).toContain("tmux kill-window -t @0");
  // Ends the hanging tick here, before this test's stores close under it.
  over = true;
  for (const f of hung) f();
  await hanging;
}, 10_000);

test("a tick renews every held claim and pending grant in one request, and one claim the hub refuses stops only its own session", async () => {
  const h = setup();
  await batch(h, 3);
  const a = h.node("a");
  const grants = await a.w.next({ max: 3, repos: ["acme/web"] });
  for (const g of grants.slice(0, 2)) {
    const ticket = `gh-${g.task.id.slice(2)}`;
    await a.w.hold("acme/web", ticket, g);
    a.w.started("acme/web", ticket);
    a.live.wins.push(`acme/web/${ticket}`);
  }
  h.db.run("UPDATE tasks SET fence = fence + 1 WHERE id = 1");
  const real = a.io.fetch;
  const sent: string[][] = [];
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/renew")) sent.push((JSON.parse(await r.clone().text()).holds as { task: string }[]).map((x) => x.task));
    return real(r);
  }) as typeof fetch;
  const now = Date.now();
  try {
    setSystemTime(now + RENEW_MS);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  expect(sent).toEqual([["T-1", "T-2", "T-3"]]);
  expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual(["tmux kill-window -t @0"]);
  const states = a.ndb.query<{ ticket: string; state: string }, []>("SELECT ticket, state FROM attempts ORDER BY ticket").all();
  expect(states.map((r) => `${r.ticket} ${r.state}`)).toEqual(["gh-1 lost", "gh-2 held"]);
  expect(grants[2]!.at).toBeGreaterThanOrEqual(now + RENEW_MS);
});

test("a due claim is renewed in its own request on a retry's timeout, the rest in one request on the full call: on a hub that answers in 6 s the due claim is stopped and the other renewed", async () => {
  const h = setup();
  await batch(h, 2);
  const a = h.node("a");
  for (const g of await a.w.next({ max: 2, repos: ["acme/web"] })) {
    const ticket = `gh-${g.task.id.slice(2)}`;
    await a.w.hold("acme/web", ticket, g);
    a.w.started("acme/web", ticket);
    a.live.wins.push(`acme/web/${ticket}`);
  }
  a.ndb.run("UPDATE attempts SET lease_until = ? WHERE ticket = 'gh-1'", [Date.now()]);
  const until = () => a.ndb.query<{ lease_until: number }, []>("SELECT lease_until FROM attempts WHERE ticket = 'gh-2'").get()!.lease_until;
  const before = until();
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/v1/renew" || path.endsWith("/exited")) await Bun.sleep(6000);
    if (r.signal.aborted) throw r.signal.reason;
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual(["tmux kill-window -t @0"]);
  expect(until()).toBeGreaterThan(before);
}, 30_000);

test("a replayed batch of grants is renewed in one request", async () => {
  const h = setup();
  await batch(h, 2);
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.w.next({ max: 2, repos: ["acme/web"] });
  a.live.drop = "";
  const real = a.io.fetch;
  const sent: string[][] = [];
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname === "/v1/renew") sent.push((JSON.parse(await r.clone().text()).holds as { task: string }[]).map((x) => x.task));
    return real(r);
  }) as typeof fetch;
  const grants = await a.w.next({ max: 2, repos: ["acme/web"] });
  expect([grants.map((g) => g.task.id), sent]).toEqual([["T-1", "T-2"], [["T-1", "T-2"]]]);
});

test("a replayed claim-next that answers 204 renews nothing; a replayed batch gives back only the grant whose renew is refused", async () => {
  const h = setup();
  const a = h.node("a");
  const real = a.io.fetch;
  let renews = 0;
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname === "/v1/renew") return renews++, Response.json({ error: "busy", message: "retry" }, { status: 503 });
    return real(r);
  }) as typeof fetch;
  h.db.run("UPDATE tasks SET paused = 1");
  a.live.drop = "/claim-next";
  expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
  a.live.drop = "";
  const unhandled: unknown[] = [];
  const catcher = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", catcher);
  try {
    expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
    await Bun.sleep(50);
  } finally {
    process.off("unhandledRejection", catcher);
  }
  expect([renews, unhandled]).toEqual([0, []]);

  h.db.run("UPDATE tasks SET paused = 0");
  await batch(h, 2);
  a.io.fetch = real;
  a.live.drop = "/claim-next";
  await a.w.next({ max: 2, repos: ["acme/web"] });
  a.live.drop = "";
  h.db.run("UPDATE tasks SET fence = fence + 1 WHERE id = 1");
  const sent: string[] = [];
  a.io.fetch = (async (r: Request) => (sent.push(new URL(r.url).pathname), real(r))) as typeof fetch;
  expect((await a.w.next({ max: 2, repos: ["acme/web"] })).map((g) => g.task.id)).toEqual(["T-2"]);
  expect(sent.filter((p) => p.startsWith("/v1/tasks/T-1/"))).toEqual(["/v1/tasks/T-1/release", "/v1/tasks/T-1/exited"]);
});

test("a due claim's renew is aborted at the retry timeout, so a slow hub never extends the lease of a claim the worker already stopped", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  a.w.started("acme/web", "gh-1");
  a.live.wins = ["acme/web/gh-1"];
  a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now()]);
  const lease = () => h.db.query<{ l: number }, []>("SELECT lease_expires_at AS l FROM tasks WHERE id = 1").get()!.l;
  const before = lease();
  h.step(1000);
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/v1/renew" || path.endsWith("/exited")) await Bun.sleep(6000);
    if (r.signal.aborted) throw r.signal.reason;
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  await Bun.sleep(1500);
  expect(a.cmds).toContain("tmux kill-window -t @0");
  expect(lease()).toBe(before);
}, 30_000);

test("a node whose token the hub revoked stops its held session at once and ends its run's claims; only a 401 counts as that refusal", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  const fetch = a.io.fetch;
  a.io.fetch = (async () => ((a.io.fetch = fetch), Response.json({ error: "token_revoked", message: "proxy" }, { status: 503 }))) as unknown as typeof fetch;
  await a.w.tick();
  expect(a.w.refusedToken()).toBeUndefined();
  expect(a.hold().state).toBe("held");
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]);
  a.live.kill = 1;
  await a.w.tick();
  expect(a.w.refusedToken()).toBe("token_revoked");
  expect(a.hold().state).toBe("held");
  expect(await a.w.halt()).toBe(false);
  a.live.kill = 0;
  expect(await a.w.halt()).toBe(true);
  expect(a.hold().state).toBe("lost");
});

const revoke = async (h: ReturnType<typeof setup>, a: ReturnType<ReturnType<typeof setup>["node"]>) => {
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]);
  await a.w.tick();
  expect(a.w.refusedToken()).toBe("token_revoked");
};

test("a refused token's halt also stops a review session and clears its App token; the hub's review state stays", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state()]).toEqual(["ended", "in_review"]);
  const app = join(root, "a", "acme/web", "gh-1.ghtoken");
  writeFileSync(app, "ghs_x");
  await revoke(h, a);
  a.live.kill = 1;
  expect(await a.w.halt()).toBe(false);
  a.live.kill = 0;
  expect(await a.w.halt()).toBe(true);
  expect(a.cmds.filter((c) => c === "tmux kill-window -t @0")).toHaveLength(2);
  expect(readFileSync(app, "utf8")).toBe("");
  expect([a.hold().state, h.state()]).toEqual(["ended", "in_review"]);
});

test("a refused token's halt counts tmux's own no-server answer as stopped, and a stopped session's leftover files do not hold up the exit", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  a.live.listFail = true;
  await revoke(h, a);
  expect(a.hold().state).toBe("held");
  const app = join(root, "a", "acme/web", "gh-1.ghtoken");
  rmSync(app, { force: true });
  mkdirSync(join(app, "x"), { recursive: true });
  const io = a.io.run;
  a.io.run = (async (argv: string[], ...rest: unknown[]) => (argv[1] === "list-windows" ? { code: 1, out: "", err: "no server running on /tmp/tmux-1000/default" } : (io as (...x: unknown[]) => unknown)(argv, ...rest))) as typeof io;
  expect(await a.w.halt()).toBe(true);
  expect(a.hold().state).toBe("lost");
  expect(a.logs.some((l) => l.includes("stopped, but its files were not cleared"))).toBe(true);
});

test("a refused token's halt stops a review session's scope though its window is gone, then clears its App token", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(a.hold().state).toBe("ended");
  const app = join(root, "a", "acme/web", "gh-1.ghtoken");
  writeFileSync(app, "ghs_x");
  a.live.wins = [];
  await revoke(h, a);
  const before = a.cmds.length;
  expect(await a.w.halt()).toBe(true);
  expect(a.cmds.slice(before).some((c) => c.startsWith("systemctl --user kill --signal=KILL") && c.includes(":acme:web:gh-1.scope"))).toBe(true);
  expect(readFileSync(app, "utf8")).toBe("");
});

test("a held session's App token is cleared on a refused token's stop even when its parked marker cannot be", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  a.live.listFail = true;
  await revoke(h, a);
  a.live.listFail = false;
  const app = join(root, "a", "acme/web", "gh-1.ghtoken");
  writeFileSync(app, "ghs_x");
  const stuck = join(root, "a", "acme/web", "gh-1.parked", "x");
  mkdirSync(stuck, { recursive: true });
  writeFileSync(join(stuck, "y"), "");
  chmodSync(stuck, 0o500);
  try {
    expect(await a.w.halt()).toBe(true);
  } finally {
    chmodSync(stuck, 0o700);
  }
  expect(readFileSync(app, "utf8")).toBe("");
});

test("a refused token's halt stops every session before it sends an exit proof, and waits on an unanswered proof only briefly", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const t2 = { ...ticket(2), externalId: "acme/web#2" };
  propose(h.db, T0, 1, { repo: "acme/web", title: "Two", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await a.run(fakeTracker({ ready: [t2] }).tr);
  a.live.wins = ["acme/web/gh-1", "acme/web/gh-2"];
  const rows = () => a.ndb.query("SELECT ticket, state FROM attempts ORDER BY ticket").all();
  a.live.listFail = true;
  await revoke(h, a);
  a.live.listFail = false;
  expect(rows()).toEqual([{ ticket: "gh-1", state: "ended" }, { ticket: "gh-2", state: "held" }]);
  const fetch = a.io.fetch;
  let killsAtProof = -1;
  a.io.fetch = (async (r: Request) => {
    if (!new URL(r.url).pathname.endsWith("/exited")) return fetch(r);
    killsAtProof = a.cmds.filter((c) => c.startsWith("tmux kill-window")).length;
    return new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
  }) as typeof fetch;
  const started = Date.now();
  expect(await a.w.halt()).toBe(true);
  expect(killsAtProof).toBe(2);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(rows()).toEqual([{ ticket: "gh-1", state: "ended" }, { ticket: "gh-2", state: "lost" }]);
}, 20_000);

test("a tick that meets a refused token goes straight to shutdown: both sessions stop though the hub answers nothing after the 401", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const t2 = { ...ticket(2), externalId: "acme/web#2" };
  propose(h.db, T0, 1, { repo: "acme/web", title: "Two", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await a.run(fakeTracker({ ready: [t2] }).tr);
  a.live.wins = ["acme/web/gh-1", "acme/web/gh-2"];
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]);
  const real = a.io.fetch;
  let refusals = 0;
  let over = false;
  const hung: (() => void)[] = [];
  const calls: string[] = [];
  a.io.fetch = (async (r: Request) => {
    if (over) throw new Error("test over");
    if (refusals) return calls.push(new URL(r.url).pathname), new Promise((_, no) => (hung.push(() => no(new Error("test over"))), r.signal.addEventListener("abort", () => no(r.signal.reason))));
    const res = await real(r);
    if (res.status === 401) refusals++;
    return res;
  }) as typeof fetch;
  const started = Date.now();
  await a.w.tick();
  expect(a.w.refusedToken()).toBe("token_revoked");
  await a.w.stopAll(async () => {
    throw new Error("no retry expected");
  });
  over = true;
  for (const f of hung) f();
  expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(2);
  expect(calls).toEqual(["/v1/tasks/T-2/exited"]);
  expect(Date.now() - started).toBeLessThan(10_000);
}, 20_000);

// Hangs a call until its signal aborts; `aborted` counts the hung calls the worker gave up on.
const hang = (r: Request, seen: { aborted: number }) => new Promise<Response>((_, no) => r.signal.addEventListener("abort", () => (seen.aborted++, no(r.signal.reason))));
const revokeNow = (h: ReturnType<typeof setup>) => h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]);

test("a report refused for the token, from a hub that then goes silent, leaves no call in the way of stopping every session", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const t2 = { ...ticket(2), externalId: "acme/web#2" };
  propose(h.db, T0, 1, { repo: "acme/web", title: "Two", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  a.live.pr = "";
  await a.run(fakeTracker({ ready: [t2] }).tr);
  a.live.wins = ["acme/web/gh-1", "acme/web/gh-2"];
  a.live.pr = "https://pr/2";
  const real = a.io.fetch;
  const seen = { aborted: 0 };
  let revoked = false;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (!revoked && path.endsWith("/report")) return (revoked = true), revokeNow(h), real(r);
    return revoked && !path.endsWith("/exited") ? hang(r, seen) : real(r);
  }) as typeof fetch;
  const started = Date.now();
  const passing = a.run(fakeTracker({ inProgress: [t2] }).tr).catch(() => {});
  while (!a.w.refusedToken() && Date.now() - started < 5_000) await Bun.sleep(5);
  expect(a.w.refusedToken()).toBe("token_revoked");
  await a.w.stopAll(async () => {
    throw new Error("no retry expected");
  });
  expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(2);
  expect(Date.now() - started).toBeLessThan(10_000);
  await passing;
}, 20_000);

test("two renew batches in flight: one refused for the token, the other withheld, and every session stops while it is", async () => {
  const h = setup();
  await batch(h, 2);
  const a = h.node("a");
  for (const g of await a.w.next({ max: 2, repos: ["acme/web"] })) {
    const ticket = `gh-${g.task.id.slice(2)}`;
    await a.w.hold("acme/web", ticket, g);
    a.w.started("acme/web", ticket);
    a.live.wins.push(`acme/web/${ticket}`);
  }
  a.ndb.run("UPDATE attempts SET lease_until = ? WHERE ticket = 'gh-1'", [Date.now()]);
  const real = a.io.fetch;
  const seen = { aborted: 0 };
  const withheld: string[] = [];
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname !== "/v1/renew") return real(r);
    const tasks = ((await r.clone().json()) as { holds: { task: string }[] }).holds.map((x) => x.task).join();
    if (tasks === "T-1") return revokeNow(h), real(r);
    withheld.push(tasks);
    return hang(r, seen);
  }) as typeof fetch;
  const started = Date.now();
  await a.w.tick();
  expect([a.w.refusedToken(), withheld, seen.aborted]).toEqual(["token_revoked", ["T-2"], 1]);
  await a.w.stopAll(async () => {
    throw new Error("no retry expected");
  });
  expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(2);
  expect(Date.now() - started).toBeLessThan(10_000);
}, 20_000);

test("a token refused while a claim-level stop runs leaves that row's exit proof to halt", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  const run = a.io.run;
  let latched = false;
  a.io.run = (async (argv: string[], ...rest: unknown[]) => {
    if (!latched && argv[1] === "kill-window") {
      latched = true;
      revokeNow(h);
      await a.w.next({ max: 1, repos: ["acme/web"] }).catch(() => {});
    }
    return (run as (...x: unknown[]) => unknown)(argv, ...rest);
  }) as typeof run;
  const fetch = a.io.fetch;
  const proofs: string[] = [];
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/exited") && proofs.push("exited"), fetch(r))) as typeof fetch;
  await a.w.tick();
  expect([a.w.refusedToken(), proofs, a.hold().state]).toEqual(["token_revoked", [], "held"]);
  expect(await a.w.halt()).toBe(true);
  expect([proofs, a.hold().state]).toEqual([["exited"], "lost"]);
});

test("a refused token's halt sends no exit proof while a stop failed, and proves the stopped row on the pass that stops the rest", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const t2 = { ...ticket(2), externalId: "acme/web#2" };
  propose(h.db, T0, 1, { repo: "acme/web", title: "Two", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await a.run(fakeTracker({ ready: [t2] }).tr);
  a.live.wins = ["acme/web/gh-1", "acme/web/gh-2"];
  a.live.listFail = true;
  await revoke(h, a);
  a.live.listFail = false;
  const run = a.io.run;
  let failReview = true;
  a.io.run = (async (argv: string[], ...rest: unknown[]) => {
    if (failReview && argv.join(" ") === "tmux kill-window -t @0") return (failReview = false), { code: 1, out: "", err: "kill failed" };
    return (run as (...x: unknown[]) => unknown)(argv, ...rest);
  }) as typeof run;
  const fetch = a.io.fetch;
  const proofs: string[] = [];
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/exited") && proofs.push(new URL(r.url).pathname), fetch(r))) as typeof fetch;
  expect(await a.w.halt()).toBe(false);
  expect(proofs).toEqual([]);
  expect(await a.w.halt()).toBe(true);
  expect(proofs).toEqual(["/v1/tasks/T-2/exited"]);
  const rows = a.ndb.query("SELECT ticket, state FROM attempts ORDER BY ticket").all();
  expect(rows).toEqual([{ ticket: "gh-1", state: "ended" }, { ticket: "gh-2", state: "lost" }]);
});

test("a refused token's halt with no session left succeeds without asking tmux", async () => {
  const h = setup();
  const a = h.node("a");
  await revoke(h, a);
  a.live.listFail = true;
  expect(await a.w.halt()).toBe(true);
});

test("a refused token's shutdown retries a halt that threw and one whose stop failed, and returns once a stop is confirmed", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  a.live.listFail = true;
  await revoke(h, a);
  a.live.listFail = false;
  const run = a.io.run;
  let phase = 0;
  a.io.run = (async (argv: string[], ...rest: unknown[]) => {
    if (phase === 0 && argv[1] === "list-windows") throw new Error("spawn EAGAIN");
    return (run as (...x: unknown[]) => unknown)(argv, ...rest);
  }) as typeof run;
  await a.w.stopAll(async () => {
    a.live.kill = ++phase === 1 ? 1 : 0;
  });
  expect(phase).toBe(2);
  expect(a.logs.filter((l) => l.includes("stopping sessions failed: spawn EAGAIN"))).toHaveLength(1);
  expect(a.hold().state).toBe("lost");
});

test("an idle runner's tick still calls the hub, as its heartbeat", async () => {
  const h = setup();
  const a = h.node("a");
  await a.w.tick();
  await a.w.tick();
  expect([h.renews(), h.heartbeats()]).toEqual([0, 2]);
});

test("a remote hub's claim gets a session token file its session's tender reaches the hub with; it goes and dies with the claim", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const dir = join(root, "a", "acme/web");
  const file = join(dir, "gh-1.hubtoken");
  const s = JSON.parse(readFileSync(file, "utf8"));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect([s.hub, s.task]).toEqual(["http://hub", "T-1"]);
  const script = readFileSync(join(dir, "gh-1.sh"), "utf8");
  expect(script).toContain(`--read '/tender/src' --read-file '${file}' --allow-domain 'http://hub/v1/**' -- env 'TENDER_SESSION=${file}' 'PATH=${join(dir, "gh-1.tmpdir", "bin")}:'"$PATH" `);
  expect(script).not.toContain("export TENDER_SESSION");
  expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8")).toStartWith("The `tender` command in this session reaches the coordination hub for gh-1 only");
  expect(readFileSync(join(dir, "gh-1.tmpdir", "bin", "tender"), "utf8")).toContain("src/node/session.ts");
  const read = () => h.api.fetch(new Request("http://hub/v1/tasks/T-1", { headers: { authorization: `Bearer ${s.token}` } })).then((r) => r.status);
  expect(await read()).toBe(200);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  await a.w.tick();
  expect([a.hold().state, existsSync(file), await read()]).toEqual(["lost", false, 401]);
});

test("a session token that cannot be minted or saved leaves the session to start on its run files", async () => {
  for (const broken of ["mint", "save"]) {
    const h = setup();
    const a = h.node(`a-${broken}`);
    const dir = join(root, `a-${broken}`, "acme/web");
    if (broken === "mint") a.live.drop = "/session-token";
    else mkdirSync(join(dir, "gh-1.hubtoken", "x"), { recursive: true });
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect(a.starts()).toBe(1);
    expect(a.logs.some((l) => l.includes("session token T-1: not minted"))).toBe(true);
    expect(readFileSync(join(dir, "gh-1.sh"), "utf8")).not.toContain("TENDER_SESSION");
    expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8")).not.toContain("coordination hub for gh-1");
    a.live.wins = ["acme/web/gh-1"];
    expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
    await a.w.tick();
    expect([a.hold().state, h.count("task.stopped")]).toEqual(["lost", 1]);
  }
});

test("an explicit http://tender.local runner.hub is a remote hub: its claim gets a session token and the session tender", async () => {
  const h = setup();
  const a = h.node("a", false, { runner: { hub: "http://tender.local", token: `file:${join(root, "a", "token")}` } });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const dir = join(root, "a", "acme/web");
  expect(JSON.parse(readFileSync(join(dir, "gh-1.hubtoken"), "utf8"))).toMatchObject({ hub: "http://tender.local", task: "T-1" });
  expect(readFileSync(join(dir, "gh-1.sh"), "utf8")).toContain("TENDER_SESSION");
});

test("a prompt with room for the task but not the session tender's note starts on the run files", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const dir = join(root, "a", "acme/web");
  const told = readFileSync(join(dir, "gh-1.prompt.md"), "utf8").split("You are working")[1]!.length;
  const g = setup();
  const b = g.node("b");
  g.db.run("UPDATE tasks SET title = ? WHERE id = 1", [`Fix thing 1${"x".repeat(120 * 1024 - told - 100)}`]);
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  const bdir = join(root, "b", "acme/web");
  expect(b.starts()).toBe(1);
  expect(existsSync(join(bdir, "gh-1.hubtoken"))).toBe(true);
  expect(readFileSync(join(bdir, "gh-1.sh"), "utf8")).not.toContain("TENDER_SESSION");
  expect(b.logs.some((l) => l.includes("note would take the prompt over 120 KiB"))).toBe(true);
});

test("a local hub's claim gets no session token file: its session goes through the runner's files", async () => {
  const h = setup();
  const a = h.node("a", false, {}, true);
  const dir = join(root, "a", "acme/web");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gh-1.hubtoken"), JSON.stringify({ hub: "http://hub", task: "T-1", token: "tdr_stale" }));
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(existsSync(join(dir, "gh-1.hubtoken"))).toBe(false);
  expect(readFileSync(join(dir, "gh-1.sh"), "utf8")).not.toContain("TENDER_SESSION");
  expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8")).not.toContain("hub for gh-1 only");
});
