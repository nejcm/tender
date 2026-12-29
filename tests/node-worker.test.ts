import { expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonCache } from "../src/forges/github";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { readBlockers } from "../src/hub/intake";
import { drain, notifyOwners, type Route } from "../src/hub/outbox";
import { cancel, claim, LEASE, ORPHAN_GRACE, propose, sweep, unpark } from "../src/hub/tasks";
import { type FeedEvent, type HubJudge, INTAKE_KIND, MAX_PAUSE, START_LEASE } from "../src/protocol";
import { pauseAgent } from "../src/agents";
import { deliverEvent } from "../src/node/deliver";
import { LOCAL_HUB, NODE_DB } from "../src/node/client";
import { RENEW_MS, STOP_MS } from "../src/node/worker";
import { pass } from "../src/pass";
import { INTAKE_CMD_MS } from "../src/session/intake";
import { INTAKE_OWNER } from "../src/session/windows";
import type { Ticket, Tracker } from "../src/types";
import { findBun, rmTree } from "../src/util";
import { CLAUDE_TOKEN } from "../src/agents/claude/auth";
import { claudeFile, config, fakeApiKey, fakeApp, FAKE_TOKEN, fakeIo, fakeTracker, noPr, PROVIDER_ERRORS, repoFiles, root, setBaseSha, ticket, useTempRoot, windowsOut, nodeStore, nodeWorker, tenderFixture, listsFiles, prBranch, prRows } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1 = (): Ticket => ({ ...ticket(1), externalId: "acme/web#1" });
const NEW = "tmux new-window -d -t =tender: -n acme/web/gh-1";

const setup = (ms?: Parameters<typeof nodeWorker>[3], judge?: HubJudge) => {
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
  const api = hub(db, () => clock, [], () => {}, { route, app: fakeApp(), judge });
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
    const parsed = config({ workspaceRoot: ws, ...over, runner: { hub: "http://hub", token: `file:${join(ws, "token")}`, ...(over as { runner?: object }).runner } });
    const cfg = local ? { ...parsed, node: { ...parsed.node!, hub: LOCAL_HUB, local: true as const } } : parsed;
    const live = { wins: [] as string[], pr: "", clone: 0, kill: 0, listFail: false, drop: "", lose: "", cut: "", hold: undefined as Promise<void> | undefined, down: false, view: undefined as object | undefined, files: "", noForge: false };
    const f = fakeIo((a) => {
      if (a[1] === "repo" && a[2] === "view" && live.noForge) return { code: 1, err: "gh: HTTP 502" };
      if (a[1] === "list-windows") return live.listFail ? { code: 1, err: "server busy" } : windowsOut(live.wins);
      if (a[1] === "kill-window" && live.kill) return { code: live.kill, err: "kill failed" };
      if (a.includes("clone") && live.clone) return { code: live.clone, err: "clone failed" };
      if (a[1] === "pr" && a[2] === "view" && live.view) return { out: JSON.stringify(live.view) };
      if (listsFiles(a) && live.files) return { out: live.files };
      if (prBranch(a) && live.pr) return prRows(live.pr);
      return a[5] === "--quiet" ? { code: 1 } : noPr(a);
    });
    // `drop`: the hub handles the call and its answer is lost; `lose`: the next such call never reaches it, `cut`: none does; `hold`: a renew waits for it; `down`: the hub is unreachable.
    f.io.fetch = (async (r: Request) => {
      if (live.down) throw new Error("connection refused");
      if (live.lose && new URL(r.url).pathname.endsWith(live.lose)) throw ((live.lose = ""), new Error("connection reset"));
      if (live.cut && new URL(r.url).pathname.endsWith(live.cut)) throw new Error("connection reset");
      if (live.hold && new URL(r.url).pathname.endsWith("/renew")) await live.hold;
      const renew = new URL(r.url).pathname.endsWith("/renew") && ((await r.clone().json()) as { holds: unknown[] }).holds.length;
      const res = await api.fetch(r);
      // An empty renew is an idle runner's heartbeat, not a renew.
      if (res.status === 200 && renew !== false) renew ? renewed++ : beats++;
      if (live.drop && new URL(r.url).pathname.endsWith(live.drop)) throw new Error("timeout: answer lost");
      return res;
    }) as typeof fetch;
    const ndb = nodeStore(join(ws, NODE_DB));
    const w = nodeWorker({ ...cfg, node: cfg.node! }, f.io, ndb, ms);
    const run = async (tr: Tracker, wk = w) => {
      cur.tr = tr;
      await readBlockers(db, () => clock, route, () => {});
      await pass(cfg, f.io, wk, tenderFixture());
      notifyOwners(db, clock);
      await drain(db, () => clock, route, () => {});
    };
    const hold = () => ndb.query<{ attempt_id: number; fence: number; state: string }, []>("SELECT attempt_id, fence, state FROM attempts").get()!;
    // The same node.db and token under a new worker, as after `tender runner run` restarts.
    const restart = () => nodeWorker({ ...cfg, node: cfg.node! }, f.io, ndb, ms);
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

for (const after of ["a feedback round reopened its task", "another runner claimed its task", "its host joined again under a new name"])
  test(`a runner whose token no longer covers a repo keeps its session and clone there after ${after}`, async () => {
    const h = setup();
    const a = h.node("a");
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const dir = join(root, "a", "acme", "web");
    const files = () => readdirSync(dir).sort();
    const before = files();
    expect(before).toContain("gh-1");
    const joined = after.startsWith("its host") ? "a2" : "a";
    if (joined === "a2") writeFileSync(join(root, "a", "token"), redeem(h.db, T0, newAgent(h.db, T0, joined, undefined, {})).token);
    else if (after.startsWith("a feedback")) h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'x' WHERE id = 1");
    else {
      h.step(3 * LEASE);
      h.sweep();
      const b = h.node("b");
      await b.run(fakeTracker({ ready: [t1()] }).tr);
      expect(b.starts()).toBe(1);
    }
    h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = (SELECT id FROM identities WHERE name = ?)", [JSON.stringify({ repos: ["acme/api"], actions: ["*"] }), joined]);
    const ran = a.cmds.length;
    await a.run(fakeTracker({}).tr, a.restart());
    expect(a.logs.join("\n")).toContain("cleanup acme/web/gh-1 failed: hub: scope_denied: this token does not cover repo acme/web");
    expect(a.cmds.slice(ran).filter((c) => /kill|rm -rf/.test(c))).toEqual([]);
    expect(files()).toEqual(before);
  });

test("a task the hub no longer has, in a repo the runner's token covers, still has its session stopped and clone removed", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [JSON.stringify({ repos: ["acme/web"], actions: ["*"] })]);
  h.db.run("PRAGMA foreign_keys = OFF");
  h.db.run("DELETE FROM tasks WHERE id = 1");
  const ran = a.cmds.length;
  await a.run(fakeTracker({}).tr);
  const cmds = a.cmds.slice(ran);
  expect(cmds.some((c) => c.startsWith("tmux kill-window"))).toBe(true);
  expect(cmds).toContain(rmTree(join(root, "a", "acme", "web", "gh-1.trash")).join(" "));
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

test("a check of an ended attempt whose task was requeued owes no second proof of exit", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect([a.hold().state, h.state()]).toEqual(["ended", "requeued"]);
  await a.w.check({ ...t1(), repo: "acme/web" });
  expect(a.hold().state).toBe("ended");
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
  expect([h.state(), h.count("task.requeued")]).toEqual(["requeued", 1]);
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
  expect([h.state(), h.count("task.requeued"), h.count("alert.retries_exhausted")]).toEqual(["requeued", 4, 1]);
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

test("a worker sends its merge file with its report; once in review it holds no claim to send a changed one with", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const run = join(root, "a/acme/web/gh-1/.tender/run");
  mkdirSync(run, { recursive: true });
  const assessment = (reason: string) => JSON.stringify({ confidence: "high", critical: false, reviewed: true, reviewer: "gpt-5", reason });
  writeFileSync(join(run, "merge.json"), assessment("first"));
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://github.com/acme/web/pull/1";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  const sent = () => h.db.query<{ m: string | null }, []>("SELECT json_extract(data, '$.merge') AS m FROM events WHERE kind = 'task.in_review' ORDER BY id").all().map((e) => e.m);
  writeFileSync(join(run, "merge.json"), assessment("second"));
  await a.run(fakeTracker({ inReview: [t1()] }).tr);
  await a.run(fakeTracker({ inReview: [t1()] }).tr);
  expect([h.state(), sent()]).toEqual(["in_review", [assessment("first")]]);
});

for (const file of ["first", `{"confidence":"high","critical":false,"reason":"first\\n${FAKE_TOKEN}"`, `{"reason":"a\\t${FAKE_TOKEN}",}`])
  test(`a malformed merge file reaches the hub only as the unusable marker, with no token: ${file.slice(0, 40)}`, async () => {
    const h = setup();
    const a = h.node("a");
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    const run = join(root, "a/acme/web/gh-1/.tender/run");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "merge.json"), file);
    a.live.wins = ["acme/web/gh-1"];
    a.live.pr = "https://github.com/acme/web/pull/1";
    await a.run(fakeTracker({ inProgress: [t1()] }).tr);
    expect(h.db.query<{ m: string }, []>("SELECT json_extract(data, '$.merge') AS m FROM events WHERE kind = 'task.in_review'").get()!.m).toBe('{"invalid":true}');
    expect(JSON.stringify(h.db.query("SELECT data FROM events").all())).not.toContain(FAKE_TOKEN);
  });

test("a parked in-progress ticket whose task was requeued is not restarted", async () => {
  const h = setup();
  const [a, b] = [h.node("a"), h.node("b")];
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(h.state()).toBe("requeued");
  h.db.run(`UPDATE tasks SET labels = '["needs-human"]' WHERE id = 1`);
  await b.run(fakeTracker({ inProgress: [{ ...t1(), labels: ["needs-human"] }] }).tr);
  expect([b.starts(), h.state()]).toEqual([0, "requeued"]);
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
  expect(a.logs).toContainEqual(expect.stringMatching(/^stop acme\/web\/gh-1 failed: its session is stopped, but the hub has not heard so: timeout/));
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

test("a claim whose session deleted its own clone ends with a log line that says the clone is gone", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  rmSync(join(root, "a", "acme/web/gh-1"), { recursive: true });
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  expect(a.logs).toContainEqual(expect.stringMatching(/^stopped acme\/web\/gh-1: T-1 clone gone: hub: not_releasable.*; its other files kept$/));
});

test("a claim whose session was stopped to wait for an answer is renewed with no window; once refused, its stop removes <ID>.waiting", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const mark = join(root, "a", "acme/web", "gh-1.waiting");
  writeFileSync(mark, "");
  await a.w.tick();
  expect(h.renews()).toBe(1);
  expect(existsSync(mark)).toBe(true);
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  await a.w.tick();
  expect(a.logs).toContainEqual(expect.stringMatching(/^stopped acme\/web\/gh-1: T-1 lease lost/));
  expect(existsSync(mark)).toBe(false);
});

test("a hub on another minor stops no session before its lease runs out and grants nothing", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  await a.w.tick();
  expect(a.hold().state).toBe("held");
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2" });
  const message = "this machine runs tender 0.30.2, the hub runs 0.31.0";
  a.io.fetch = (async () => Response.json({ error: "version_skew", message, hub: "0.31.0", min: "0.31", max: "0.31" }, { status: 409 })) as unknown as typeof fetch;
  await a.w.tick();
  expect(a.logs).toContain(`renew T-1 failed: hub: version_skew: ${message}`);
  expect(a.hold().state).toBe("held");
  expect(a.cmds.filter((c) => c.startsWith("tmux kill-window"))).toEqual([]);
  expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
  expect(a.logs).toContain(`not claimed: hub: version_skew: ${message}`);
  expect(a.starts()).toBe(1);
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

test("a runner with broken Claude auth gives a Claude task back once, passes over it while broken, reports both agents and still claims Codex work", async () => {
  const h = setup();
  rmSync(join(root, CLAUDE_TOKEN));
  fakeApiKey("codex");
  const a = h.node("a", false, { runner: { auth: { codex: "api-key" } } });
  const t2 = (): Ticket => ({ ...ticket(2), externalId: "acme/web#2" });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.released")]).toEqual([0, "open", 1]);
  expect(a.logs.some((l) => l.includes("claude auth is broken"))).toBe(true);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  await a.w.tick();
  expect([h.count("task.claimed"), h.count("alert.auth_broken")]).toEqual([1, 1]);
  const auth = JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE name = 'a'").get()!.auth);
  expect([auth.claude.status, auth.codex]).toEqual(["broken", { source: "api-key", status: "ok" }]);
  repoFiles["config.yaml"] = "agent: codex\n";
  setBaseSha("b".repeat(40));
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  await a.run(fakeTracker({ ready: [t1(), t2()] }).tr);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window -d -t =tender: -n acme/web/gh-2 ")).length).toBe(1);
  expect(h.db.query("SELECT id, state FROM tasks ORDER BY id").all()).toEqual([{ id: 1, state: "open" }, { id: 2, state: "working" }]);
  expect(h.count("task.released")).toBe(1);
  writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
  await a.run(fakeTracker({ ready: [t1(), t2()] }).tr);
  expect([a.starts(), h.state()]).toEqual([1, "working"]);
});

test("a runner that paused an agent re-sends the pause's one capped end on every renew, gives that agent's task back once uncounted and passes over it until the pause ends", async () => {
  setSystemTime(T0);
  try {
    const h = setup();
    const a = h.node("a");
    expect(pauseAgent(config({ workspaceRoot: join(root, "a") }), { home: root }, "claude", "quota", T0 + 24 * 3_600_000, T0 - 1)).toBe(T0 + MAX_PAUSE);
    const reported = () => JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE name = 'a'").get()!.auth).claude;
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect([a.starts(), h.state(), h.count("task.released")]).toEqual([0, "open", 1]);
    expect(a.logs.some((l) => l.includes(`claude is paused until ${new Date(T0 + MAX_PAUSE).toISOString()}: usage limit`))).toBe(true);
    expect(h.db.query("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released'").all()).toEqual([{ g: "agent_paused" }]);
    expect(reported()).toEqual({ source: "token", status: "paused", reason: "usage limit", until: T0 + MAX_PAUSE });
    for (const step of [3_600_000, 3_600_000]) {
      h.step(step);
      setSystemTime(Date.now() + step);
      await a.run(fakeTracker({ ready: [t1()] }).tr);
      await a.w.tick();
      expect([a.starts(), h.count("task.claimed"), h.count("alert.auth_broken"), reported().until]).toEqual([0, 1, 0, T0 + MAX_PAUSE]);
    }
    h.step(4 * 3_600_000);
    setSystemTime(T0 + MAX_PAUSE);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    await a.w.tick();
    expect([a.starts(), h.state(), reported().status]).toEqual([1, "working", "ok"]);
  } finally {
    setSystemTime();
  }
});

test("a restarted runner reads its agent's pause from node.db: it reports the same end, starts no session, spends no provider retry, and starts once the pause ends", async () => {
  setSystemTime(T0);
  try {
    const h = setup();
    const a = h.node("a");
    a.ndb.run("INSERT INTO pauses VALUES (?, 'claude', 'token', 'quota', ?, ?, NULL)", [root, T0 + 3_600_000, T0 - 1]);
    const b = a.restart();
    const reported = () => JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE name = 'a'").get()!.auth).claude;
    await a.run(fakeTracker({ ready: [t1()] }).tr, b);
    expect([a.starts(), h.state(), h.count("task.requeued")]).toEqual([0, "open", 0]);
    expect(h.db.query("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released'").all()).toEqual([{ g: "agent_paused" }]);
    expect(reported()).toEqual({ source: "token", status: "paused", reason: "usage limit", until: T0 + 3_600_000 });
    h.step(3_600_000);
    setSystemTime(T0 + 3_600_000);
    await a.run(fakeTracker({ ready: [t1()] }).tr, b);
    await b.tick();
    expect([a.starts(), h.state(), h.count("task.requeued"), reported().status]).toEqual([1, "working", 0, "ok"]);
  } finally {
    setSystemTime();
  }
});

test("a claimed session's clone gets a pre-push hook naming the areas other tasks hold", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Rework api" });
  claim(h.db, T0, 1, 2, { area: { paths: ["src/api/**"], mode: "exclusive" } });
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

test("a renew racing a report ends the claim and stops its session", async () => {
  for (let i = 0; i < 10; i++) {
    const h = setup();
    const a = h.node(`a${i}`);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const [, reported] = await Promise.all([a.w.tick(), a.w.report("acme/web", "gh-1", "https://pr/1")]);
    await a.w.tick();
    expect([reported, a.hold().state]).toEqual([true, "ended"]);
    expect(a.cmds).toContain("tmux kill-window -t @0");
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
  expect([a.hold().state, h.state(), h.count("task.requeued"), a.cmds.filter((c) => /kill-window/.test(c))]).toEqual(["lost", "requeued", 1, ["tmux kill-window -t @0"]]);
});

test("a check whose read of an orphan is answered after the renew timer revived it keeps the claim", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  h.step(LEASE);
  h.sweep();
  const real = a.io.fetch;
  let read!: () => void;
  const reading = new Promise<void>((ok) => (read = ok));
  let answer!: () => void;
  const answered = new Promise<void>((ok) => (answer = ok));
  a.io.fetch = (async (r: Request) => {
    if (r.method !== "GET" || !new URL(r.url).pathname.endsWith("/tasks/T-1")) return real(r);
    const got = await real(r);
    read();
    await answered;
    return got;
  }) as typeof fetch;
  const now = Date.now();
  try {
    setSystemTime(now + 10 * LEASE);
    const checked = a.w.check({ ...t1(), repo: "acme/web" });
    await reading;
    await a.w.renew();
    answer();
    expect([await checked, a.hold().state, h.state(), h.count("task.revived"), a.cmds.filter((c) => /kill-window/.test(c))]).toEqual(["mine", "held", "working", 1, []]);
  } finally {
    setSystemTime();
  }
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
  expect([a.hold().state, h.state(), h.count("alert.session_dead"), kills()]).toEqual(["ended", "in_review", 0, ["tmux kill-window -t @0"]]);
});

test("a tracker write or artifact on a lapsed lease renews it first, as the report does, also after two unanswered tries", async () => {
  const h = setup({ waitMs: 1 });
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  h.step(LEASE);
  h.sweep();
  await a.w.attach("acme/web", "gh-1", "finding", { title: "Bug 1", body: "" });
  h.step(LEASE + 1);
  const real = a.io.fetch;
  let cut = 2;
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/tracker") && cut-- > 0 ? new Response("", { status: 502 }) : real(r))) as typeof fetch;
  await a.w.track("acme/web", "gh-1", { op: "comment", body: "hi" });
  expect([a.hold().state, h.state(), h.count("task.revived"), h.count("task.artifact")]).toEqual(["held", "working", 1, 1]);
});

test("a write that renewed its lease is tried again without another renew, so a comment whose reply was lost is posted once", async () => {
  const h = setup({ waitMs: 1 });
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  h.step(LEASE + 1);
  const real = a.io.fetch;
  const keys: (string | null)[] = [];
  let renews = 0;
  a.io.fetch = (async (r: Request) => {
    if (r.url.endsWith("/v1/renew")) renews++;
    const res = await real(r);
    if (!r.url.endsWith("/tracker") || !res.ok) return res;
    if (keys.push(r.headers.get("Idempotency-Key")) < 3) throw new Error("timeout: answer lost");
    return res;
  }) as typeof fetch;
  await a.w.track("acme/web", "gh-1", { op: "comment", body: "hi" });
  expect([renews, keys.length, new Set(keys).size]).toEqual([1, 3, 1]);
});

test("a renew the hub does not answer while a write waits on it is tried again with the write, three tries in all", async () => {
  const h = setup({ waitMs: 1 });
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const real = a.io.fetch;
  let cut = 2;
  let renews = 0;
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/v1/renew") && ++renews && cut-- > 0 ? new Response("", { status: 502 }) : real(r))) as typeof fetch;
  const finding = (title: string) => a.w.attach("acme/web", "gh-1", "finding", { title, body: "" });
  h.step(LEASE + 1);
  await finding("Bug 1");
  expect([a.hold().state, renews, h.count("task.artifact")]).toEqual(["held", 3, 1]);
  h.step(LEASE + 1);
  cut = 3;
  renews = 0;
  await expect(finding("Bug 2")).rejects.toThrow("502");
  expect([a.hold().state, renews, h.count("task.artifact")]).toEqual(["held", 3, 1]);
});

test("a write whose reply was lost is stored once; one whose every reply was lost is a new write when repeated later, except a comment or claim", async () => {
  const h = setup({ waitMs: 1 });
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const real = a.io.fetch;
  let lose = 0;
  a.io.fetch = (async (r: Request) => {
    const res = await real(r);
    if (res.ok && /\/(artifacts|tracker)$/.test(r.url) && lose-- > 0) throw new Error("timeout: answer lost");
    return res;
  }) as typeof fetch;
  lose = 2;
  await a.w.attach("acme/web", "gh-1", "finding", { title: "Bug 1", body: "" });
  expect(h.count("task.artifact")).toBe(1);
  const notes = (handoff: string) => a.w.attach("acme/web", "gh-1", "notes", { handoff });
  lose = 3;
  await expect(notes("A")).rejects.toThrow("answer lost");
  await notes("B");
  await notes("A");
  expect(await a.w.notes("acme/web", "gh-1")).toEqual({ handoff: "A" });
  const queued = (op: string) => h.db.query<{ n: number }, [string]>("SELECT count(*) n FROM outbox WHERE op = ?").get(op)!.n;
  const [claims, lapse] = [queued("claim"), () => (h.step(LEASE), h.sweep())];
  for (const [op, before] of [[{ op: "comment", body: "hi" }], [{ op: "comment", body: "on a lapsed lease" }, lapse], [{ op: "claim" }], [{ op: "park" }]] as [{ op: string }, (() => void)?][]) {
    before?.();
    lose = 3;
    await expect(a.w.track("acme/web", "gh-1", op)).rejects.toThrow("answer lost");
    h.db.run("UPDATE outbox SET done_at = ?", [T0]);
    await a.w.track("acme/web", "gh-1", op);
  }
  expect([queued("comment"), queued("claim") - claims, queued("park")]).toEqual([2, 1, 2]);
  await a.w.track("acme/web", "gh-1", { op: "comment", body: "hi" });
  expect(queued("comment")).toBe(3);
});

test("a write the hub refuses again after a renew is given up, a later one is not answered with that refusal, and a revoked token cuts its wait short", async () => {
  const h = setup({ waitMs: 60_000 });
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const real = a.io.fetch;
  const answer = (status: number, error: string) => Response.json({ error, message: error }, { status });
  let deny = true;
  const used: (string | null)[] = [];
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/tracker") ? (used.push(r.headers.get("idempotency-key")), deny ? answer(403, "forbidden") : real(r)) : real(r))) as typeof fetch;
  const write = () => a.w.track("acme/web", "gh-1", { op: "comment", body: "hi" });
  await expect(write()).rejects.toThrow("forbidden");
  deny = false;
  await write();
  expect([used.length, new Set(used).size]).toEqual([3, 3]);
  let asked = () => {};
  const sent = new Promise<void>((done) => (asked = done));
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/tracker") ? (asked(), answer(502, "down")) : answer(401, "token_revoked"))) as typeof fetch;
  const waiting = write().catch((e: Error) => e.message);
  await sent;
  await Bun.sleep(5);
  await a.w.get("/v1/status").catch(() => {});
  expect(await Promise.race([waiting.then(() => "over"), Bun.sleep(2_000).then(() => "still waiting")])).toBe("over");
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

test("a report the hub took whose answer was lost keeps its session until the next renew finds it, which stops it; the hub moved the ticket to review with the report", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = "https://pr/1";
  const started = a.cmds.length;
  const tr = fakeTracker({ inProgress: [t1()] });
  a.live.drop = "/report";
  await a.run(tr.tr);
  a.live.drop = "";
  expect([h.state(), a.hold().state, tr.calls]).toEqual(["in_review", "held", ["review gh-1 PR: https://pr/1"]]);
  expect(a.cmds.slice(started).filter((c) => /kill/.test(c))).toEqual([]);
  await a.w.tick();
  expect([a.hold().state, tr.calls]).toEqual(["ended", ["review gh-1 PR: https://pr/1"]]);
  expect(a.cmds.slice(started)).toContain("tmux kill-window -t @0");
});

// A window that closed, its report taken by the hub but unanswered, and then a restart.
const unanswered = async (ms?: Parameters<typeof setup>[0]) => {
  const h = setup(ms);
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.pr = "https://pr/1";
  a.live.drop = "/report";
  await a.run(fakeTracker({ inProgress: [t1()] }).tr);
  a.live.drop = "";
  expect([h.state(), a.hold().state]).toEqual(["in_review", "held"]);
  return { h, a, w: a.restart() };
};

test("a report the hub took whose answer was lost, its window gone, is found by a restarted runner's first tick, which removes Antigravity's login copy and reports nothing twice", async () => {
  const { h, a, w } = await unanswered();
  const login = join(root, "a", "acme/web/gh-1.antigravity/.gemini/antigravity-cli/antigravity-oauth-token-unified");
  mkdirSync(join(login, ".."), { recursive: true });
  writeFileSync(login, "{}");
  await w.tick();
  expect([a.hold().state, existsSync(login)]).toEqual(["ended", false]);
  await w.tick();
  expect(["task.in_review", "task.requeued", "task.released"].map(h.count)).toEqual([1, 0, 0]);
});

test("a tick ends no windowless claim the hub does not hold in review, nor asks about one with a window, starting or handed off", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  const asked: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => (r.method === "GET" && asked.push(new URL(r.url).pathname), fetch0(r))) as typeof fetch;
  const tick = async () => (asked.splice(0), await a.w.tick(), [a.hold().state, asked.filter((p) => p === "/v1/tasks/T-1").length]);
  expect(await tick()).toEqual(["held", 0]);
  a.w.started("acme/web", "gh-1");
  expect(await tick()).toEqual(["held", 1]);
  a.live.wins = ["acme/web/gh-1"];
  expect(await tick()).toEqual(["held", 0]);
  a.live.wins = [];
  a.live.listFail = true;
  expect(await tick()).toEqual(["held", 0]);
  a.live.listFail = false;
  const handoff = join(root, "a", "acme/web/gh-1.handoff");
  mkdirSync(join(handoff, ".."), { recursive: true });
  writeFileSync(handoff, "{}");
  expect(await tick()).toEqual(["held", 0]);
});

test("a feedback round claimed while the tick asks about the reported attempt before it stays held", async () => {
  const { h, a, w } = await unanswered();
  const old = a.hold().attempt_id;
  const fetch0 = a.io.fetch;
  let claimed = 0;
  a.io.fetch = (async (r: Request) => {
    const res = await fetch0(r);
    if (r.method === "GET" && new URL(r.url).pathname === "/v1/tasks/T-1" && !claimed++) {
      h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'x' WHERE id = 1");
      const [g] = await w.next({ max: 1, repos: ["acme/web"] });
      await w.hold("acme/web", "gh-1", g!);
    }
    return res;
  }) as typeof fetch;
  await w.tick();
  expect([claimed, a.hold().attempt_id > old, a.hold().state]).toEqual([1, true, "held"]);
});

test("a hub that hangs on a windowless claim's check holds up no renew, and the tick for one short timeout however many there are", async () => {
  const { a, w } = await unanswered({ callMs: 60_000, retryMs: 1000 });
  for (const n of [2, 3, 4]) a.ndb.run("INSERT INTO attempts (repo, ticket, task, attempt_id, fence, state, lease_until) VALUES ('acme/web', ?, ?, ?, 1, 'held', ?)", [`gh-${n}`, `T-${n}`, 90 + n, Date.now() + LEASE]);
  const fetch0 = a.io.fetch;
  let hung = 0;
  a.io.fetch = ((r: Request) => (r.method === "GET" && /\/v1\/tasks\/T-\d+$/.test(new URL(r.url).pathname) ? (hung++, new Promise((_, no) => r.signal.addEventListener("abort", () => no(new Error("timed out"))))) : fetch0(r))) as typeof fetch;
  const from = performance.now();
  let ticked = false;
  const tick = w.tick().then(() => (ticked = true));
  while (!hung) await Bun.sleep(1);
  await w.renew();
  expect(ticked).toBe(false);
  await tick;
  expect(hung).toBe(4);
  expect(performance.now() - from).toBeLessThan(2500);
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

const roundGrant = async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  const head = () => h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  const post = async (body: string) => {
    expect((await h.send(h.owner, "/v1/tasks/T-1/messages", { kind: "status", body })).status).toBe(200);
    const id = head();
    return h.db.query<{ data: string }, [number]>("SELECT data FROM events WHERE id = ?").all(id).map((r): FeedEvent => ({ id, at: "", kind: "task.message", actor_id: null, subject_type: "task", subject_id: 1, payload: JSON.parse(r.data) }))[0]!;
  };
  const round = (backlog: FeedEvent[], through = head()) => a.w.hold("acme/web", "gh-1", { ...g!, backlog, through });
  const pending = a.w.inbox("acme/web", "gh-1");
  return { a, post, round, queued: () => pending.list().map((m) => /m\d+/.exec(m.text)![0]) };
};

test("a round the same runner takes again before its session reads the inbox queues each pending message once, and one its feed passed before the first claim", async () => {
  const { a, post, round, queued } = await roundGrant();
  const m1 = await post("m1");
  const through = m1.id;
  const m2 = await post("m2");
  await deliverEvent(a.ndb, {}, m2, () => {});
  await round([m1], through);
  expect(queued()).toEqual(["m1"]);
  const m3 = await post("m3");
  await deliverEvent(a.ndb, {}, m3, () => {});
  await round([m1, m2, m3]);
  expect(queued()).toEqual(["m1", "m3", "m2"]);
});

test("a runner whose token leaves out one of its repos asks only for the others, warns once per repo, and follows a scope that changes while it runs", async () => {
  const h = setup();
  const a = h.node("a", false, { repos: ["acme/api", "acme/web"].map((name) => ({ name, path: join(root, `src-${name.slice(5)}`) })) });
  const scope = (...repos: string[]) => h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [JSON.stringify({ repos, actions: ["*"] })]);
  const real = a.io.fetch;
  const asked: string[][] = [];
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname === "/v1/claim-next" && asked.push((await r.clone().json()).repos), real(r))) as typeof fetch;
  const both = ["acme/api", "acme/web"];
  scope("acme/web");
  expect((await a.w.next({ max: 1, repos: both })).map((g) => g.task.id)).toEqual(["T-1"]);
  expect(await a.w.next({ max: 1, repos: ["acme/api"] })).toEqual([]);
  a.w.newPass();
  await a.w.next({ max: 1, repos: ["acme/api"] });
  expect(asked).toEqual([["acme/web"]]);
  scope("acme/api");
  await a.w.tick();
  await a.w.next({ max: 1, repos: both });
  scope("*");
  await a.w.tick();
  await a.w.next({ max: 1, repos: both });
  expect(asked.slice(1)).toEqual([["acme/api"], both]);
  const warn = (repo: string) => `WARN this runner's token does not cover ${repo}: it gets no work there; on the hub host, run tender agent new <name> --force --repos <all its repos> and join again, or drop them from repos`;
  expect(a.logs.filter((l) => l.includes("does not cover"))).toEqual([warn("acme/api"), warn("acme/web")]);
});

test("an answer to a renew sent before the last one heard does not bring back the scope it was sent under", async () => {
  const h = setup();
  const a = h.node("a", false, { repos: ["acme/api", "acme/web"].map((name) => ({ name, path: join(root, `src-${name.slice(5)}`) })) });
  const scope = (...repos: string[]) => h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [JSON.stringify({ repos, actions: ["*"] })]);
  scope("acme/web");
  await a.w.next({ max: 1, repos: ["acme/web"] });
  const real = a.io.fetch;
  const asked: string[][] = [];
  let hold: Promise<void> | undefined;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/v1/claim-next") asked.push((await r.clone().json()).repos);
    const wait = path === "/v1/renew" ? hold : undefined;
    if (wait) hold = undefined;
    const res = await real(r);
    await wait;
    return res;
  }) as typeof fetch;
  const gate = Promise.withResolvers<void>();
  hold = gate.promise;
  const late = a.w.waitFor("gh-1", "claude");
  await Bun.sleep(20);
  scope("*");
  await a.w.tick();
  gate.resolve();
  await late.catch(() => {});
  await a.w.next({ max: 1, repos: ["acme/api", "acme/web"] });
  expect(asked.at(-1)).toEqual(["acme/api", "acme/web"]);
  expect(a.logs.filter((l) => l.includes("does not cover"))).toHaveLength(1);
});

test("a message a worker session posted itself is not queued for that attempt, only for a later one", async () => {
  const { a, post, round, queued } = await roundGrant();
  await round([], 0);
  const own = await post("m1");
  const { attempt_id } = a.ndb.query<{ attempt_id: number }, []>("SELECT attempt_id FROM attempts").get()!;
  for (const [id, by] of [[own.id, attempt_id], [own.id + 1, attempt_id - 1]] as const) await deliverEvent(a.ndb, {}, { ...own, id, payload: { ...(own.payload as object), body: `m${id}`, attempt_id: by } }, () => {});
  expect(queued()).toEqual([`m${own.id + 1}`]);
});

test("a backlog that fails to queue leaves no claim recorded and nothing queued", async () => {
  const { a, post, round, queued } = await roundGrant();
  const m1 = await post("m1");
  const bad: FeedEvent = {
    ...m1,
    id: m1.id + 1,
    payload: {
      get body(): string {
        throw new Error("unreadable");
      },
    },
  };
  await expect(round([m1, bad], m1.id)).rejects.toThrow("unreadable");
  expect([a.ndb.query("SELECT 1 FROM attempts").all().length, queued()]).toEqual([0, []]);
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

test("a pull a proxy gave up on (408) is sent again under its key", async () => {
  const h = setup();
  const a = h.node("a");
  const keys: (string | null)[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const res = await fetch0(r);
    return new URL(r.url).pathname.endsWith("/claim-next") && keys.push(r.headers.get("idempotency-key")) === 1 ? new Response("timeout", { status: 408 }) : res;
  }) as typeof fetch;
  expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
  expect((await a.w.next({ max: 1, repos: ["acme/web"] })).map((g) => g.task.id)).toEqual(["T-1"]);
  expect([keys[0] === keys[1], h.count("task.claimed")]).toEqual([true, 1]);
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

for (const path of ["/claim-next", "/startup"])
  test(`no pull goes out before the Retry-After of a refused ${path} has passed; one that can wait longer sleeps it out and then pulls`, async () => {
    const h = setup();
    const a = h.node("a");
    const sent: string[] = [];
    const fetch0 = a.io.fetch;
    let limited = true;
    a.io.fetch = (async (r: Request) => {
      const url = new URL(r.url);
      sent.push(url.pathname + url.search);
      if (!limited || !url.pathname.endsWith(path)) return fetch0(r);
      limited = false;
      return Response.json({ error: "rate_limited", message: "slow down" }, { status: 429, headers: { "retry-after": "1" } });
    }) as typeof fetch;
    const at = performance.now();
    expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
    const before = sent.length;
    expect(await a.w.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
    expect(await a.w.next({ max: 1, repos: ["acme/web"], wait: 0.01 })).toEqual([]);
    expect(sent.length).toBe(before);
    expect((await a.w.next({ max: 1, repos: ["acme/web"], wait: 5 })).map((g) => g.task.id)).toEqual(["T-1"]);
    expect(performance.now() - at).toBeGreaterThanOrEqual(1000);
    expect(Number(/wait=(.+)/.exec(sent.at(-1)!)![1])).toBeLessThan(5);
  });

test("a startup call that fails while a pull sleeps extends the wait, and one without a Retry-After does not shorten it", async () => {
  const h = setup();
  const a = h.node("a");
  const sent: string[] = [];
  const answers = ["1", "60", undefined];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const { pathname } = new URL(r.url);
    if (!/startup|claim-next/.test(pathname)) return fetch0(r);
    sent.push(pathname);
    const after = answers.shift();
    return Response.json({ error: "busy", message: "busy" }, { status: 503, headers: after ? { "retry-after": after } : {} });
  }) as typeof fetch;
  const pull = (wait?: number) => a.w.next({ max: 1, repos: ["acme/web"], wait });
  expect(await pull()).toEqual([]);
  const sleeping = pull(20);
  await a.w.tick();
  expect(await sleeping).toEqual([]);
  await a.w.tick();
  expect(await pull(20)).toEqual([]);
  expect(sent).toEqual(["/v1/startup", "/v1/startup", "/v1/startup"]);
});

test("a token refused while a pull sleeps out its Retry-After ends the sleep, so the shutdown does not wait for it", async () => {
  const h = setup();
  const a = h.node("a");
  a.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/startup")) return Response.json({ requeued: [] });
    if (new URL(r.url).pathname.endsWith("/claim-next")) return Response.json({ error: "busy", message: "busy" }, { status: 503, headers: { "retry-after": "20" } });
    return Response.json({ error: "token_revoked", message: "revoked" }, { status: 401 });
  }) as typeof fetch;
  await a.w.next({ max: 1, repos: ["acme/web"] });
  const at = performance.now();
  const pull = a.w.next({ max: 1, repos: ["acme/web"], wait: 25 });
  await a.w.tick();
  expect([await pull, a.w.refusedToken()]).toEqual([[], "token_revoked"]);
  expect(performance.now() - at).toBeLessThan(5000);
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

test("a give-back sent again waits only its retry timeout on a hub that never answers", async () => {
  const h = setup({ retryMs: 200 });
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
  expect(Date.now() - t0).toBeLessThan(2000);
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
    expect([(await a.w.next({ max: 1, repos: ["acme/web"] })).map((g) => g.task.id), h.state(), h.count("alert.session_dead")]).toEqual([swept ? [] : ["T-1"], swept ? "requeued" : "claimed", 0]);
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
    expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "requeued", 1]);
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

test("an ask returns its hub id, the same for a replayed round, and the answer to a question holding a token is found by that id", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const question = `Is ${FAKE_TOKEN} the right key?`;
  const id = await a.w.ask("acme/web", "gh-1", question, "1");
  expect(id).toBe(1);
  expect(await a.w.ask("acme/web", "gh-1", question, "1")).toBe(id);
  expect(h.db.query<{ question: string }, []>("SELECT question FROM asks").get()).toEqual({ question: "Is [redacted] the right key?" });
  expect(await a.w.answer("acme/web", "gh-1", id!)).toBeUndefined();
  expect((await h.send(h.owner, `/v1/asks/${id}/answer`, { answer: "Postgres" })).status).toBe(200);
  expect(await a.w.answer("acme/web", "gh-1", id!)).toMatchObject({ id: `ask:${id}`, body: "Postgres", author: "nejc" });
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

test("a claim this runner released stays ended at its next check: no stop, not lost", async () => {
  const h = setup();
  const a = h.node("a");
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"] });
  await a.w.hold("acme/web", "gh-1", g!);
  a.w.started("acme/web", "gh-1");
  const t = { ...t1(), repo: "acme/web" };
  await a.w.check(t);
  expect([a.hold().state, h.state()]).toEqual(["ended", "open"]);
  const kills = a.cmds.filter((c) => /kill-window/.test(c)).length;
  await a.w.check(t);
  expect([a.hold().state, a.cmds.filter((c) => /kill-window/.test(c)).length]).toEqual(["ended", kills]);
});

test("a held working claim whose clone is gone is stopped with proof of exit, not left refused by release", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([h.state(), existsSync(join(root, "a", "acme/web/gh-1"))]).toEqual(["working", true]);
  rmSync(join(root, "a", "acme/web/gh-1"), { recursive: true, force: true });
  await expect(a.w.check({ ...t1(), repo: "acme/web" })).resolves.toBeUndefined();
  expect([a.hold().state, h.state(), h.count("task.requeued")]).toEqual(["lost", "requeued", 1]);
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
    expect([a.hold().state, h.state()]).toEqual(misses === 1 ? ["held", "claimed"] : ["lost", "requeued"]);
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
  const h = setup({ retryMs: 1000 });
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
  expect(performance.now() - t0).toBeLessThan(3000);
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

const appRevokes = (a: ReturnType<ReturnType<typeof setup>["node"]>, answer: () => Promise<Response> = async () => new Response(null, { status: 204 })) => {
  const seen: string[] = [];
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (r.url === "https://api.github.com/installation/token" ? (seen.push(`${r.method} ${r.headers.get("authorization")}`), answer()) : real(r))) as typeof fetch;
  return seen;
};

test("a claim that is canceled, runs out its lease or is dropped revokes its App token once, and one still held keeps it", async () => {
  for (const how of ["cancel", "lapse", "drop"]) {
    const h = setup({ retryMs: 200 });
    const a = h.node("a");
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const file = join(root, "a/acme/web/gh-1.ghtoken");
    writeFileSync(file, "ghs_x");
    const seen = appRevokes(a);
    await a.w.renew();
    expect([how, a.hold().state, seen, readFileSync(file, "utf8")]).toEqual([how, "held", [], "ghs_x"]);
    if (how === "cancel") await h.send(h.owner, "/v1/tasks/T-1/cancel");
    if (how === "lapse") {
      a.ndb.run("UPDATE attempts SET lease_until = ?", [Date.now()]);
      const real = a.io.fetch;
      a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/renew") ? Promise.reject(new Error("no route")) : real(r))) as typeof fetch;
    }
    if (how === "drop") a.w.drop("acme/web", "gh-1");
    else await a.w.renew();
    await a.w.renew();
    expect([how, seen, readFileSync(file, "utf8")]).toEqual([how, ["DELETE Bearer ghs_x"], ""]);
    a.w.close();
    rmSync(join(root, "a"), { recursive: true });
  }
});

test("a claim on the host's gh login that is canceled, dropped or whose emptying was missed ends with an empty token file and no revoke", async () => {
  for (const how of ["cancel", "drop", "tick"]) {
    const h = setup();
    const a = h.node("a");
    const seen = appRevokes(a);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    const file = join(root, "a/acme/web/gh-1.ghtoken");
    writeFileSync(file, "host");
    if (how === "cancel") await h.send(h.owner, "/v1/tasks/T-1/cancel");
    if (how === "tick") {
      a.live.pr = "https://pr/1";
      await a.run(fakeTracker({ inProgress: [t1()] }).tr);
      expect([a.hold().state, readFileSync(file, "utf8")]).toEqual(["ended", ""]);
      a.live.wins = [];
      writeFileSync(file, "host");
    }
    if (how === "drop") a.w.drop("acme/web", "gh-1");
    else await a.w.tick();
    expect([how, readFileSync(file, "utf8"), seen]).toEqual([how, "", []]);
    a.w.close();
    rmSync(join(root, "a"), { recursive: true });
  }
});

test("a refused token's halt ends only once the App tokens of its held and ended claims are revoked, or the revoke failed", async () => {
  for (const [state, fails] of [["held", false], ["ended", false], ["held", true]] as const) {
    const h = setup();
    const a = h.node("a");
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.wins = ["acme/web/gh-1"];
    if (state === "ended") a.live.pr = "https://pr/1";
    if (state === "ended") await a.run(fakeTracker({ inProgress: [t1()] }).tr);
    expect(a.hold().state).toBe(state);
    a.live.listFail = true;
    await revoke(h, a);
    a.live.listFail = false;
    writeFileSync(join(root, "a/acme/web/gh-1.ghtoken"), "ghs_x");
    let done = false;
    const seen = appRevokes(a, async () => {
      await Bun.sleep(50);
      done = true;
      if (fails) throw new Error("no route");
      return new Response(null, { status: 204 });
    });
    expect(await a.w.halt()).toBe(true);
    expect([state, seen, done, a.logs.some((l) => l.includes("App token not revoked"))]).toEqual([state, ["DELETE Bearer ghs_x"], true, fails]);
    a.w.close();
    rmSync(join(root, "a"), { recursive: true });
  }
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

test("a due claim is renewed in its own request on a retry's timeout, the rest in one request on the full call: on a hub that answers past the retry timeout the due claim is stopped and the other renewed", async () => {
  const h = setup({ retryMs: 200, callMs: 2000 });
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
    if (path === "/v1/renew" || path.endsWith("/exited")) await Bun.sleep(400);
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
  const h = setup({ retryMs: 200 });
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
    if (path === "/v1/renew" || path.endsWith("/exited")) await Bun.sleep(300);
    if (r.signal.aborted) throw r.signal.reason;
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  await Bun.sleep(300);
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

test("a refused token's halt also stops a window an ended claim left and clears its App token; the hub's review state stays", async () => {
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
  const before = a.cmds.length;
  a.live.kill = 1;
  expect(await a.w.halt()).toBe(false);
  a.live.kill = 0;
  expect(await a.w.halt()).toBe(true);
  expect(a.cmds.slice(before).filter((c) => c === "tmux kill-window -t @0")).toHaveLength(2);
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
  const h = setup({ retryMs: 200 });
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
  const kills0 = a.cmds.filter((c) => c.startsWith("tmux kill-window")).length;
  let killsAtProof = -1;
  a.io.fetch = (async (r: Request) => {
    if (!new URL(r.url).pathname.endsWith("/exited")) return fetch(r);
    killsAtProof = a.cmds.filter((c) => c.startsWith("tmux kill-window")).length;
    return new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
  }) as typeof fetch;
  const started = Date.now();
  expect(await a.w.halt()).toBe(true);
  expect(killsAtProof - kills0).toBe(2);
  expect(Date.now() - started).toBeLessThan(3000);
  expect(rows()).toEqual([{ ticket: "gh-1", state: "ended" }, { ticket: "gh-2", state: "lost" }]);
}, 20_000);

test("a tick that meets a refused token goes straight to shutdown: both sessions stop though the hub answers nothing after the 401", async () => {
  const h = setup({ retryMs: 200 });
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
  const before = a.cmds.length;
  await a.w.stopAll(async () => {
    throw new Error("no retry expected");
  });
  over = true;
  for (const f of hung) f();
  expect(a.cmds.slice(before).filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(2);
  expect(calls).toEqual(["/installation/token", "/v1/tasks/T-2/exited"]);
  expect(Date.now() - started).toBeLessThan(3000);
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
  const before = a.cmds.length;
  await a.w.stopAll(async () => {
    throw new Error("no retry expected");
  });
  expect(a.cmds.slice(before).filter((c) => c.startsWith("tmux kill-window"))).toHaveLength(2);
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

test("runner.accept rides on every claim-next and renew a runner sends, heartbeat and waitFor included, from with routedOnly, and the hub stores it", async () => {
  const h = setup();
  h.db.run(`UPDATE tasks SET labels = '["runner:a"]' WHERE id = 1`);
  const a = h.node("a", false, { runner: { accept: { routedOnly: true } } });
  const sent: [string, Record<string, unknown>][] = [];
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/v1/renew" || path === "/v1/claim-next") sent.push([path, await r.clone().json()]);
    return real(r);
  }) as typeof fetch;
  await a.w.tick();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  h.step(LEASE);
  await a.w.tick();
  await a.w.waitFor("T-9", "claude");
  expect(h.state()).toBe("working");
  expect(new Set(sent.map(([p, b]) => `${p} ${(b.holds as unknown[] | undefined)?.length ?? "-"}`))).toEqual(new Set(["/v1/renew 0", "/v1/claim-next -", "/v1/renew 1"]));
  for (const [, b] of sent) expect(b.accept).toEqual({ routed_only: true });
  const stored = (name: string) => h.db.query<{ accept: string | null }, [string]>("SELECT accept FROM identities WHERE name = ?").get(name)!.accept;
  expect(stored("a")).toBe('{"routed_only":true}');
  const b = h.node("b");
  await b.w.tick();
  expect(stored("b")).toBeNull();
  const c = h.node("c", false, { runner: { accept: { routedOnly: true, from: "owner" } } });
  await c.w.tick();
  expect(stored("c")).toBe('{"routed_only":true,"from":"owner"}');
});

test("a renew goes out on its own schedule while the tick's App token refresh hangs", async () => {
  const h = setup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const real = a.io.fetch;
  let minting!: () => void;
  const hung = new Promise<void>((ok) => (minting = ok));
  const unhang = new AbortController();
  a.io.fetch = (async (r: Request) => {
    if (!new URL(r.url).pathname.endsWith("/github-token")) return real(r);
    minting();
    return new Promise((_, no) => unhang.signal.addEventListener("abort", () => no(new Error("hung"))));
  }) as typeof fetch;
  // A restarted worker knows no token expiry, so its first tick refreshes it.
  const w = a.restart();
  const ticked = w.tick();
  await hung;
  const before = h.renews();
  const renewed = await Promise.race([w.renew().then(() => true), Bun.sleep(1000).then(() => false)]);
  unhang.abort();
  await ticked;
  expect([renewed, h.renews() - before]).toEqual([true, 1]);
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
  expect(script).toContain(`--read-file '${findBun([])}' --read '${tenderFixture()}/src' --read-file '${file}' --allow-domain 'http://hub/v1/**' -- env 'TENDER_SESSION=${file}' 'PATH=${join(dir, "gh-1.tmpdir", "bin")}:'"$PATH" `);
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

const judgeTask = (h: ReturnType<typeof setup>, o: object = {}) =>
  propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "claude", model: "sonnet", prompt: "p", candidates: [], ...o }), kind: INTAKE_KIND, dedupeKey: `intake:judge:x@${T0}`, priority: 1 }).task.id;
const settled = async (h: ReturnType<typeof setup>, id: number) => {
  for (let i = 0; i < 100 && h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state !== "done"; i++) await new Promise((r) => setTimeout(r, 1));
  return h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
};

test("an intake grant runs in the background holding one host slot, renewed by the tick until its report lands", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  expect(g!.task.id).toBe(`T-${id}`);
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  expect(a.w.intakeRuns()).toBe(1);
  await a.w.tick();
  expect(h.renews()).toBe(1);
  answer({ verdict: { reply: { worth: 1 } } });
  expect(await settled(h, id)).toBe("done");
  expect(a.w.intakeRuns()).toBe(0);
  await a.w.tick();
  expect(h.renews()).toBe(1);
});

test("a pass dispatches an intake grant to the runner side and counts a run in flight against maxConcurrent", async () => {
  const h = setup();
  const a = h.node("a", false, { runner: { maxConcurrent: 1 } });
  const { tr } = fakeTracker({ ready: [t1()] });
  const id = judgeTask(h, { agent: "nobody" });
  await a.run(tr);
  expect(await settled(h, id)).toBe("done");
  expect(h.db.query<{ body: string }, [number]>("SELECT body FROM artifacts WHERE task_id = ? AND kind = 'verdict'").get(id)!.body).toBe(JSON.stringify({ error: "not a judge task this runner can run" }));
  const b = h.node("b", false, { runner: { maxConcurrent: 1 } });
  const second = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:y@1", priority: 1 }).task.id;
  const [g] = await b.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  expect(g!.task.id).toBe(`T-${second}`);
  b.w.intake(g!, () => new Promise(() => {}));
  await b.run(tr);
  expect(b.starts()).toBe(0);
  expect(h.state()).toBe("open");
});

test("a runner leaves a remote hub's judge task to others while its login for the judge's agent, which none of its repos uses, is broken", async () => {
  const h = setup(undefined, { agent: "claude", repos: ["acme/web"] });
  h.db.run("UPDATE tasks SET state = 'canceled' WHERE id = 1");
  repoFiles["config.yaml"] = "agent: codex\n";
  setBaseSha("b".repeat(40));
  rmSync(join(root, CLAUDE_TOKEN));
  const a = h.node("a");
  const id = judgeTask(h);
  const { tr } = fakeTracker({});
  await a.run(tr);
  await a.run(tr);
  expect([h.count("task.claimed"), h.count("task.failed")]).toEqual([0, 0]);
  writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
  await a.run(tr);
  expect([h.count("task.claimed"), await settled(h, id)]).toEqual([1, "done"]);
});

test("a runner whose session ends on a usage limit of the judge's agent claims no judge task in that same pass", async () => {
  const h = setup(undefined, { agent: "claude", repos: ["acme/web"] });
  const a = h.node("a");
  const { tr } = fakeTracker({ ready: [t1()] });
  await a.run(tr);
  expect(h.state()).toBe("working");
  const id = judgeTask(h);
  claudeFile(join(root, "a/acme/web/gh-1"), "s.jsonl", JSON.stringify({ ...PROVIDER_ERRORS.claudeQuota, timestamp: new Date(Date.now() + 1000).toISOString() }));
  await a.run(tr);
  expect(a.logs).toContain("[tender] stop gh-1: claude quota");
  expect(h.db.query("SELECT state, attempt_id FROM tasks WHERE id = ?").get(id)).toEqual({ state: "open", attempt_id: null });
});

test("an intake run whose dir cannot be made is given back alone: the session started before it in the batch keeps its claim", async () => {
  const h = setup();
  const a = h.node("a", false, { runner: { maxConcurrent: 3 } });
  const { tr } = fakeTracker({ ready: [t1()] });
  const id = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:z@1", priority: 9 }).task.id;
  const intake = join(root, "a", ".intake");
  mkdirSync(intake, { recursive: true });
  chmodSync(intake, 0o500);
  await a.run(tr).finally(() => chmodSync(intake, 0o700));
  const state = (t: number) => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(t)!.state;
  expect([a.starts(), state(1), state(id)]).toEqual([1, "working", "open"]);
  expect(a.logs.some((l) => l.startsWith(`[tender] gave back T-${id}: its run dir: EACCES`))).toBe(true);
});

const verdictOf = (h: ReturnType<typeof setup>, id: number) => h.db.query<{ body: string }, [number]>("SELECT body FROM artifacts WHERE task_id = ? AND kind = 'verdict'").get(id)?.body;
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 1));
};

test("an answer the hub refuses as invalid is reported as an error verdict over HTTP, so the claim never strands", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  a.w.intake(g!, async () => ({ verdict: { reply: undefined } }));
  expect(await settled(h, id)).toBe("done");
  expect(JSON.parse(verdictOf(h, id)!).error).toStartWith("the hub refused the answer: hub: bad_request: verdict: must be { reply }");
});

test("an intake claim the hub refuses before it runs never runs its work", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  cancel(h.db, T0, 1, id);
  let ran = false;
  a.w.intake(g!, async () => ((ran = true), { verdict: { error: "x" } }));
  await until(() => a.w.intakeRuns() === 0);
  expect(a.w.intakeRuns()).toBe(0);
  expect(ran).toBe(false);
  expect(a.logs.some((l) => l.startsWith(`intake T-${id}: not run:`))).toBe(true);
});

test("an intake run is kept per attempt: a regrant of its task is passed over here, and each attempt holds its own slot", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const ask = { max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true };
  const [g] = await a.w.next(ask);
  const answers: ((v: { verdict: object }) => void)[] = [];
  const work = () => new Promise<{ verdict: object }>((r) => answers.push(r));
  a.w.intake(g!, work);
  await until(() => answers.length === 1);
  h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL WHERE id = ?", [id]);
  expect(await a.w.next(ask)).toEqual([]);
  const again = (await h.send(a.token, "/v1/claim-next", ask)).body.grants[0];
  a.w.intake({ ...again, at: Date.now() }, work);
  await until(() => answers.length === 2);
  expect(a.w.intakeRuns()).toBe(2);
  answers[0]!({ verdict: { error: "late" } });
  await until(() => a.w.intakeRuns() === 1);
  expect(a.w.intakeRuns()).toBe(1);
  answers[1]!({ verdict: { error: "x" } });
  expect(await settled(h, id)).toBe("done");
  expect(a.w.intakeRuns()).toBe(0);
});

test("an intake whose working report got no answer never runs: the grant is given back, so its claim never sits short of the hub's grace", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  const state = () => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  a.live.lose = "/report";
  let ran = false;
  a.w.intake(g!, async () => ((ran = true), { verdict: { reply: 1 } }));
  await until(() => state() === "open");
  expect([ran, a.w.intakeRuns(), state()]).toEqual([false, 0, "open"]);
  expect(a.logs.some((l) => l.startsWith(`intake T-${id}: not run: the hub answered {"task":"T-${id}"`) && l.includes('"state":"claimed"'))).toBe(true);
});

test("an intake whose working report the hub committed but whose reply was lost runs once a renew shows it working, charging no retry", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  a.live.drop = "/report";
  let ran = false;
  a.w.intake(g!, async () => ((ran = true), (a.live.drop = ""), { verdict: { reply: { worth: 1 } } }));
  expect(await settled(h, id)).toBe("done");
  expect([ran, h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.requeued' AND subject_id = ?").get(id)]).toEqual([true, { n: 0 }]);
});

test("an intake whose working report gets a malformed 2xx settles it with one renew, and a malformed renew keeps the last cutoff", async () => {
  const h = setup();
  const a = h.node("a");
  const fetch = a.io.fetch;
  let renewBody: string | undefined;
  a.io.fetch = (async (r: Request) => {
    const res = await fetch(r);
    const path = new URL(r.url).pathname;
    if (path.endsWith("/report") && body.length) return new Response(body.shift(), { status: 200 });
    return path === "/v1/renew" && renewBody ? new Response(renewBody, { status: 200 }) : res;
  }) as typeof fetch;
  const body: string[] = [];
  for (const n of [1, 2]) {
    body.push(n === 1 ? "" : "null");
    const id = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "claude", model: "sonnet", prompt: "p", candidates: [] }), kind: INTAKE_KIND, dedupeKey: `intake:judge:m${n}@1`, priority: 1 }).task.id;
    const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
    let cap!: (secs: number) => number;
    let end!: () => void;
    a.w.intake(g!, (_dir, _signal, secs) => ((cap = secs), new Promise((r) => (end = () => r({ verdict: { reply: 1 } })))));
    await until(() => !!cap);
    renewBody = JSON.stringify({ leases: [{ state: "working", requeue_ms: "1" }] });
    await a.w.tick();
    renewBody = undefined;
    expect(cap(300)).toBe(300);
    end();
    expect(await settled(h, id)).toBe("done");
    expect(h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.requeued' AND subject_id = ?").get(id)).toEqual({ n: 0 });
  }
  expect(a.logs.filter((l) => l.includes("not run"))).toEqual([]);
});
test("an answer that lands after its lease lapsed is sent again after a renew, under a new key, since the hub keeps the refusal under the old", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  h.step(2 * LEASE);
  h.sweep();
  answer({ verdict: { reply: { worth: 1 } } });
  expect(await settled(h, id)).toBe("done");
  await until(() => a.w.intakeRuns() === 0);
  expect(a.w.intakeRuns()).toBe(0);
  expect(a.logs.filter((l) => l.startsWith(`intake T-${id}`))).toEqual([]);
});

test("an answer the hub recorded but whose reply was lost is answered by the hub's stored reply at the next tick, with no false failure", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  a.live.drop = "/report";
  answer({ verdict: { reply: { worth: 1 } } });
  expect(await settled(h, id)).toBe("done");
  await until(() => a.logs.some((l) => l.startsWith(`intake T-${id}: answer not recorded yet`)));
  a.live.drop = "";
  await a.w.tick();
  expect(a.w.intakeRuns()).toBe(0);
  expect(a.logs.filter((l) => l.startsWith(`intake T-${id}`) && !l.includes("answer not recorded yet"))).toEqual([]);
});

test("a runner sweeps, once any command a crashed run left has run out, only real attempt dirs it marked, never through a symlink", async () => {
  const h = setup();
  const a = h.node("a");
  const intake = join(root, "a", ".intake");
  const owned = (d: string) => (mkdirSync(d, { recursive: true }), writeFileSync(join(d, INTAKE_OWNER), ""));
  const [left, done, foreign, elsewhere] = [join(intake, "T-9.4"), join(intake, "T-7.2.done"), join(intake, "T-8.1"), join(root, "elsewhere", "T-6.1")];
  for (const d of [left, done, join(intake, "keep"), elsewhere]) owned(d);
  mkdirSync(foreign);
  writeFileSync(join(intake, "hub.db"), "data");
  symlinkSync(elsewhere, join(intake, "T-6.1"));
  await a.w.tick();
  expect([existsSync(left), existsSync(done), a.w.intakeRuns()]).toEqual([true, true, 3]);
  const now = spyOn(performance, "now").mockReturnValue(performance.now() + INTAKE_CMD_MS);
  try {
    await a.w.tick();
  } finally {
    now.mockRestore();
  }
  expect([existsSync(left), existsSync(done), existsSync(foreign), existsSync(join(intake, "keep")), readFileSync(join(intake, "hub.db"), "utf8"), existsSync(join(elsewhere, INTAKE_OWNER)), a.w.intakeRuns()]).toEqual([false, false, true, true, "data", true, 2]);
  const b = h.node("b");
  owned(join(root, "elsewhere", "T-1.1"));
  symlinkSync(join(root, "elsewhere"), join(root, "b", ".intake"));
  const later = spyOn(performance, "now").mockReturnValue(performance.now() + INTAKE_CMD_MS);
  try {
    await b.w.tick();
  } finally {
    later.mockRestore();
  }
  expect(existsSync(join(root, "elsewhere", "T-1.1"))).toBe(true);
  expect(b.logs).toContain(`intake: ${join(root, "b", ".intake")} is not a dir, so its attempts were left alone`);
  judgeTask(h);
  const [g] = await b.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  expect([b.w.intakeRuns(), b.w.intake(g!, async () => ({ verdict: { reply: 1 } }))]).toEqual([0, `its run dir: ${join(root, "b", ".intake")} is not a dir`]);
  expect(readdirSync(join(root, "elsewhere")).sort()).toEqual(["T-1.1", "T-6.1"]);
});

test("an attempt dir counts against the host's slots only once it holds its owner record, so a crash between the two leaves no slot the sweep would skip", async () => {
  const h = setup();
  const a = h.node("a");
  judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  const write = spyOn(fs, "writeFileSync").mockImplementation(() => {
    throw new Error("crashed");
  });
  const rm = spyOn(fs, "rmSync").mockImplementation(() => {});
  try {
    expect(a.w.intake(g!, async () => ({ verdict: { reply: 1 } }))).toBe("its run dir: crashed");
  } finally {
    write.mockRestore();
    rm.mockRestore();
  }
  expect(a.w.intakeRuns()).toBe(0);
});

test("a launch that fails is its own grant's failure, its cleanup failing included: a run the batch started before it keeps running", async () => {
  const h = setup();
  const a = h.node("a", false, { runner: { maxConcurrent: 3 } });
  const [first, second] = [1, 2].map((n) => propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: `intake:judge:b${n}@1`, priority: 9 }).task.id);
  const rename = spyOn(fs, "renameSync").mockImplementation(() => {
    throw new Error("read-only");
  });
  const rm = spyOn(fs, "rmSync").mockImplementation(() => {
    throw new Error("read-only");
  });
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  try {
    expect(a.w.intake(g!, async () => ({ verdict: { reply: 1 } }))).toBe("its run dir: read-only");
  } finally {
    rename.mockRestore();
    rm.mockRestore();
  }
  await a.w.giveBack(g!, "its run dir: read-only");
  const intake = a.w.intake;
  let n = 0;
  const launch = spyOn(a.w, "intake").mockImplementation((g, work) => (n++ ? (() => { throw new Error("boom"); })() : intake(g, () => new Promise(() => {}))));
  try {
    await a.run(fakeTracker({ ready: [] }).tr);
  } finally {
    launch.mockRestore();
  }
  const state = (t: number) => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(t)!.state;
  await until(() => state(first) === "working" || state(second) === "working");
  expect([state(first), state(second)].sort()).toEqual(["open", "working"]);
  expect(a.logs.some((l) => l.includes(": start failed: boom"))).toBe(true);
});

test.skipIf(process.getuid?.() === 0)("the sweep frees a leftover attempt's slot before removing it, and keeps its owner record through a removal that fails, so a later sweep finishes it", async () => {
  const h = setup();
  const a = h.node("a");
  const left = join(root, "a", ".intake", "T-9.4");
  mkdirSync(join(left, "a", "x"), { recursive: true });
  writeFileSync(join(left, INTAKE_OWNER), "");
  writeFileSync(join(left, "z"), "");
  chmodSync(join(left, "a"), 0o500);
  expect(a.w.intakeRuns()).toBe(1);
  const tick = async (ms: number) => {
    const now = spyOn(performance, "now").mockReturnValue(performance.now() + ms);
    try {
      await a.w.tick();
    } finally {
      now.mockRestore();
    }
  };
  try {
    await tick(INTAKE_CMD_MS);
    expect([a.w.intakeRuns(), existsSync(join(`${left}.done`, INTAKE_OWNER))]).toEqual([0, true]);
  } finally {
    for (const d of [left, `${left}.done`]) if (existsSync(join(d, "a"))) chmodSync(join(d, "a"), 0o700);
  }
  await tick(2 * INTAKE_CMD_MS);
  expect(readdirSync(join(root, "a", ".intake"))).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("the sweep runs every INTAKE_CMD_MS, a failed pass again at the next tick: it takes a dir whose rename out of the counted names failed, and one a crash left before its owner record counted it", async () => {
  const h = setup();
  const a = h.node("a");
  const intake = join(root, "a", ".intake");
  const at = (ms: number) => spyOn(performance, "now").mockReturnValue(performance.now() + ms);
  const tick = async (ms: number) => {
    const now = at(ms);
    try {
      await a.w.tick();
    } finally {
      now.mockRestore();
    }
  };
  await tick(INTAKE_CMD_MS);
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  a.w.intake(g!, async () => (chmodSync(intake, 0o500), { verdict: { reply: 1 } }));
  try {
    expect(await settled(h, id)).toBe("done");
    await until(() => a.logs.some((l) => l.startsWith(`intake T-${id}: its run dir not removed: EACCES`)));
    expect(a.w.intakeRuns()).toBe(1);
    await tick(2 * INTAKE_CMD_MS);
    expect(a.logs.some((l) => l.startsWith("intake: sweep failed, tried again next tick: EACCES") || l.startsWith(`intake: ${intake}/T-${id}`))).toBe(true);
  } finally {
    chmodSync(intake, 0o700);
  }
  mkdirSync(join(intake, "T-5.1.tmp"));
  writeFileSync(join(intake, "T-5.1.tmp", INTAKE_OWNER), "");
  chmodSync(intake, 0o300);
  try {
    await tick(3 * INTAKE_CMD_MS);
  } finally {
    chmodSync(intake, 0o700);
  }
  expect(a.logs).toContain(`intake: sweep failed, tried again next tick: EACCES: permission denied, scandir '${intake}'`);
  expect(a.w.intakeRuns()).toBe(1);
  await tick(3 * INTAKE_CMD_MS);
  expect([readdirSync(intake), a.w.intakeRuns()]).toEqual([[], 0]);
});

test.skipIf(process.getuid?.() === 0)("an attempt dir whose removal fails frees its slot at once, and the sweep removes it later", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  const done = join(root, "a", ".intake", `T-${id}.${g!.attempt_id}.done`);
  a.w.intake(g!, async (dir) => (mkdirSync(join(dir, "x", "y"), { recursive: true }), chmodSync(join(dir, "x"), 0), { verdict: { reply: 1 } }));
  try {
    expect(await settled(h, id)).toBe("done");
    await until(() => a.w.intakeRuns() === 0);
    expect([a.w.intakeRuns(), existsSync(done)]).toEqual([0, true]);
    const told = () => a.logs.some((l) => l.startsWith(`intake T-${id}: its run dir not removed: EACCES`));
    await until(told);
    expect(told()).toBe(true);
  } finally {
    if (existsSync(done)) chmodSync(join(done, "x"), 0o700);
  }
  const now = spyOn(performance, "now").mockReturnValue(performance.now() + INTAKE_CMD_MS);
  try {
    await a.w.tick();
  } finally {
    now.mockRestore();
  }
  expect(existsSync(done)).toBe(false);
});

test("a running intake is stopped through its signal once the hub refuses its renew, and reports nothing", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  a.w.intake(g!, (_dir, signal) => new Promise((r) => signal.addEventListener("abort", () => r({ verdict: { reply: 1 } }))));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  cancel(h.db, T0, 1, id);
  await a.w.tick();
  await until(() => a.w.intakeRuns() === 0);
  expect([a.w.intakeRuns(), verdictOf(h, id)]).toEqual([0, undefined]);
  expect(a.logs.some((l) => l.startsWith(`intake T-${id}: stopped: lease lost: hub: fence_stale`))).toBe(true);
});

test("a running intake is stopped INTAKE_CMD_MS before the hub may requeue its claim when no renew lands, and on a refused token's halt, which waits for its work to end", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  const stopped: string[] = [];
  const work = (_dir: string, signal: AbortSignal) => new Promise<{ verdict: object }>((r) => signal.addEventListener("abort", () => (stopped.push((signal.reason as Error).message), r({ verdict: { reply: 1 } }))));
  a.w.intake(g!, work);
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  a.live.down = true;
  const now = Date.now();
  try {
    setSystemTime(now + LEASE + ORPHAN_GRACE - INTAKE_CMD_MS - 5_000);
    await a.w.tick();
    expect(stopped).toEqual([]);
    setSystemTime(now + LEASE + ORPHAN_GRACE - INTAKE_CMD_MS + 1_000);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  await until(() => a.w.intakeRuns() === 0);
  expect([stopped, a.w.intakeRuns()]).toEqual([["lease ran out unrenewed"], 0]);
  await until(() => a.logs.includes(`T-${id}: not given back: connection refused`));
  a.live.down = false;
  // The pull sends the give-back again first, so the hub grants the task anew.
  const [g2] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  expect([g2!.task.id, g2!.attempt_id]).toEqual([`T-${id}`, g!.attempt_id + 1]);
  let ended = false;
  a.w.intake(g2!, (dir, signal) => work(dir, signal).then((v) => new Promise((r) => setTimeout(() => ((ended = true), r(v)), 50))));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  revokeNow(h);
  await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true }).catch(() => []);
  expect([a.w.refusedToken(), stopped.length]).toEqual(["token_revoked", 1]);
  await a.w.halt();
  expect([stopped[1]?.startsWith("token refused: "), ended]).toEqual([true, true]);
});

test("an intake command launched past its run's cutoff is refused even before the stop timer fires, and one launched before it is capped to the time left", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let cap!: (secs: number) => number;
  a.w.intake(g!, (_dir, signal, secs) => ((cap = secs), new Promise((r) => signal.addEventListener("abort", () => r({ verdict: { reply: 1 } })))));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working" && !!cap);
  const now = Date.now();
  try {
    expect(cap(300)).toBe(300);
    setSystemTime(now + LEASE + ORPHAN_GRACE - 308_500);
    expect([cap(300), cap(60)]).toEqual([298, 60]);
    setSystemTime(now + LEASE + ORPHAN_GRACE - INTAKE_CMD_MS + 1_000);
    expect(() => cap(60)).toThrow("lease ran out unrenewed");
  } finally {
    setSystemTime();
  }
  await until(() => a.w.intakeRuns() === 0);
  expect(a.logs).toContain(`intake T-${id}: stopped: lease ran out unrenewed`);
});

test("an intake run stopped at its deadline is renewed no more, and once its work ends its claim goes back to the hub at once", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let end!: () => void;
  a.w.intake(g!, (_dir, signal) => new Promise((r) => signal.addEventListener("abort", () => (end = () => r({ verdict: { reply: 1 } })))));
  const state = () => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  await until(() => state() === "working");
  const renewed = h.renews();
  const now = Date.now();
  try {
    setSystemTime(now + LEASE + ORPHAN_GRACE - INTAKE_CMD_MS + 1_000);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  expect([h.renews(), state(), typeof end]).toEqual([renewed, "working", "function"]);
  end();
  await until(() => state() !== "working");
  expect([h.db.query("SELECT state FROM tasks WHERE id = ?").get(id), a.w.intakeRuns(), verdictOf(h, id)]).toEqual([{ state: "requeued" }, 0, undefined]);
});

test("a pass runs an intake task's commands under its run's stop signal, each with a timeout its run capped", async () => {
  const h = setup();
  const a = h.node("a");
  const id = propose(h.db, T0, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:acme/web:errs@1", priority: 1 }).task.id;
  const seen: [string, unknown, number | undefined][] = [];
  const run = a.io.run;
  a.io.run = (argv, cwd, secs, o) => (seen.push([argv.join(" "), o?.signal, secs]), run(argv, cwd, secs, o));
  await a.run(fakeTracker({ ready: [] }).tr);
  expect(await settled(h, id)).toBe("done");
  expect(seen.some(([c, s]) => c.includes(" fetch origin") && s instanceof AbortSignal)).toBe(true);
  expect(seen.filter(([, s, secs]) => s && typeof secs !== "number")).toEqual([]);
});

test("an answer the tick delivers while the run's own send waits behind it is settled once, with no crash", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  let release!: () => void;
  a.live.hold = new Promise((r) => (release = r));
  const failures: unknown[] = [];
  const caught = (e: unknown) => failures.push(e);
  process.on("unhandledRejection", caught);
  try {
    const tick = a.w.tick();
    await new Promise((r) => setTimeout(r, 5));
    answer({ verdict: { reply: { worth: 1 } } });
    await new Promise((r) => setTimeout(r, 5));
    release();
    await tick;
    expect(await settled(h, id)).toBe("done");
    await new Promise((r) => setTimeout(r, 5));
  } finally {
    process.off("unhandledRejection", caught);
  }
  expect([failures, a.w.intakeRuns(), a.logs.filter((l) => l.startsWith(`intake T-${id}`))]).toEqual([[], 0, []]);
});

test("a run canceled once its answer is done, whose first send of it was lost, frees its slot at the next tick", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  await until(() => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state === "working");
  a.live.lose = "/report";
  answer({ verdict: { reply: { worth: 1 } } });
  await until(() => a.logs.some((l) => l.startsWith(`intake T-${id}: answer not recorded yet`)));
  cancel(h.db, T0, 1, id);
  expect(a.w.intakeRuns()).toBe(1);
  await a.w.tick();
  expect(a.w.intakeRuns()).toBe(0);
  expect(a.logs).toContain(`intake T-${id}: answer lost, the hub took the task back: hub: fence_stale: attempt ${g!.attempt_id} with fence ${g!.fence} no longer holds T-${id}`);
});

test("an answer that keeps failing holds its slot and lease while the runner ticks, and lands once the hub takes it", async () => {
  const h = setup();
  const a = h.node("a");
  const id = judgeTask(h);
  const state = () => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  const [g] = await a.w.next({ max: 1, repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true });
  let answer!: (v: { verdict: object }) => void;
  a.w.intake(g!, () => new Promise((r) => (answer = r)));
  await until(() => state() === "working");
  a.live.cut = "/report";
  answer({ verdict: { reply: { worth: 1 } } });
  await until(() => a.logs.some((l) => l.startsWith(`intake T-${id}: answer not recorded yet`)));
  for (let i = 0; i < 3; i++) {
    h.step(LEASE / 2);
    await a.w.tick();
    h.sweep();
    expect([state(), a.w.intakeRuns()]).toEqual(["working", 1]);
  }
  a.live.cut = "";
  await a.w.tick();
  expect([state(), a.w.intakeRuns()]).toEqual(["done", 0]);
});

test.skipIf(process.getuid?.() === 0)("an intake root it cannot read starts nothing and is logged once a pass while held leases renew; a runner taking no intake never reads it", async () => {
  const h = setup();
  const a = h.node("a");
  const b = h.node("b", false, { hub: undefined, runner: { maxConcurrent: 1, auth: { codex: "hub" } } });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = ["acme/web/gh-1"];
  const roots = [join(root, "a", ".intake"), join(root, "b", ".intake")];
  for (const r of roots) mkdirSync(r), chmodSync(r, 0o311);
  try {
    for (let i = 0; i < 2; i++) {
      await a.run(fakeTracker({ ready: [t1()] }).tr);
      const before = h.renews();
      await a.w.tick();
      expect(h.renews()).toBe(before + 1);
    }
    expect([a.w.intakeRuns(), b.w.intakeRuns()]).toEqual([Infinity, 0]);
    await b.run(fakeTracker({ ready: [t1()] }).tr);
  } finally {
    for (const r of roots) chmodSync(r, 0o700);
  }
  expect([a.starts(), a.logs.filter((l) => l.startsWith("intake: runs in flight unknown, so nothing starts this pass: EACCES")).length, b.logs.filter((l) => l.includes("EACCES"))]).toEqual([1, 2, []]);
});

const duringOpen = (a: ReturnType<ReturnType<typeof setup>["node"]>, f: () => unknown) => {
  const run = a.io.run;
  a.io.run = async (argv, ...rest) => {
    if (argv[1] === "new-window") {
      a.io.run = run;
      const r = await run(argv, ...rest);
      a.live.wins = ["acme/web/gh-1"];
      await f();
      return r;
    }
    return run(argv, ...rest);
  };
};
const clone = (a: ReturnType<ReturnType<typeof setup>["node"]>) => existsSync(join(root, "a", "acme/web/gh-1"));

test("a claim canceled while its session opens stops that session before the clone goes: no tracker claim, no start event", async () => {
  const h = setup();
  const a = h.node("a");
  const f = fakeTracker({ ready: [t1()] });
  const events: string[] = [];
  a.io.event = (kind) => void events.push(kind);
  duringOpen(a, async () => expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200));
  await a.run(f.tr);
  expect([a.starts(), a.hold().state, h.state()]).toEqual([1, "lost", "canceled"]);
  expect(a.cmds.filter((c) => /kill-window/.test(c))).toHaveLength(1);
  expect(f.calls.filter((c) => c.startsWith("claim "))).toEqual([]);
  expect(events).toEqual([]);
  expect(clone(a)).toBe(false);
});

test("a lease that lapses while the session opens is renewed once and the session kept", async () => {
  const h = setup();
  const a = h.node("a");
  const f = fakeTracker({ ready: [t1()] });
  // The hub's clock alone, so the runner's own deadline is not due; a sweep now would requeue a claim never reported working.
  duringOpen(a, () => h.step(START_LEASE + 1));
  await a.run(f.tr);
  expect([a.hold().state, h.state(), h.count("task.working"), h.renews()]).toEqual(["held", "working", 1, 1]);
  expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual([]);
  expect(f.calls).toContain("claim gh-1");
  expect(clone(a)).toBe(true);
});

test("a claim canceled while its session opens whose stop fails keeps the clone; the next tick stops it", async () => {
  const h = setup();
  const a = h.node("a");
  duringOpen(a, async () => {
    await h.send(h.owner, "/v1/tasks/T-1/cancel");
    a.live.kill = 1;
  });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.hold().state, clone(a)]).toEqual(["held", true]);
  a.live.kill = 0;
  await a.w.tick();
  expect(a.hold().state).toBe("lost");
});

test("a token revoked while a session opens keeps its clone, and the runner's halt stops it", async () => {
  const h = setup();
  const a = h.node("a");
  duringOpen(a, () => h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]));
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.w.refusedToken(), a.hold().state, clone(a)]).toEqual(["token_revoked", "held", true]);
  expect(a.cmds.filter((c) => /kill-window/.test(c))).toEqual([]);
  expect(await a.w.halt()).toBe(true);
  expect([a.hold().state, a.cmds.filter((c) => /kill-window/.test(c)).length]).toEqual(["lost", 1]);
});
