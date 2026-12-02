import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { combine, parseRepoConfig } from "../src/config/repo-config";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { poll, type Watch } from "../src/hub/intake";
import { BACKOFF, drain, notifyOwners, type Route, trackerWrite } from "../src/hub/outbox";
import { claim, propose, release, report } from "../src/hub/tasks";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { worker } from "../src/node/worker";
import { pass } from "../src/pass";
import { type Poll, reviewRound } from "../src/review/round";
import type { Ticket, Tracker } from "../src/types";
import { config, fakeIo, fakeTracker, noPr, requiredOnly, root, ticket, useTempRoot, web, windowsOut, worktree } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/1";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const WRITES = ["claim", "toReview", "toReadyToMerge", "done", "park", "comment", "createPhase", "createTicket", "fileTicket", "reopen", "addLabels", "setPhase", "linkPr"] as const;

// A tracker key that can only read: every write is recorded and refused.
const readOnly = (tr: Tracker, direct: string[]) => ({ ...tr, ...Object.fromEntries(WRITES.map((w) => [w, async () => (direct.push(w), Promise.reject(new Error("read-only key")))])) }) as Tracker;

// One hub with its gate and one worker node that sends its tracker writes through the hub; only the hub's tracker can write.
const world = (key = (tr: Tracker) => tr) => {
  const repos = [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }];
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {});
  const t1 = { ...ticket(1), externalId: "acme/web#1" };
  const lists = { ready: [t1], inProgress: [] as Ticket[], inReview: [] as Ticket[] };
  const f = fakeTracker(lists);
  const hubTr: Tracker = key({ ...f.tr, claim: async (t, by) => void f.calls.push(`claim ${t.id} by ${by}`) });
  const w: Watch = { adapter: "web", system: "github", tracker: { ...f.tr, changes: async () => ({ cursor: "c1", tickets: [{ ...t1, state: "ready" as const }], comments: [] }) } };
  const ws = join(root, "node");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "token"), redeem(db, T0, newAgent(db, T0, "box")).token);
  const cfg = config({ workspaceRoot: ws, node: { hub: "http://hub", token: `file:${join(ws, "token")}`, trackerWrites: "hub" }, repos });
  const live = { wins: [] as string[], pr: "", view: "" };
  const node = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(live.wins) : a[1] === "list-panes" ? { out: `%5 0 ${join(ws, "acme/web/gh-1")}.sh\n` } : a[1] === "pr" && a[2] === "view" && live.view ? { out: live.view } : a[1] === "pr" && live.pr ? { out: JSON.stringify([{ url: live.pr, state: "OPEN" }]) } : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  node.io.fetch = ((r: Request) => api.fetch(r)) as typeof fetch;
  const wk = worker({ ...cfg, node: cfg.node! }, node.io, openNodeDb(join(ws, NODE_DB)));
  const direct: string[] = [];
  const run = () => pass(cfg, node.io, () => key(readOnly(f.tr, direct)), "/tender", async () => "idle", wk);
  const gh = { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] };
  let merged = false;
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(merged ? { ...gh, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh) }
    : a[1] === "pr" && a[2] === "merge" ? void (merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const route: Route = (system, externalId) => (system === "github" && externalId === "acme/web#1" ? { tracker: hubTr, ticket: t1 } : undefined);
  const ops = () => db.query<{ op: string }, []>("SELECT op FROM outbox WHERE done_at IS NULL ORDER BY id").all().map((r) => r.op);
  const state = () => db.query<{ state: string }, []>("SELECT state FROM tasks").get()!.state;
  return { db, f, lists, live, node, direct, run, ops, state, t1, drain: () => drain(db, () => T0, route, () => {}), round: () => gate(db, () => T0, config({ repos }), hubIo.io, route), poll: () => poll(db, () => T0, w, () => {}) };
};

// A claimed task on ticket acme/web#12.
const held = () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId, token } = redeem(db, T0, newAgent(db, T0, "box"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  return { db, agentId, token, hold: { taskId: task.id, attemptId: c.attemptId, fence: c.fence } };
};

const claimed = async (h: ReturnType<typeof world>) => {
  await h.poll();
  await h.run();
  expect(h.state()).toBe("claimed");
  h.lists.ready = [];
  h.lists.inProgress = [h.t1];
};

test("a worker host whose tracker key is read-only runs a ticket end to end; the hub writes picked up by the host, PR opened and done", async () => {
  const h = world();
  await claimed(h);
  expect(h.ops()).toEqual(["claim"]);
  expect(h.f.calls).toEqual([]);
  await h.drain();
  expect(h.f.calls).toEqual(["claim gh-1 by box"]);
  h.live.wins = ["acme/web/gh-1"];
  h.live.pr = PR;
  await h.run();
  // The in-progress listing lags the queued move: the next poll queues nothing new.
  await h.run();
  expect([h.state(), h.ops()]).toEqual(["in_review", ["to_review"]]);
  await h.drain();
  h.lists.inProgress = [];
  h.lists.inReview = [h.t1];
  expect(await h.round()).toBe(2);
  expect(h.state()).toBe("done");
  expect(h.f.calls).toEqual(["claim gh-1 by box", expect.stringMatching(/^review gh-1 PR: https:\/\/github.com\/acme\/web\/pull\/1\n\ntender-hub: T-1 /), expect.stringMatching(/^comment gh-1 auto-merged /), "done gh-1"]);
  expect(h.direct).toEqual([]);
});

test("a session that ends without a PR gets the hub's notice from its exit, not the worker's", async () => {
  const h = world();
  await claimed(h);
  await h.drain();
  await h.run();
  expect(h.state()).toBe("orphaned");
  expect(h.ops()).toEqual([]);
  expect(notifyOwners(h.db, T0)).toBe(1);
  await h.drain();
  expect(h.f.calls).toEqual(["claim gh-1 by box", expect.stringMatching(/^comment gh-1 T-1: its session ended without a PR or a report; it was requeued for one more try\n\ntender-hub: T-1 alert:/)]);
  expect(h.direct).toEqual([]);
});

test("outbox: a move waits for the task's earlier move, and a write still queued for the attempt is not queued twice", async () => {
  const { db, agentId, hold } = held();
  const f = fakeTracker({});
  let down = true;
  const route: Route = () => ({ tracker: { ...f.tr, claim: async (t) => (down ? Promise.reject(new Error("tracker down")) : void f.calls.push(`claim ${t.id}`)) }, ticket: { id: "gh-12", ref: "12", repo: "acme/web", title: "", body: "", url: "" } });
  const first = trackerWrite(db, T0, agentId, { ...hold, op: "claim" });
  const review = trackerWrite(db, T0, agentId, { ...hold, op: "to_review", note: "PR: x" });
  expect(trackerWrite(db, T0, agentId, { ...hold, op: "to_review", note: "PR: x" })).toBe(review);
  expect(trackerWrite(db, T0, agentId, { ...hold, op: "claim" })).toBe(first);
  trackerWrite(db, T0, agentId, { ...hold, op: "comment", body: "question" });
  await drain(db, () => T0, route, () => {});
  expect(f.calls).toEqual([expect.stringMatching(/^comment gh-12 question/)]);
  down = false;
  await drain(db, () => T0 + BACKOFF, route, () => {});
  expect(f.calls.slice(1)).toEqual(["claim gh-12", expect.stringMatching(/^review gh-12 PR: x/)]);
  expect(trackerWrite(db, T0, agentId, { ...hold, op: "to_review", note: "PR: x" })).not.toBe(review);
});

test("outbox: an earlier attempt's move waiting out its backoff does not hold back the next attempt's moves", async () => {
  const { db, agentId, hold } = held();
  const f = fakeTracker({});
  let down = true;
  const route: Route = () => ({ tracker: { ...f.tr, claim: async (t) => (down ? Promise.reject(new Error("tracker down")) : void f.calls.push(`claim ${t.id}`)) }, ticket: { id: "gh-12", ref: "12", repo: "acme/web", title: "", body: "", url: "" } });
  trackerWrite(db, T0, agentId, { ...hold, op: "claim" });
  await drain(db, () => T0, route, () => {});
  release(db, T0, agentId, { ...hold, reason: "gone" });
  const c = claim(db, T0, agentId, hold.taskId);
  trackerWrite(db, T0, agentId, { taskId: hold.taskId, attemptId: c.attemptId, fence: c.fence, op: "claim" });
  down = false;
  await drain(db, () => T0 + 1, route, () => {});
  expect(f.calls).toEqual(["claim gh-12"]);
});

test("stall: each stall of an attempt alerts once, and a retried stall event does not alert again", async () => {
  const { db, token } = held();
  const api = hub(db, () => T0, [], () => {});
  const stall = (once: string) => api.fetch(new Request("http://hub/v1/events", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ kind: "stall", repo: "acme/web", ticket: "gh-12", task: "T-1", data: { quietMinutes: 31 }, once }) }));
  for (const once of ["100", "100", "200"]) expect((await stall(once)).status).toBe(200);
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind = 'alert.stall'").get()!.n).toBe(2);
});

test("outbox: an attempt whose PR is in review may still write, and a to_review from Ready to merge says so", async () => {
  const { db, agentId, hold } = held();
  report(db, T0, agentId, { ...hold, outcome: "in_review", pr: PR });
  const seen: (boolean | undefined)[] = [];
  const f = fakeTracker({ readyToMerge: true });
  const route: Route = () => ({ tracker: { ...f.tr, toReview: async (t, note) => (seen.push(t.readyToMerge), f.tr.toReview(t, note)) }, ticket: { id: "gh-12", ref: "12", repo: "acme/web", title: "", body: "", url: "" } });
  trackerWrite(db, T0, agentId, { ...hold, op: "to_ready", note: "ready to merge: x" });
  trackerWrite(db, T0, agentId, { ...hold, op: "to_review", note: "back in review", ready: true });
  await drain(db, () => T0, route, () => {});
  expect([f.calls.map((c) => c.split("\n")[0]), seen]).toEqual([["ready gh-12 ready to merge: x", "review gh-12 back in review"], [true]]);
});

test("round: with hub writes a queued Ready to merge move or move back waits for the listing, so a lagging listing is no human's move", async () => {
  worktree("gh-1");
  const URL = "https://github.com/acme/web/pull/7";
  const facts = (head: string) => ({ number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1, statusCheckRollup: [ok], labels: [], headRefOid: head, reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [] });
  const t: Ticket & { repo: string } = { ...ticket(1), repo: "acme/web" };
  const queued: string[] = [];
  const tr: Tracker = { ...fakeTracker({ inReview: [t] }).tr, outbox: true, parked: async () => false, toReview: async (_, note) => void queued.push(note), toReadyToMerge: async (_, note) => void queued.push(note) };
  let pr = facts("a");
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) } : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(pr) } : a[1] === "api" ? { out: "[]" } : undefined));
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off" }] });
  const sessions = new Map([["acme/web", Promise.resolve(combine(web(cfg), "main", parseRepoConfig([])))]]);
  const p: Poll = { cfg, io, tr, wins: new Map(), state: async () => "idle", sessions, room: () => false, tenderDir: "/tender", worker: { inbox: () => ({ list: () => [], drop: () => {} }) } as unknown as Poll["worker"] };
  const f = join(root, "acme/web/gh-1.ready");
  const marker = () => (existsSync(f) ? readFileSync(f, "utf8") : undefined);
  writeFileSync(join(root, "acme/web/gh-1.feedback"), JSON.stringify({ seenAt: Date.now(), rounds: 0 }));
  writeFileSync(join(root, "acme/web/gh-1.pr"), URL);
  await reviewRound(p, t, false);
  expect([queued, marker()]).toEqual([[`ready to merge: ${URL}`], "a pending"]);
  await reviewRound(p, t, false);
  expect(marker()).toBe("a pending");
  t.readyToMerge = true;
  await reviewRound(p, t, false);
  expect(marker()).toBe("a");
  pr = facts("b");
  queued.length = 0;
  await reviewRound(p, t, false);
  await reviewRound(p, t, false);
  expect([queued, marker()]).toEqual([[`back in review, new commits: ${URL}`, `back in review, new commits: ${URL}`], "a demote new commits"]);
});

test("a required-only tracker runs a ticket end to end with hub writes, and the wrapper gives it no optional member", async () => {
  const h = world(requiredOnly);
  writeFileSync(join(root, "token"), "t");
  const cfg = config({ node: { hub: "http://hub", token: `file:${join(root, "token")}`, trackerWrites: "hub" } });
  const wk = worker({ ...cfg, node: cfg.node! }, fakeIo().io, openNodeDb(join(root, NODE_DB)));
  const keys = Object.keys(wk.tracker(requiredOnly(h.f.tr)));
  expect(WRITES.filter((w) => keys.includes(w))).toEqual(["claim", "toReview", "done", "park", "comment"]);
  await claimed(h);
  await h.drain();
  h.live.wins = ["acme/web/gh-1"];
  h.live.pr = PR;
  await h.run();
  expect([h.state(), h.ops()]).toEqual(["in_review", ["to_review"]]);
  await h.drain();
  h.lists.inProgress = [];
  h.lists.inReview = [h.t1];
  h.live.view = JSON.stringify({ number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", headRefName: "agent/gh-1", headRefOid: "a".repeat(40), mergeable: "MERGEABLE", statusCheckRollup: [ok], labels: [], reviews: [], comments: [] });
  const before = h.node.cmds.length;
  await h.run();
  expect(h.node.cmds.slice(before).filter((x) => x.startsWith("gh pr view 1 --repo acme/web"))).toHaveLength(1);
  expect(h.node.logs.filter((l) => l.includes("failed"))).toEqual([]);
  expect(await h.round()).toBe(2);
  expect(h.state()).toBe("done");
  expect(h.f.calls).toEqual(["claim gh-1 by box", expect.stringMatching(/^review gh-1 PR: https:\/\/github.com\/acme\/web\/pull\/1\n\ntender-hub: T-1 /), expect.stringMatching(/^comment gh-1 auto-merged /), "done gh-1"]);
  expect(h.direct).toEqual([]);
});
