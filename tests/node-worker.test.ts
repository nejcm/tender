import { expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../src/config/config";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { readBlockers } from "../src/hub/intake";
import { drain, notifyOwners, type Route } from "../src/hub/outbox";
import { claim, LEASE, propose, sweep, unpark } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { RENEW_MS, worker } from "../src/node/worker";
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
  const node = (name: string, interactive = false, over: object = {}) => {
    const ws = join(root, name);
    mkdirSync(ws, { recursive: true });
    const token = redeem(db, T0, newAgent(db, T0, name, undefined, { interactive })).token;
    writeFileSync(join(ws, "token"), token);
    const cfg = config({ workspaceRoot: ws, node: { hub: "http://hub", token: `file:${join(ws, "token")}` }, ...over });
    const live = { wins: [] as string[], pr: "", clone: 0, kill: 0, listFail: false, drop: "", down: false, view: undefined as object | undefined, files: "" };
    const f = fakeIo((a) => {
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
      const res = await api.fetch(r);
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
    return { ...f, w, live, run, token, hold, starts: () => f.cmds.filter((c) => c.startsWith(NEW)).length };
  };
  const count = (kind: string) => db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = ?").get(kind)!.n;
  const renews = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM idempotency WHERE status = 200 AND body LIKE '{\"lease_expires_at\":%'").get()!.n;
  const state = () => db.query<{ state: string }, []>("SELECT state FROM tasks WHERE id = 1").get()!.state;
  return { db, owner, send, node, count, renews, state, step: (ms: number) => (clock += ms), sweep: () => sweep(db, clock) };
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
  expect(tr.calls).toEqual(["comment gh-1 T-1: its session ended without a PR or a report; it was requeued for one more try"]);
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

test("a requeued task restarts once from in progress; its second orphaning blocks it and alerts the owner until reopened", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  const progress = () => fakeTracker({ inProgress: [t1()] });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.run(progress().tr);
  expect([h.state(), h.count("task.requeued")]).toEqual(["orphaned", 1]);
  await b.run(progress().tr);
  expect(b.starts()).toBe(1);
  await b.run(progress().tr);
  expect([h.state(), h.count("task.requeued"), h.count("alert.orphaned_twice")]).toEqual(["blocked", 1, 1]);
  expect(h.db.query("SELECT subject_id, json_extract(data, '$.cause') AS cause FROM events WHERE kind = 'alert.orphaned_twice'").get()).toEqual({ subject_id: 1, cause: "orphaned_twice" });
  await Promise.all([a.run(progress().tr), b.run(progress().tr)]);
  expect(a.starts() + b.starts()).toBe(2);

  expect((await h.send(b.token, "/v1/tasks/T-1/reopen")).body.error).toBe("forbidden");
  expect((await h.send(h.owner, "/v1/tasks/T-1/reopen")).status).toBe(200);
  await a.run(progress().tr);
  expect(a.starts()).toBe(2);
  await a.run(progress().tr);
  expect([h.state(), h.count("task.requeued"), h.count("alert.orphaned_twice")]).toEqual(["orphaned", 2, 1]);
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
  await c.run(progress().tr);
  await c.run(progress().tr);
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

test("a lost lease on an orphaned task sends proof of exit, so it is requeued at once", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  h.step(LEASE);
  h.sweep();
  await a.w.tick();
  expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "orphaned", 1]);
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

test("a give-back that never reached the hub is sent again before the next pull; one refused for a lapsed lease ends with proof of exit", async () => {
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
  expect([h.count("task.released"), h.count("task.requeued")]).toEqual([1, 1]);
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

test("a replayed grant whose lease lapsed is not started, and its proof of exit frees the task at once", async () => {
  const h = setup();
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.w.next({ max: 1, repos: ["acme/web"] });
  a.live.drop = "";
  h.step(LEASE + 1);
  expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
  expect(h.count("task.requeued")).toBe(1);
  expect((await h.node("b").w.next({ max: 1, repos: ["acme/web"] })).map((g) => g.task.id)).toEqual(["T-1"]);
});

test("a session whose claim went a whole lease unrenewed (hub down) is stopped; proof of exit follows once the hub answers", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.down = true;
  const started = a.cmds.length;
  const now = Date.now();
  try {
    setSystemTime(now + LEASE - 1000);
    await a.w.tick();
    expect(a.cmds.slice(started).filter((c) => /kill/.test(c))).toEqual([]);
    setSystemTime(now + LEASE);
    await a.w.tick();
    expect(a.cmds).toContain("tmux kill-window -t @0");
    expect(a.hold().state).toBe("held");
  } finally {
    setSystemTime();
  }
  a.live.down = false;
  a.live.wins = [];
  h.step(LEASE);
  h.sweep();
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "orphaned", 1]);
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
