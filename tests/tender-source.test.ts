import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { type Route, trackerWrite } from "../src/hub/outbox";
import { cancel, claim, park, propose, release, report } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { hubTicket, tenderTracker } from "../src/node/tender";
import type { Tracker } from "../src/types";
import { Kept } from "../src/util";
import { claimFor, config, fakeIo, root, useTempRoot, nodeStore, nodeWorker } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);

const setup = (route?: Route) => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {}, { route });
  const ws = join(root, "node");
  mkdirSync(ws, { recursive: true });
  const token = redeem(db, T0, newAgent(db, T0, "box")).token;
  const agent = authenticate(db, T0, token).identityId;
  writeFileSync(join(ws, "token"), token);
  const cfg = config({ workspaceRoot: ws, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
  const { io, logs } = fakeIo();
  const gets: string[] = [];
  io.fetch = ((r: Request) => {
    if (r.method === "GET") gets.push(new URL(r.url).pathname);
    return api.fetch(r);
  }) as typeof fetch;
  const w = nodeWorker({ ...cfg, node: cfg.node! }, io, nodeStore(join(ws, NODE_DB)));
  const task = (title: string, over: object = {}) => propose(db, T0, 1, { repo: "acme/web", title, ...over }).task.id;
  const tracker = () => tenderTracker(w, ["acme/web"], io);
  const ticketOf = async (id: number) => hubTicket((await w.get(`/v1/tasks/T-${id}`)).task);
  return { db, agent, w, io, cfg, logs, gets, task, tracker, ticketOf };
};
const ids = (ts: { id: string; labels?: string[] }[]) => ts.map((t) => `${t.id} ${t.labels!.join(",")}`);

test("the tender source lists in-progress and in-review hub tasks with no ticket in its repos, from one listing per tracker", async () => {
  const h = setup();
  const ready = h.task("ready");
  const requeued = h.task("requeued");
  const c = claim(h.db, T0, h.agent, requeued);
  release(h.db, T0, h.agent, { taskId: requeued, attemptId: c.attemptId, fence: c.fence, reason: "x" });
  const working = h.task("working");
  claim(h.db, T0, h.agent, working);
  const pausedWorking = h.task("paused while working");
  claim(h.db, T0, h.agent, pausedWorking);
  park(h.db, T0, 1, pausedWorking);
  const failed = h.task("failed once");
  const f = claim(h.db, T0, h.agent, failed);
  report(h.db, T0, h.agent, { taskId: failed, attemptId: f.attemptId, fence: f.fence, outcome: "failed" });
  const reviewed = h.task("in review");
  const r = claim(h.db, T0, h.agent, reviewed);
  report(h.db, T0, h.agent, { taskId: reviewed, attemptId: r.attemptId, fence: r.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/9" });
  park(h.db, T0, 1, h.task("paused, never started"));
  h.task("reserved", { reservedFor: 1 });
  h.task("plan", { kind: "plan" });
  h.task("needs an open task", { needs: [ready] });
  propose(h.db, T0, 1, { repo: "acme/api", title: "other repo" });
  h.task("ticketed", { refs: [{ system: "github", externalId: "acme/web#5", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [h.task("done")]);
  const kinded = h.task("kinded", { kind: "docs" });

  const tr = h.tracker();
  expect(ids(await tr.listInProgress())).toEqual([`T-${requeued} task`, `T-${working} task`, `T-${pausedWorking} task,needs-human`, `T-${failed} task`]);
  expect(ids(await tr.listInReview())).toEqual([`T-${reviewed} task`]);
  expect(h.gets.filter((p) => p === "/v1/tasks")).toHaveLength(1);
  expect(await h.ticketOf(ready)).toMatchObject({ id: "T-1", ref: "T-1", externalId: "T-1", url: "", repo: "acme/web", title: "ready" });
  expect((await h.ticketOf(kinded)).labels).toEqual(["docs"]);
});

test("a ticket's labels drop its source's needs-human label and the core's own, so only the source's parks it", async () => {
  const h = setup((system, ext) => (system === "github" && ext === "acme/web#5" ? { tracker: {} as Tracker, ticket: { id: "gh-5", ref: "5", title: "", body: "", url: "" }, label: "hold" } : undefined));
  const id = h.task("ticketed", { refs: [{ system: "github", externalId: "acme/web#5", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET labels = ? WHERE id = ?", [JSON.stringify(["needs-human", "bug"]), id]);
  expect(ids([await h.ticketOf(id)])).toEqual(["gh-5 bug"]);
  h.db.run("UPDATE tasks SET labels = ? WHERE id = ?", [JSON.stringify(["Hold", "bug"]), id]);
  expect(ids([await h.ticketOf(id)])).toEqual(["gh-5 bug,needs-human"]);
});

test("a park still queued on the hub lists the ticket as parked, before its label is written", async () => {
  const h = setup((system, ext) => (system === "github" && ext === "acme/web#5" ? { tracker: {} as Tracker, ticket: { id: "gh-5", ref: "5", title: "", body: "", url: "" }, label: "hold" } : undefined));
  const id = h.task("ticketed", { refs: [{ system: "github", externalId: "acme/web#5", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET labels = '[]', blocked = NULL WHERE id = ?", [id]);
  const c = claim(h.db, T0, h.agent, id);
  trackerWrite(h.db, T0, h.agent, { taskId: id, attemptId: c.attemptId, fence: c.fence, op: "park" });
  expect(ids(await h.tracker().listInProgress())).toEqual(["gh-5 needs-human"]);
});

test("the tender source pages past 500 tasks", async () => {
  const h = setup();
  for (let i = 1; i <= 502; i++) h.task(`t${i}`);
  h.db.run("UPDATE tasks SET state = 'in_review'");
  expect((await h.tracker().listInReview()).map((t) => t.id).at(-1)).toBe("T-502");
  expect(await h.tracker().listInReview()).toHaveLength(502);
  expect(h.gets.filter((p) => p === "/v1/tasks")).toHaveLength(4);
});

test("closed, parked and view read the hub task; comments are only logged and none are read back", async () => {
  const h = setup();
  const [open, done, canceled, failed] = ["open", "done", "canceled", "failed"].map((s) => {
    const id = h.task(s);
    if (s !== "open") h.db.run("UPDATE tasks SET state = ? WHERE id = ?", [s, id]);
    return `T-${id}`;
  });
  const tr = h.tracker();
  expect(await Promise.all([open, done, canceled, failed, "T-999"].map((id) => tr.closed(id!, "acme/web")))).toEqual([undefined, "done", "canceled", "canceled", "deleted"]);
  const t = await h.ticketOf(1);
  expect(await tr.parked(t)).toBe(false);
  park(h.db, T0, 1, 1);
  expect(await tr.parked(t)).toBe(true);
  expect(await tr.view(t)).toEqual({ title: "open", body: "", labels: ["task", "needs-human"], open: true });
  expect(await tr.view({ ...t, id: done!, externalId: done! })).toEqual({ title: "done", body: "", labels: ["task"], open: false });
  await tr.comment(t, `question from agent:\n\n${"x".repeat(500)}`);
  expect(h.logs).toEqual(["T-1: not posted, a hub task has no ticket: question from agent:"]);
  expect(await tr.comments(t, 0)).toEqual([]);
});

test("closed answers completed for a canceled or failed task whose own ticket was completed, and only then", async () => {
  const h = setup();
  const id = h.task("ticketed", { refs: [{ system: "github", externalId: "acme/web#5", kind: "ticket" }] });
  const at = (state: string, completed: number | null) => {
    h.db.run("UPDATE tasks SET state = ? WHERE id = ?", [state, id]);
    h.db.run("UPDATE external_refs SET completed = ?", [completed]);
    return h.tracker().closed(`T-${id}`, "acme/web");
  };
  expect([await at("canceled", 1), await at("failed", 1), await at("done", 1), await at("canceled", 0), await at("canceled", null), await at("working", 1)]).toEqual(["completed", "completed", "done", "canceled", "canceled", undefined]);
});

test("park calls go, then pauses the leased task through the holder's tracker route; a merge in flight refuses it with a kept error", async () => {
  const h = setup();
  h.task("one");
  h.task("two");
  const tr = h.tracker();
  const [one, two] = [await h.ticketOf(1), await h.ticketOf(2)];
  for (const t of [one, two]) await claimFor(h.w, h.io, h.cfg.node!, t.id, "acme/web", t.id);
  const order: string[] = [];
  const fetch0 = h.io.fetch;
  h.io.fetch = ((r: Request) => (order.push(`${r.method} ${new URL(r.url).pathname}`), fetch0(r))) as typeof fetch;
  await tr.park({ ...one!, repo: "acme/web" }, () => void order.push("go"));
  expect(order).toEqual(["go", "POST /v1/tasks/T-1/tracker"]);
  expect(h.db.query("SELECT paused FROM tasks WHERE id = 1").get()).toEqual({ paused: 1 });
  h.db.run("UPDATE tasks SET merging = 'https://github.com/acme/web/pull/2' WHERE id = 2");
  const err = await tr.park({ ...two!, repo: "acme/web" }).catch((e) => e);
  expect(err).toBeInstanceOf(Kept);
  expect(err.message).toBe("acme/web/T-2: not paused: the hub's gate already sent a merge of its PR; close the PR to stop it");
  expect(h.db.query("SELECT paused FROM tasks WHERE id = 2").get()).toEqual({ paused: 0 });
  expect(order.filter((o) => o === "go")).toHaveLength(1);
});

test("a kind the core reads as a workflow label is left off the task's labels", async () => {
  const h = setup();
  for (const kind of ["needs-human", "Agent-Model:opus", "agent-effort:high", "skill:tdd", "Skill:tdd", "bug", "skills:keep", "Runner:alice-1"]) h.task(kind, { kind });
  expect(ids(await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(h.ticketOf)))).toEqual(["T-1 ", "T-2 ", "T-3 ", "T-4 ", "T-5 ", "T-6 bug", "T-7 skills:keep", "T-8 "]);
});

test("the tender source counts an open or claimed feedback round in review, and not once the round is canceled", async () => {
  const h = setup();
  const round = h.task("round");
  const c = claim(h.db, T0, h.agent, round);
  report(h.db, T0, h.agent, { taskId: round, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/9" });
  h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'f' WHERE id = ?", [round]);
  expect(ids(await h.tracker().listInReview())).toEqual([`T-${round} task`]);
  cancel(h.db, T0, 1, round);
  expect(await h.tracker().listInReview()).toEqual([]);
});
