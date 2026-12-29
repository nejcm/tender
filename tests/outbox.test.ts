import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";
import { memoryDb, openHubDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { ALERT_AFTER, BACKOFF, drain, enqueue, fromHub, HOLD_MS, hubMarker, notifyOwners, quoted, readyHead, release as releaseHeld, type Route, settle, taskName, trackerWrite } from "../src/hub/outbox";
import { MAX_ARTIFACTS, MAX_PHASES_ARTIFACT } from "../src/hub/messages";
import { parsePhases } from "../src/review/phases";
import { serve } from "../src/hub/serve";
import { alert, cancel, claim, exited, LEASE, propose, release, report } from "../src/hub/tasks";
import type { FailureCause } from "../src/protocol";
import type { Ticket, TicketComment } from "../src/types";
import { refRouter } from "../src/trackers";
import { loadPlugins } from "../src/trackers/plugins";
import { config, fakeIo, fakeTracker, requiredOnly, root, ROOT_UNMAPPED, src, useTempRoot, withOdd } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const TICKET: Ticket = { id: "gh-12", ref: "12", repo: "acme/web", externalId: "acme/web#12", title: "", body: "", url: "" };

function setup(db: Database = memoryDb()) {
  const owner = ownerToken(db, T0, "nejc");
  const { token: agent, agentId } = join(db, T0, newAgent(db, T0, "claude"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  const comments: Record<string, TicketComment[]> = { "gh-12": [] };
  const f = fakeTracker({ comments });
  const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: f.tr, ticket: TICKET } : undefined);
  const hold = { taskId: task.id, attemptId: c.attemptId, fence: c.fence };
  const rows = () => db.query<{ id: number; attempts: number; next_try_at: number; done_at: number | null; error: string | null }, []>("SELECT * FROM outbox ORDER BY id").all();
  const kinds = () => db.query<{ kind: string; subject_type: string; subject_id: number }, []>("SELECT kind, subject_type, subject_id FROM events WHERE kind LIKE '%sync_failed' OR kind LIKE 'task.tracker%' ORDER BY id").all();
  return { db, owner, agent, agentId, taskId: task.id, hold, f, comments, route, rows, kinds };
}

test("POST /v1/tasks/:id/tracker queues a write for the holder only, once per Idempotency-Key", async () => {
  const s = setup();
  const api = hub(s.db, () => T0 + 1000);
  const call = async (token: string, body: object, key: string = crypto.randomUUID(), task = "T-1") => {
    const res = await api.fetch(new Request(`http://hub/v1/tasks/${task}/tracker`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, body: JSON.stringify(body) }));
    return [res.status, await res.json()];
  };
  const h = { attempt_id: s.hold.attemptId, fence: s.hold.fence };
  expect(await call(s.agent, { ...h, op: "comment", body: "a question" }, "k1")).toEqual([200, { outbox_id: 1 }]);
  expect(await call(s.agent, { ...h, op: "comment", body: "a question" }, "k1")).toEqual([200, { outbox_id: 1 }]);
  expect(await call(s.agent, { ...h, op: "park" })).toEqual([200, { outbox_id: 2 }]);
  expect(await call(s.agent, { ...h, op: "to_review", note: "PR ready" })).toEqual([200, { outbox_id: 3 }]);
  expect(await call(s.agent, { ...h, op: "link_pr", url: "https://github.com/acme/web/pull/5" })).toEqual([200, { outbox_id: 4 }]);
  expect((await call(s.agent, { ...h, fence: h.fence + 1, op: "park" }))[1].error).toBe("fence_stale");
  expect((await call(s.owner, { ...h, op: "park" }))[1].error).toBe("forbidden");
  for (const bad of [{ op: "close" }, { op: "comment", body: " " }, { op: "comment", body: "x".repeat(60_001) }, { op: "to_review" }, { op: "link_pr", url: "http://x/1" }, { op: "link_pr", url: "javascript:alert(1)" }, { op: "to_ready", note: "ok" }, { op: "to_ready", note: "ok", head: " " }, { op: "to_ready", note: "ok", head: 7 }, { op: "to_ready", note: "ok", head: "a".repeat(65) }, { op: "unlabel", labels: ["in-progress"] }]) expect(await call(s.agent, { ...h, ...bad })).toEqual([400, expect.objectContaining({ error: "bad_request" })]);
  expect(s.rows().length).toBe(4);
  expect(s.kinds().map((e) => e.kind)).toEqual(Array(4).fill("task.tracker_queued"));
  const other = propose(s.db, T0, s.agentId, { repo: "acme/web", title: "No ticket", refs: [{ system: "github", externalId: "acme/web#99" }] }).task;
  const c = claim(s.db, T0, s.agentId, other.id);
  expect(await call(s.agent, { attempt_id: c.attemptId, fence: c.fence, op: "park" }, undefined, `T-${other.id}`)).toEqual([200, { outbox_id: null }]);
  const doc = readFileSync(path(import.meta.dir, "../docs/hub-api.md"), "utf8");
  expect(doc).toContain("`POST /v1/tasks/:id/tracker`");
});

test("Ready to merge flips per task: a retried or unbacked move is no write, a new attempt's claim resets it, and the task wire shows the head", async () => {
  const s = setup();
  const api = hub(s.db, () => T0 + 1000);
  const head = async () => ((await (await api.fetch(new Request("http://hub/v1/tasks/T-1", { headers: { authorization: `Bearer ${s.owner}` } }))).json()) as any).task.ticket.ready_head;
  const move = (h: typeof s.hold, op: object) => trackerWrite(s.db, T0, s.agentId, { ...h, ...(op as { op: "claim" }) });
  const ready = (head: string) => ({ op: "to_ready", note: "ready", head });
  const back = { op: "to_review", note: "back", ready: true };
  expect(move(s.hold, back)).toBeNull();
  expect(move(s.hold, ready("a"))).toBeNumber();
  expect(move(s.hold, ready("a"))).toBeNull();
  expect(await head()).toBe("a");
  expect(move(s.hold, back)).toBeNumber();
  expect(await head()).toBeNull();
  expect(move(s.hold, ready("b"))).toBeNumber();
  release(s.db, T0, s.agentId, { ...s.hold, reason: "reopened" });
  const c = claim(s.db, T0, s.agentId, s.taskId);
  const next = { taskId: s.taskId, attemptId: c.attemptId, fence: c.fence };
  expect(await head()).toBe("b");
  expect(move(next, { op: "claim" })).toBeNumber();
  expect(await head()).toBeNull();
  expect(move(next, back)).toBeNull();
  expect(move(next, ready("c"))).toBeNumber();
  expect(await head()).toBe("c");
});

test("a move to Ready to merge repeated for the same head after a queued move back is queued again, so the task shows it", () => {
  const s = setup();
  const move = (op: object) => trackerWrite(s.db, T0, s.agentId, { ...s.hold, ...(op as { op: "claim" }) });
  const first = move({ op: "to_ready", note: "ready", head: "a" });
  move({ op: "to_review", note: "back", ready: true });
  const again = move({ op: "to_ready", note: "ready", head: "a" });
  expect(again).not.toBe(first);
  expect(readyHead(s.db, s.taskId)).toBe("a");
  expect(move({ op: "comment", body: "x" })).toBe(move({ op: "comment", body: "x" }));
});

test("a holder's park of a task with no ticket pauses it, on a live lease and in review; every other op stays no_tracker", async () => {
  const s = setup();
  const api = hub(s.db, () => T0 + 1000);
  const call = async (task: number, body: object) => {
    const res = await api.fetch(new Request(`http://hub/v1/tasks/T-${task}/tracker`, { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return [res.status, await res.json()];
  };
  const paused = (task: number) => s.db.query<{ paused: number }, [number]>("SELECT paused FROM tasks WHERE id = ?").get(task)!.paused;
  const parked = () => s.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.parked' ORDER BY id").all().map((e) => JSON.parse(e.data));
  const live = propose(s.db, T0, s.agentId, { repo: "acme/web", title: "Live" }).task.id;
  const a = claim(s.db, T0, s.agentId, live);
  for (const op of [{ op: "comment", body: "hi" }, { op: "claim" }, { op: "to_review", note: "PR" }, { op: "to_ready", note: "ok", head: "a" }, { op: "link_pr", url: "https://github.com/acme/web/pull/5" }]) expect(await call(live, { attempt_id: a.attemptId, fence: a.fence, ...op })).toEqual([409, expect.objectContaining({ error: "no_tracker" })]);
  expect(paused(live)).toBe(0);
  expect(await call(live, { attempt_id: a.attemptId, fence: a.fence, op: "park" })).toEqual([200, { outbox_id: null }]);
  expect(await call(live, { attempt_id: a.attemptId, fence: a.fence, op: "park" })).toEqual([200, { outbox_id: null }]);
  expect(paused(live)).toBe(1);
  const review = propose(s.db, T0, s.agentId, { repo: "acme/web", title: "Review" }).task.id;
  const b = claim(s.db, T0, s.agentId, review);
  report(s.db, T0, s.agentId, { taskId: review, attemptId: b.attemptId, fence: b.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/6" });
  expect(await call(review, { attempt_id: b.attemptId, fence: b.fence, op: "park" })).toEqual([200, { outbox_id: null }]);
  expect(await call(review, { attempt_id: b.attemptId, fence: b.fence + 1, op: "park" })).toEqual([409, expect.objectContaining({ error: "fence_stale" })]);
  expect([paused(review), parked()]).toEqual([1, [{ by: "holder", attempt_id: a.attemptId, fence: a.fence }, { by: "holder", attempt_id: b.attemptId, fence: b.fence }]]);
  expect(s.rows()).toEqual([]);
});

test("a holder's park of a ticketed task still queues its label while a merge is marked", () => {
  const s = setup();
  s.db.run("UPDATE tasks SET merging = 'https://github.com/acme/web/pull/5' WHERE id = ?", [s.taskId]);
  expect(trackerWrite(s.db, T0 + 1000, s.agentId, { ...s.hold, op: "park" })).toBe(1);
});

test("a holder whose lease runs out while its park's body is still arriving is fence_stale and pauses nothing", async () => {
  const s = setup();
  let clock = T0;
  const api = hub(s.db, () => clock);
  const id = propose(s.db, T0, s.agentId, { repo: "acme/web", title: "Live" }).task.id;
  const a = claim(s.db, T0, s.agentId, id);
  let send = () => {};
  const arrived = new Promise<void>((r) => (send = r));
  const body = new ReadableStream({ async pull(c) { await arrived; c.enqueue(new TextEncoder().encode(JSON.stringify({ attempt_id: a.attemptId, fence: a.fence, op: "park" }))); c.close(); } });
  const res = api.fetch(new Request(`http://hub/v1/tasks/T-${id}/tracker`, { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": "k" }, body }));
  await Bun.sleep(0);
  clock = T0 + LEASE + 1;
  send();
  const r = await res;
  expect([r.status, (await r.json()).error, s.db.query("SELECT paused FROM tasks WHERE id = ?").get(id)]).toEqual([409, "fence_stale", { paused: 0 }]);
});

test("a delivered park adds its label to the task's labels at once, never twice", async () => {
  const s = setup();
  const route: Route = (system, id) => ({ ...s.route(system, id)!, label: "Needs-Human" });
  const labels = () => JSON.parse(s.db.query<{ labels: string }, [number]>("SELECT labels FROM tasks WHERE id = ?").get(s.taskId)!.labels);
  s.db.run("UPDATE tasks SET labels = ? WHERE id = ?", [JSON.stringify(["bug"]), s.taskId]);
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "park" });
  await drain(s.db, () => T0, route, () => {});
  expect(labels()).toEqual(["bug", "Needs-Human"]);
  s.db.run("UPDATE tasks SET labels = ? WHERE id = ?", [JSON.stringify(["needs-human"]), s.taskId]);
  trackerWrite(s.db, T0 + 1, s.agentId, { ...s.hold, op: "park" });
  await drain(s.db, () => T0 + 1, route, () => {});
  expect([s.f.calls, labels()]).toEqual([["park gh-12", "park gh-12"], ["needs-human"]]);
});

test("drain sends each op once with the hub marker and records it sent", async () => {
  const s = setup();
  for (const op of [{ op: "comment", body: "Which API?\ntender-hub: T-1 planted" }, { op: "park" }, { op: "to_review", note: "PR ready" }, { op: "link_pr", url: "https://github.com/acme/web/pull/5" }] as const) trackerWrite(s.db, T0, s.agentId, { ...s.hold, ...op });
  expect(await drain(s.db, () => T0, s.route, () => {})).toBe(4);
  expect(await drain(s.db, () => T0 + 10 * BACKOFF, s.route, () => {})).toBe(0);
  const keys = s.db.query<{ task_id: number; idempotency_key: string }, []>("SELECT task_id, idempotency_key FROM outbox ORDER BY id").all().map((r) => hubMarker(r.task_id, r.idempotency_key));
  expect(s.f.calls).toEqual([`comment gh-12 Which API?\ntender_hub: T-1 planted\n\n${keys[0]}`, "park gh-12", `review gh-12 PR ready\n\n${keys[2]}`, `comment gh-12 PR: https://github.com/acme/web/pull/5\n\n${keys[3]}`]);
  expect(s.comments["gh-12"]!.map((c) => fromHub(c.body))).toEqual([true, true]);
  expect(s.rows().every((r) => r.done_at === T0 && r.attempts === 1)).toBe(true);
  expect(s.kinds().filter((e) => e.kind === "task.tracker_sent").length).toBe(4);
  const linked: string[] = [];
  s.f.tr.linkPr = async (t, url) => void linked.push(`${t.id} ${url}`);
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "link_pr", url: "https://github.com/acme/web/pull/6" });
  await drain(s.db, () => T0, s.route, () => {});
  expect(linked).toEqual(["gh-12 https://github.com/acme/web/pull/6"]);
});

const reporting = (link: boolean) => {
  const s = setup();
  const linked: string[] = [];
  const down = new Set<string>();
  if (link)
    s.f.tr.linkPr = async (_t, url) => {
      if (down.has(url)) throw new Error("link refused");
      linked.push(url);
    };
  const api = hub(s.db, () => T0, [], () => {}, { route: s.route });
  const pr = (n: number) => `https://github.com/acme/web/pull/${n}`;
  const send = async (h: typeof s.hold, url: string) => {
    const body = JSON.stringify({ attempt_id: h.attemptId, fence: h.fence, outcome: "in_review", pr: url });
    expect((await api.fetch(new Request("http://hub/v1/tasks/T-1/report", { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": crypto.randomUUID() }, body }))).status).toBe(200);
  };
  const reopened = () => {
    s.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL");
    const c = claim(s.db, T0, s.agentId, s.taskId);
    return { taskId: s.taskId, attemptId: c.attemptId, fence: c.fence };
  };
  const ops = () => s.db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all().map((r) => `${r.op} ${r.outcome}`);
  return { ...s, linked, down, pr, send, ops, reopened, run: (at: number) => drain(s.db, () => at, s.route, () => {}) };
};

test("a reported PR is linked once per PR on a tracker with linkPr, after the move to review", async () => {
  const s = reporting(true);
  await s.send(s.hold, `${s.pr(5)}/files`);
  await s.send(s.hold, s.pr(5));
  expect(s.ops()).toEqual(["to_review null", "link_pr null"]);
  await s.run(T0);
  expect(s.linked).toEqual([s.pr(5)]);
  expect(s.f.calls).toEqual([expect.stringMatching(/^review gh-12 PR: /)]);
  await s.send(s.reopened(), s.pr(5));
  await s.run(T0);
  expect(s.linked).toEqual([s.pr(5)]);
  await s.send(s.reopened(), s.pr(6));
  await s.run(T0);
  expect(s.linked).toEqual([s.pr(5), s.pr(6)]);
});

test("a tracker without linkPr gets no link row and no second comment for a reported PR", async () => {
  const s = reporting(false);
  await s.send(s.hold, s.pr(5));
  await s.run(T0);
  expect(s.ops()).toEqual(["to_review sent"]);
  expect(s.f.calls).toEqual([expect.stringMatching(/^review gh-12 PR: /)]);
});

test("a feedback round's report links nothing again", async () => {
  const s = reporting(true);
  await s.send(s.hold, s.pr(5));
  await s.run(T0);
  s.db.run("UPDATE tasks SET state = 'working', feedback = '{}', lease_expires_at = ? WHERE id = 1", [T0 + LEASE]);
  s.db.run("UPDATE attempts SET ended_at = NULL, end_reason = NULL");
  await s.send(s.hold, s.pr(5));
  expect(s.ops()).toEqual(["to_review sent", "link_pr sent"]);
});

test("a failing PR link leaves the move to review sent once and the task in review, and no later link waits for it", async () => {
  const s = reporting(true);
  s.down.add(s.pr(5));
  await s.send(s.hold, s.pr(5));
  let at = T0;
  for (let i = 0; i < ALERT_AFTER; i++, at += 3_600_000) await s.run(at);
  expect(s.ops()).toEqual(["to_review sent", "link_pr null"]);
  expect(s.f.calls).toEqual([expect.stringMatching(/^review gh-12 PR: /)]);
  expect(s.db.query("SELECT state, paused FROM tasks").get()).toEqual({ state: "in_review", paused: 0 });
  await s.send(s.reopened(), s.pr(6));
  await s.run(T0);
  expect(s.ops()).toEqual(["to_review sent", "link_pr null", "to_review sent", "link_pr sent"]);
  const other = propose(s.db, T0, s.agentId, { repo: "acme/web", title: "Other" }).task.id;
  tx(s.db, () => enqueue(s.db, T0, s.agentId, other, { op: "link_pr", url: s.pr(7) }, "other", undefined, { system: "github", external_id: "acme/web#12" }));
  await s.run(T0);
  expect(s.linked).toEqual([s.pr(6), s.pr(7)]);
  s.down.clear();
  await s.run(at);
  expect(s.linked).toEqual([s.pr(6), s.pr(7), s.pr(5), s.pr(6)]);
  expect(await s.run(at + 3_600_000)).toBe(0);
});

test("late PR links end on the newest one, also when its second send fails at first", async () => {
  const s = reporting(true);
  for (const n of [5, 6, 7]) trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "link_pr", url: s.pr(n) });
  s.down.add(s.pr(5)).add(s.pr(6));
  await s.run(T0);
  expect(s.linked).toEqual([s.pr(7)]);
  s.down.delete(s.pr(5));
  s.down.add(s.pr(7));
  await s.run(T0 + BACKOFF);
  expect(s.linked).toEqual([s.pr(7), s.pr(5)]);
  expect(s.ops()).toEqual(["link_pr sent", "link_pr null", "link_pr null"]);
  expect(s.rows()[2]).toMatchObject({ attempts: 2, next_try_at: T0 + 3 * BACKOFF });
  s.down.clear();
  for (let at = T0 + BACKOFF, i = 0; i < 3; i++) await s.run((at += 3_600_000));
  expect(s.linked.at(-1)).toBe(s.pr(7));
  expect(s.ops()).toEqual(["link_pr sent", "link_pr sent", "link_pr sent"]);
  expect(await s.run(T0 + 24 * 3_600_000)).toBe(0);
});

test("a late PR link sends again only the newest sent link of its ticket", async () => {
  const s = reporting(true);
  s.down.add(s.pr(5)).add(s.pr(9));
  const route: Route = (_system, id) => ({ tracker: s.f.tr, ticket: { ...TICKET, externalId: id } });
  const link = (at: number, n: number, id = "acme/web#12") => tx(s.db, () => enqueue(s.db, at, s.agentId, s.taskId, { op: "link_pr", url: s.pr(n) }, `l${n}`, undefined, { system: "github", external_id: id }));
  for (const n of [5, 6, 7]) link(T0, n);
  link(T0, 8, "acme/web#13");
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  await drain(s.db, () => T0, route, () => {});
  link(T0 + 1, 9);
  await drain(s.db, () => T0 + 1, route, () => {});
  s.down.delete(s.pr(5));
  await drain(s.db, () => T0 + BACKOFF, route, () => {});
  expect(s.linked).toEqual([s.pr(6), s.pr(7), s.pr(8), s.pr(5), s.pr(7)]);
  expect(s.rows().at(-1)).toMatchObject({ attempts: 1, next_try_at: T0 + 1 + BACKOFF });
});

test("a late PR link on a tracker without linkPr posts no later link's comment again", async () => {
  const s = reporting(false);
  const { comment } = s.f.tr;
  const bodies: string[] = [];
  let down = true;
  s.f.tr.comment = async (t, b) => {
    if (down && b.includes(s.pr(5))) throw new Error("refused");
    bodies.push(b.split("\n")[0]!);
    await comment(t, b);
  };
  for (const n of [5, 6]) trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "link_pr", url: s.pr(n) });
  await s.run(T0);
  down = false;
  expect(await s.run(T0 + BACKOFF)).toBe(1);
  expect(await s.run(T0 + 3_600_000)).toBe(0);
  expect(bodies).toEqual([`PR: ${s.pr(6)}`, `PR: ${s.pr(5)}`]);
});

test("a comment that landed though its answer was lost is not posted again on the retry", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  const post = s.f.tr.comment;
  s.f.tr.comment = async (t, b) => {
    await post(t, b);
    throw new Error("socket hang up");
  };
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.rows()[0]).toMatchObject({ attempts: 1, done_at: null, error: "socket hang up", next_try_at: T0 + BACKOFF });
  expect(await drain(s.db, () => T0 + BACKOFF - 1, s.route, () => {})).toBe(0);
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.comments["gh-12"]!.length).toBe(1);
  expect(s.rows()[0]).toMatchObject({ attempts: 2, done_at: T0 + BACKOFF, error: null });
});

test("a retried note counts as sent only by a comment of tender's own account; when that account cannot be read it waits, unposted", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  const key = s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox").get()!.idempotency_key;
  const { comment } = s.f.tr;
  s.f.tr.comment = async () => Promise.reject(new Error("socket hang up"));
  await drain(s.db, () => T0, s.route, () => {});
  s.f.tr.comment = comment;
  s.comments["gh-12"]!.push({ id: "x", body: hubMarker(s.taskId, key), createdAt: "", author: "someone" });
  s.f.tr.ownComments = async () => Promise.reject(new Error("no account"));
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.f.calls).toEqual([]);
  const row = s.rows()[0]!;
  expect(row).toMatchObject({ done_at: null, error: "no account" });
  s.f.tr.ownComments = async (t, since) => (await s.f.tr.comments(t, since)).filter((c) => c.author === "tender");
  await drain(s.db, () => row.next_try_at, s.route, () => {});
  expect(s.f.calls).toEqual([`comment gh-12 hi\n\n${hubMarker(s.taskId, key)}`]);
  expect(s.rows()[0]).toMatchObject({ done_at: row.next_try_at, error: null });
});

test("a hub that dies after the send and before done_at does not send again after a restart", async () => {
  const file = path(root, "hub.db");
  const sent = path(root, "sent.jsonl");
  const s = setup(openHubDb(file));
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  s.db.close();
  const src = (m: string) => JSON.stringify(path(import.meta.dir, "../src", m));
  const script = `const { openHubDb } = await import(${src("db.ts")}); const { drain } = await import(${src("hub/outbox.ts")}); const { appendFileSync } = await import("node:fs");
    const tr = { comments: async () => [], comment: async (_t, b) => { appendFileSync(${JSON.stringify(sent)}, JSON.stringify(b) + "\\n"); process.exit(9); } };
    await drain(openHubDb(${JSON.stringify(file)}), Date.now, () => ({ tracker: tr, ticket: ${JSON.stringify(TICKET)} }), console.error);`;
  const child = Bun.spawn(["bun", "-e", script], { stderr: "pipe" });
  expect(await child.exited).toBe(9);
  const db = openHubDb(file);
  const row = db.query<{ attempts: number; done_at: number | null; next_try_at: number }, []>("SELECT attempts, done_at, next_try_at FROM outbox").get()!;
  expect([row.attempts, row.done_at]).toEqual([1, null]);
  const landed = readFileSync(sent, "utf8").trim().split("\n").map((b, i) => ({ id: `c${i}`, body: `tender: ${JSON.parse(b)}`, createdAt: "", author: "tender" }));
  const f = fakeTracker({ comments: { "gh-12": landed } });
  await drain(db, () => row.next_try_at, () => ({ tracker: f.tr, ticket: TICKET }), () => {});
  expect(f.calls).toEqual([]);
  expect(landed.length).toBe(1);
  expect(db.query<{ done_at: number | null }, []>("SELECT done_at FROM outbox").get()!.done_at).toBe(row.next_try_at);
  db.close();
});

test("pending outbox rows are sent when the hub starts again", async () => {
  const file = path(root, "hub.db");
  const s = setup(openHubDb(file));
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "after restart" });
  s.db.close();
  const db = openHubDb(file);
  const server = serve(db, "127.0.0.1", 0, () => {}, { route: s.route });
  try {
    const until = Date.now() + 5000;
    while (db.query("SELECT 1 FROM outbox WHERE done_at IS NULL").get() && Date.now() < until) await Bun.sleep(10);
    expect(s.f.calls.map((c) => c.split("\n")[0])).toEqual(["comment gh-12 after restart"]);
  } finally {
    await server.stop();
    db.close();
  }
});

test(`the ${ALERT_AFTER}th failure posts one sync_failed to the task and alerts the owner once; retries back off and go on`, async () => {
  const s = setup();
  const logs: string[] = [];
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "park" });
  s.f.tr.park = async () => Promise.reject(new Error("HTTP 502"));
  let at = T0;
  const gaps: number[] = [];
  for (let i = 0; i < ALERT_AFTER + 2; i++) {
    expect(await drain(s.db, () => at, s.route, (m) => logs.push(m))).toBe(1);
    gaps.push(s.rows()[0]!.next_try_at - at);
    at = s.rows()[0]!.next_try_at;
  }
  expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 64].map((n) => n * BACKOFF));
  const owner = s.db.query<{ id: number }, []>("SELECT id FROM identities WHERE kind = 'human'").get()!.id;
  expect(s.kinds().filter((e) => e.kind.endsWith("sync_failed"))).toEqual([
    { kind: "task.sync_failed", subject_type: "task", subject_id: s.taskId },
    { kind: "alert.sync_failed", subject_type: "identity", subject_id: owner },
  ]);
  expect(logs[4]).toBe("outbox 1 (T-1 park) failed, try 5: HTTP 502");
  s.f.tr.park = async () => {};
  await drain(s.db, () => at, s.route, () => {});
  expect(s.rows()[0]).toMatchObject({ attempts: ALERT_AFTER + 3, done_at: at, error: null });
});

test("a ref no configured tracker covers, or a ticket in another repo, is a failed try, never a send", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "park" });
  await drain(s.db, () => T0, () => undefined, () => {});
  expect(s.rows()[0]!.error).toBe("no configured tracker for github:acme/web#12");
  await drain(s.db, () => T0 + BACKOFF, () => ({ tracker: s.f.tr, ticket: { ...TICKET, repo: "acme/api" } }), () => {});
  expect(s.rows()[0]!.error).toBe("github:acme/web#12 is not in T-1's repo acme/web");
  expect(s.f.calls).toEqual([]);
});

test("drain routes a registered tracker's ref through its adapter to the source of that system", async () => {
  const { tr, calls } = fakeTracker({ comments: { "odd-7": [] } });
  await withOdd(async () => {
    const db = memoryDb();
    ownerToken(db, T0, "nejc");
    const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
    const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Odd", refs: [{ system: "odd", externalId: "ODD-7", kind: "ticket" }] });
    const c = claim(db, T0, agentId, task.id);
    const hold = { taskId: task.id, attemptId: c.attemptId, fence: c.fence };
    trackerWrite(db, T0, agentId, { ...hold, op: "park" });
    trackerWrite(db, T0, agentId, { ...hold, op: "comment", body: "hi" });
    const cfg = config({ hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } });
    expect(await drain(db, () => T0, refRouter(cfg, fakeIo().io), () => {})).toBe(2);
    expect(calls[0]).toBe("park odd-7");
    expect(calls[1]).toStartWith("comment odd-7 hi\n\ntender-hub");
  }, tr);
});

test("a stopped drain sends no further row", async () => {
  const { tr, calls } = fakeTracker({ comments: { "gh-12": [] } });
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Two writes", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  const hold = { taskId: task.id, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, agentId, { ...hold, op: "comment", body: "one" });
  trackerWrite(db, T0, agentId, { ...hold, op: "comment", body: "two" });
  expect(await drain(db, () => T0, () => ({ tracker: tr, ticket: TICKET }), () => {}, undefined, () => calls.length > 0)).toBe(1);
  expect(calls).toHaveLength(1);
});

test("an owner alert is escaped by the tracker of the ticket it is posted to, and only by that one", async () => {
  const { tr, calls } = fakeTracker({ comments: { "odd-7": [], "gh-12": [] } });
  await withOdd(async () => {
    const db = memoryDb();
    ownerToken(db, T0, "nejc");
    const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
    for (const [system, externalId] of [["odd", "ODD-7"], ["github", "acme/web#12"]]) {
      const { task } = propose(db, T0, agentId, { repo: "acme/web", title: system!, refs: [{ system: system!, externalId: externalId!, kind: "ticket" }] });
      tx(db, () => alert(db, T0, agentId, task.id, "gate_failed", { pr: "p", reason: "NEEDLE" }, `x${task.id}`));
    }
    expect(notifyOwners(db, T0)).toBe(2);
    await drain(db, () => T0, (system) => ({ tracker: tr, ticket: system === "odd" ? { ...TICKET, id: "odd-7", repo: "acme/web" } : TICKET }), () => {});
    expect(calls.map((c) => c.split("\n")[0])).toEqual(["comment odd-7 T-1: p was not auto-merged: [odd escaped]", "comment gh-12 T-2: p was not auto-merged: NEEDLE"]);
  }, tr);
});

test("an exit's cause picks its alert comment's sentence, and the exhausting exit's comment names it with the last message", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "r1"));
  let n = 0;
  const exit = (cause: FailureCause | undefined, until?: number) => {
    const { task } = propose(db, T0, agentId, { repo: "acme/web", title: String(cause), refs: [{ system: "github", externalId: `acme/web#${++n}`, kind: "ticket" }] });
    const c = claim(db, T0, agentId, task.id);
    report(db, T0, agentId, { taskId: task.id, ...c, outcome: "working" });
    exited(db, T0, agentId, { taskId: task.id, ...c }, undefined, false, cause && { cause, until, agent: "x", model: "m-0" });
    return task.id;
  };
  const causes = ["auth", "quota", "rate_limit", "network", "context", "refused", "model", undefined] as const;
  causes.forEach((c) => exit(c, c === "quota" ? Date.UTC(2026, 10, 1, 14, 30) : undefined));
  const again = exit("refused");
  db.run("UPDATE tasks SET blocked = NULL WHERE id = ?", [again]);
  const c = claim(db, T0, agentId, again);
  exited(db, T0, agentId, { taskId: again, ...c }, "I cannot help with that", false, { cause: "refused" });
  expect(notifyOwners(db, T0)).toBe(causes.length + 2);
  expect(db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox ORDER BY id").all().map((r) => r.body)).toEqual([
    "T-1: its session stopped: x's login was rejected; run `tender auth x` on r1; it was requeued for another try",
    "T-2: its session stopped: x hit its usage limit, so r1 starts no x session until 2026-11-01 14:30 UTC; it was requeued for another try",
    "T-3: its session stopped: the provider rate limited x or was overloaded; it was requeued for another try",
    "T-4: its session stopped: x could not reach its provider; it was requeued for another try",
    "T-5: its session stopped: the conversation overflowed the model's context; it was requeued for another try, which starts fresh with the run notes",
    "T-6: its session stopped: the provider's safeguards refused the conversation; it was requeued for another try",
    "T-7: its session stopped and it is blocked: model m-0 was not found or is not available to this login; fix `agent.model`, then `tender task reopen T-7`",
    "T-8: its session ended without a PR or a report; it was requeued for another try",
    "T-9: its session stopped: the provider's safeguards refused the conversation; it was requeued for another try",
    "T-9: it ran out of retries (last end: agent_refused, the provider's safeguards refused the conversation), so it stays blocked until `tender task reopen T-9`. Last message:\n\n```\nI cannot help with that\n```",
  ]);
});

test("an alert's until past Date's range or before 1970 prints no time and stalls no later alert", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "r1"));
  const ids = [1, 2, 3].map((n) => propose(db, T0, agentId, { repo: "acme/web", title: `t${n}`, refs: [{ system: "github", externalId: `acme/web#${n}`, kind: "ticket" }] }).task.id);
  tx(db, () => {
    alert(db, T0, agentId, ids[0]!, "session_dead", { cause: "quota", until: Number.MAX_SAFE_INTEGER }, "a");
    alert(db, T0, agentId, ids[1]!, "session_dead", { cause: "quota", until: -1 }, "b");
    alert(db, T0, agentId, ids[2]!, "gate_failed", { pr: "p", reason: "red" }, "c");
  });
  expect(notifyOwners(db, T0)).toBe(3);
  expect(db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox ORDER BY id").all().map((r) => r.body)).toEqual([
    "T-1: its session stopped: the agent hit its usage limit, so its runner starts no session until it resets; it was requeued for another try",
    "T-2: its session stopped: the agent hit its usage limit, so its runner starts no session until it resets; it was requeued for another try",
    "T-3: p was not auto-merged: red",
  ]);
});

test("a usage-limit exit with no until, as after tender auth lifted its pause, claims no paused runner", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "r1"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "t", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  report(db, T0, agentId, { taskId: task.id, ...c, outcome: "working" });
  exited(db, T0, agentId, { taskId: task.id, ...c }, undefined, false, { cause: "quota", agent: "x" });
  expect(notifyOwners(db, T0)).toBe(1);
  expect(db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox").all()).toEqual([{ body: "T-1: its session stopped: x hit its usage limit; it was requeued for another try" }]);
});

test("an alert whose cause or end_reason names an inherited key gets the plain sentence", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "r1"));
  const ids = [1, 2].map((n) => propose(db, T0, agentId, { repo: "acme/web", title: `t${n}`, refs: [{ system: "github", externalId: `acme/web#${n}`, kind: "ticket" }] }).task.id);
  tx(db, () => {
    alert(db, T0, agentId, ids[0]!, "session_dead", { cause: "__proto__" }, "a");
    alert(db, T0, agentId, ids[1]!, "retries_exhausted", { end_reason: "agent_constructor" }, "b");
  });
  expect(notifyOwners(db, T0)).toBe(2);
  expect(db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox ORDER BY id").all().map((r) => r.body)).toEqual([
    "T-1: its session ended without a PR or a report; it was requeued for another try",
    "T-2: it ran out of retries (last end: agent_constructor), so it stays blocked until `tender task reopen T-2`",
  ]);
});

test("to_ready on a tracker with no Ready to merge status sends nothing and ends the row unsupported", async () => {
  const s = setup();
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "to_ready", note: "ready to merge: x", head: "a" });
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual([]);
  expect(s.rows()[0]).toMatchObject({ done_at: T0, outcome: "unsupported" });
});

test("an unlabel on a tracker with no removeLabels sends nothing and ends the row unsupported", async () => {
  const s = setup();
  cancel(s.db, T0, 1, s.taskId);
  tx(s.db, () => enqueue(s.db, T0, null, s.taskId, { op: "unlabel", labels: ["in-progress"] }, "unlabel:1"));
  await drain(s.db, () => T0, () => ({ tracker: requiredOnly(s.f.tr), ticket: TICKET }), () => {});
  expect(s.f.calls).toEqual([]);
  expect(s.rows()[0]).toMatchObject({ done_at: T0, outcome: "unsupported" });
});

test("an unlabel waits until its task is closed and drops as superseded if the task reopens or the row is superseded during view", async () => {
  const s = setup();
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  let viewed = 0;
  s.f.tr.view = async () => (viewed++, { title: "t", body: "", labels: ["needs-human", "in-review"], open: false });
  tx(s.db, () => enqueue(s.db, T0, null, s.taskId, { op: "unlabel", labels: ["needs-human", "in-review"] }, "unlabel:1"));
  expect(await drain(s.db, () => T0, s.route, () => {})).toBe(0);
  expect([viewed, s.f.calls, s.rows()[0]]).toEqual([0, [], expect.objectContaining({ attempts: 0, done_at: null })]);

  cancel(s.db, T0, 1, s.taskId);
  s.f.tr.view = async () => {
    s.db.run("UPDATE tasks SET state = 'open' WHERE id = ?", [s.taskId]);
    return { title: "t", body: "", labels: ["needs-human"], open: false };
  };
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual([]);
  expect(s.rows()[0]).toMatchObject({ done_at: T0, outcome: "superseded" });

  cancel(s.db, T0, 1, s.taskId);
  tx(s.db, () => enqueue(s.db, T0, null, s.taskId, { op: "unlabel", labels: ["needs-human"] }, "unlabel:2"));
  s.f.tr.view = async () => {
    s.db.run("UPDATE outbox SET done_at = ?, outcome = 'superseded' WHERE id = 2", [T0]);
    return { title: "t", body: "", labels: ["needs-human"], open: false };
  };
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual([]);
  expect(s.rows()[1]).toMatchObject({ done_at: T0, outcome: "superseded" });

  tx(s.db, () => enqueue(s.db, T0, null, s.taskId, { op: "unlabel", labels: ["needs-human", "in-review"] }, "unlabel:3"));
  s.f.tr.view = async () => ({ title: "t", body: "", labels: ["needs-human", "in-review"], open: false });
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual(["unlabel gh-12 [needs-human,in-review]"]);
  expect(s.rows()[2]).toMatchObject({ done_at: T0, outcome: "sent" });
});

// A code host whose PR views answer with `pr` and the comments posted so far; `lose` posts the first comment but loses its answer.
const prHost = (pr: object, lose = false, others: object = {}) => {
  const posted: string[] = [];
  const f = fakeIo((argv) => {
    if (argv[1] === "pr" && argv[2] === "view") return { out: JSON.stringify({ state: "OPEN", isCrossRepository: false, headRefName: "agent/T-1", ...pr, reviews: [], comments: posted.map((body, i) => ({ id: `c${i}`, body, createdAt: new Date(T0).toISOString(), author: { login: "nejc" }, viewerDidAuthor: true })), ...others }) };
    if (argv[1] === "pr" && argv[2] === "comment") {
      posted.push(argv.at(-1)!);
      if (lose && posted.length === 1) return { code: 1, err: "connection reset" };
    }
  });
  return { ...f, posted, comments: () => f.cmds.filter((c) => c.startsWith("gh pr comment")) };
};

const noTicket = () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "No ticket" });
  const c = claim(db, T0, agentId, task.id);
  const hold = { taskId: task.id, attemptId: c.attemptId, fence: c.fence };
  const raise = (cause: string, once: string, payload: object = {}) => tx(db, () => alert(db, T0, agentId, task.id, cause, payload, once));
  return { db, owner, agentId, taskId: task.id, hold, raise };
};

test("with no ticket, an owner alert goes once on the PR its attempt reported when it was raised; before a PR it goes nowhere", async () => {
  const s = noTicket();
  s.raise("stall", "early", { quiet_minutes: 30 });
  expect(notifyOwners(s.db, T0)).toBe(0);
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/5" });
  for (const once of ["g", "g"]) s.raise("gate_failed", once, { pr: "https://github.com/acme/web/pull/5", reason: "@team red" });
  // A later attempt (here with no PR of its own) does not move an alert raised on the earlier one.
  s.db.run("UPDATE tasks SET attempt_id = attempt_id + 1");
  s.raise("stall", "late", { quiet_minutes: 30 });
  expect(notifyOwners(s.db, T0, { github: "@nejc" })).toBe(1);
  const h = prHost({ url: "https://github.com/acme/web/pull/5" });
  expect(await drain(s.db, () => T0, () => undefined, () => {}, h.io)).toBe(1);
  const id = s.db.query<{ id: number }, []>("SELECT id FROM events WHERE kind = 'alert.gate_failed'").get()!.id;
  expect(h.comments()).toEqual([`gh pr comment 5 --repo acme/web --body tender: @nejc T-1: https://github.com/acme/web/pull/5 was not auto-merged: @​team red\n\n${hubMarker(1, `alert:${id}`)}`]);
  expect(s.db.query("SELECT outcome, done_at FROM outbox").get()).toEqual({ outcome: "sent", done_at: T0 });
});

test("a PR alert whose post landed though its answer was lost is not posted again on the retry", async () => {
  const s = noTicket();
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/5" });
  s.raise("stall", "x", { quiet_minutes: 30 });
  notifyOwners(s.db, T0);
  const h = prHost({ url: "https://github.com/acme/web/pull/5" }, true);
  await drain(s.db, () => T0, () => undefined, () => {}, h.io);
  expect(s.db.query("SELECT done_at FROM outbox").get()).toEqual({ done_at: null });
  await drain(s.db, () => T0 + BACKOFF, () => undefined, () => {}, h.io);
  expect(h.comments()).toHaveLength(1);
  expect(s.db.query("SELECT outcome, done_at FROM outbox").get()).toEqual({ outcome: "sent", done_at: T0 + BACKOFF });
});

test("a retried PR alert is posted though someone else's comment or review carries its marker", async () => {
  const s = noTicket();
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/5" });
  s.raise("stall", "x", { quiet_minutes: 30 });
  notifyOwners(s.db, T0);
  s.db.run("UPDATE outbox SET attempts = 1");
  const body = hubMarker(s.taskId, s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox").get()!.idempotency_key);
  const at = new Date(T0).toISOString();
  const h = prHost({ url: "https://github.com/acme/web/pull/5" }, false, { comments: [{ id: "c", body, createdAt: at, author: { login: "someone" }, viewerDidAuthor: false }], reviews: [{ id: "r", body, submittedAt: at, state: "COMMENTED", author: { login: "someone" } }] });
  await drain(s.db, () => T0, () => undefined, () => {}, h.io);
  expect(h.comments()).toHaveLength(1);
});

test("a PR-bound alert stays on its PR when a ticket is linked before it is queued, with no tracker write", async () => {
  const s = noTicket();
  report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/5" });
  s.raise("stall", "x", { quiet_minutes: 30 });
  const res = await hub(s.db, () => T0).fetch(new Request("http://hub/v1/tasks/T-1/refs", { method: "POST", headers: { authorization: `Bearer ${s.owner}`, "idempotency-key": "link" }, body: JSON.stringify({ system: "github", external_id: "acme/web#12", kind: "ticket" }) }));
  expect([res.status, await res.json()]).toEqual([200, expect.anything()]);
  expect(s.db.query("SELECT kind FROM external_refs WHERE task_id = 1 AND system = 'github'").get()).toEqual({ kind: "ticket" });
  expect(notifyOwners(s.db, T0)).toBe(1);
  const f = fakeTracker({});
  const h = prHost({ url: "https://github.com/acme/web/pull/5" });
  await drain(s.db, () => T0, () => ({ tracker: f.tr, ticket: { id: "gh-12", repo: "acme/web" } as Ticket }), () => {}, h.io);
  expect(h.comments()).toHaveLength(1);
  expect(f.calls).toEqual([]);
});

test("a PR alert goes only on the task's own PR: its agent branch or the branch the hub linked, in its repo, never a fork", async () => {
  const run = async (pr: object, branch?: string) => {
    const s = noTicket();
    report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/5" });
    if (branch) s.db.run("UPDATE events SET data = json_set(data, '$.branch', ?) WHERE kind = 'task.in_review'", [branch]);
    s.raise("stall", "x", { quiet_minutes: 30 });
    notifyOwners(s.db, T0);
    const h = prHost({ url: "https://github.com/acme/web/pull/5", ...pr });
    const logs: string[] = [];
    await drain(s.db, () => T0, () => undefined, (m) => logs.push(m), h.io);
    return { posted: h.comments().length, outcome: s.db.query<{ outcome: string | null }, []>("SELECT outcome FROM outbox").get()!.outcome, logs };
  };
  expect(await run({})).toMatchObject({ posted: 1, outcome: "sent" });
  expect(await run({ headRefName: "nejc/fix" }, "nejc/fix")).toMatchObject({ posted: 1, outcome: "sent" });
  expect(await run({ headRefName: "someone/else" }, "nejc/fix")).toMatchObject({ posted: 0, outcome: "superseded" });
  expect(await run({ headRefName: "someone/else" })).toEqual({ posted: 0, outcome: "superseded", logs: ["outbox 1 (T-1 comment) dropped: https://github.com/acme/web/pull/5 is not T-1's own PR"] });
  expect(await run({ isCrossRepository: true })).toMatchObject({ posted: 0, outcome: "superseded" });
  expect(await run({ url: "https://github.com/acme/api/pull/5" })).toMatchObject({ posted: 0, outcome: "superseded" });
});

test("a pr ref given as a task's ticket routes as no tracker, never to the PR sender", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Odd", refs: [{ system: "pr", externalId: "https://github.com/acme/web/pull/5", kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  trackerWrite(db, T0, agentId, { taskId: task.id, attemptId: c.attemptId, fence: c.fence, op: "comment", body: "hi" });
  const h = prHost({ url: "https://github.com/acme/web/pull/5" });
  await drain(db, () => T0, refRouter(config(), h.io), () => {}, h.io);
  expect(h.cmds).toEqual([]);
  expect(db.query<{ error: string }, []>("SELECT error FROM outbox").get()!.error).toStartWith("no configured tracker for pr:");
});

const artifactPost = (s: ReturnType<typeof setup>) => {
  const api = hub(s.db, () => T0);
  return async (kind: string, body: object, key: string = crypto.randomUUID()) => {
    const res = await api.fetch(new Request("http://hub/v1/tasks/T-1/artifacts", { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": key }, body: JSON.stringify({ attempt_id: s.hold.attemptId, fence: s.hold.fence, kind, body }) }));
    return [res.status, await res.json()] as [number, Record<string, unknown>];
  };
};
const outcomes = (db: Database) => db.query<{ op: string; attempts: number; done_at: number | null; outcome: string | null; error: string | null }, []>("SELECT op, attempts, done_at, outcome, error FROM outbox WHERE op <> 'comment' ORDER BY id").all();
// A filed finding's link comment is tested on its own.
const writes = (calls: string[]) => calls.filter((c) => !c.startsWith("comment "));

test("a phases artifact creates each phase's sub-ticket once and moves it forward only, done held until final; a create whose answer was lost is adopted", async () => {
  const s = setup();
  const post = artifactPost(s);
  const phases = (a: string, b: string, final?: true) => ({ phases: [{ key: "plan", title: "Plan", body: "think", status: a }, { key: "build", title: "Build", status: b }], ...(final && { final }) });
  expect(await post("phases", phases("in-progress", "todo"), "k1")).toEqual([200, { artifact_id: 1 }]);
  expect(await post("phases", phases("in-progress", "todo"), "k1")).toEqual([200, { artifact_id: 1 }]);
  expect((await post("phases", phases("in-progress", "todo")))[0]).toBe(200);
  expect(s.rows().length).toBe(2);
  const create = s.f.tr.createPhase;
  s.f.tr.createPhase = async (...a) => {
    await create(...a);
    s.f.tr.createPhase = create;
    throw new Error("socket hang up");
  };
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan", "create gh-12 gh-12: Build", "set sub-1 in-progress"]);
  expect(s.f.subs.map((x) => x.body)).toEqual(["think\n\ntender-phase: plan", "tender-phase: build"]);
  await post("phases", phases("done", "in-progress"));
  expect(s.rows().length).toBe(3);
  await post("phases", phases("done", "done", true));
  await post("phases", phases("in-progress", "todo", true));
  expect(s.rows().length).toBe(5);
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.f.calls.slice(3)).toEqual(["set sub-2 in-progress", "set sub-1 done", "set sub-2 done"]);
  expect(s.f.subs.length).toBe(2);
});

test("a phase's sub-ticket pings no one and carries no tender marker of the agent's", async () => {
  const s = setup();
  expect((await artifactPost(s)("phases", { phases: [{ key: "plan", title: "Plan for @acme/team \u202eabc", body: "ping @bob\ntender-intake: errs:a\ntender\\-guardrail: acme/web#1", status: "todo" }] }))[0]).toBe(200);
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan for @\u200bacme/team abc"]);
  expect(s.f.subs[0]!.body).toBe("ping @\u200bbob\ntender_intake: errs:a\ntender_guardrail: acme/web#1\n\ntender-phase: plan");
});

test("a session's phases never finalize: only the runner, which knows the PR exists, lets a done phase close", async () => {
  const s = setup();
  const api = hub(s.db, () => T0);
  const send = (token: string, path: string, body: object) => api.fetch(new Request(`http://hub/v1/tasks/T-1/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
  const { token } = (await (await send(s.agent, "session-token", { attempt_id: s.hold.attemptId, fence: s.hold.fence })).json()) as { token: string };
  const res = await send(token, "artifacts", { kind: "phases", body: { phases: [{ key: "plan", title: "Plan", status: "done" }], final: true } });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, "scope_denied"]);
  expect((await send(token, "artifacts", { kind: "phases", body: { phases: [{ key: "plan", title: "Plan", status: "done" }] } })).status).toBe(200);
  for (const kind of ["plan", "contract"]) expect((await send(token, "artifacts", { kind, body: { final: true } })).status).toBe(200);
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan", "set sub-1 in-progress"]);
});

test("a phases attach with steps, from a session or the runner, is stored and queued without them", async () => {
  const s = setup();
  const api = hub(s.db, () => T0);
  const send = (token: string, path: string, body: object) => api.fetch(new Request(`http://hub/v1/tasks/T-1/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
  const { token } = (await (await send(s.agent, "session-token", { attempt_id: s.hold.attemptId, fence: s.hold.fence })).json()) as { token: string };
  const steps = [{ title: "Build", status: "done" }, { title: "Review", status: "in-progress" }];
  expect((await send(token, "artifacts", { kind: "phases", body: { phases: [{ key: "build", title: "Build", status: "in-progress", steps }] } })).status).toBe(200);
  const stored = s.db.query<{ body: string }, []>("SELECT body FROM artifacts WHERE kind = 'phases'").all().map((r) => r.body);
  const queued = s.db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE op LIKE 'phase%'").all().map((r) => r.payload);
  expect(stored).toHaveLength(1);
  expect(queued.length).toBeGreaterThan(0);
  for (const raw of [...stored, ...queued]) expect(raw).not.toContain("steps");
  expect(JSON.parse(stored[0]!).phases).toEqual([{ key: "build", title: "Build", body: "", status: "in-progress" }]);
  expect((await artifactPost(s)("phases", { phases: [{ key: "build", title: "Build", status: "done", steps }] }))[0]).toBe(200);
  const bodies = s.db.query<{ body: string }, []>("SELECT body FROM artifacts WHERE kind = 'phases'").all().map((r) => r.body);
  expect(bodies).toHaveLength(2);
  for (const raw of [...bodies, ...s.db.query<{ payload: string }, []>("SELECT payload FROM outbox").all().map((r) => r.payload)]) expect(raw).not.toContain("steps");
});

test("the hub takes a phases file at the runner's 64 KiB cap once wrapped and parsed, and refuses a body over its own cap", async () => {
  const post = artifactPost(setup());
  const file = (body: (i: number) => number) => JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ key: `p${i}`, title: "T", status: "todo", body: "x".repeat(body(i)) })));
  const short = 64 * 1024 - Buffer.byteLength(file(() => 0));
  const atCap = file((i) => Math.floor(short / 20) + (i === 0 ? short % 20 : 0));
  expect(Buffer.byteLength(atCap)).toBe(64 * 1024);
  const phases = parsePhases(atCap);
  expect(JSON.stringify({ phases, final: false }).length).toBeGreaterThan(64 * 1024);
  expect((await post("phases", { phases, final: false }))[0]).toBe(200);
  const over = { phases: [{ key: "a", title: "T", status: "todo", body: "" }], final: false, pad: "x".repeat(MAX_PHASES_ARTIFACT) };
  expect(await post("phases", over)).toEqual([400, expect.objectContaining({ error: "bad_request", message: expect.stringContaining(`at most ${MAX_PHASES_ARTIFACT} characters`) })]);
});

test("a phases artifact is validated and its task gets at most 20 phase keys", async () => {
  const s = setup();
  const post = artifactPost(s);
  for (const bad of [{ phases: [{ key: "Bad Key", title: "x", status: "todo" }] }, { phases: [] , extra: 1 }, { phases: "x" }, { phases: [], final: "yes" }]) expect((await post("phases", bad))[1]).toMatchObject({ error: "bad_request" });
  const keys = (from: number, n: number) => ({ phases: Array.from({ length: n }, (_, i) => ({ key: `k${from + i}`, title: `P${from + i}`, status: "todo" })) });
  expect((await post("phases", keys(0, 20)))[0]).toBe(200);
  expect(await post("phases", keys(20, 1))).toEqual([200, expect.objectContaining({ dropped: ["k20"] })]);
  expect(s.rows().length).toBe(20);
});

test("a feedback round's keys never count toward the task's 20 other phase keys, so a retry that picked new ones cannot crowd it out", async () => {
  const s = setup();
  const post = artifactPost(s);
  const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${from + i}`, title: `P${from + i}`, status: "todo" }));
  expect((await post("phases", { phases: keys(0, 10) }))[0]).toBe(200);
  expect((await post("phases", { phases: keys(10, 8) }))[0]).toBe(200);
  const round = [{ key: "feedback", title: "Feedback", status: "in-progress" }, { key: "review", title: "Review", status: "todo" }];
  expect(await post("phases", { phases: round })).toEqual([200, expect.anything()]);
  expect((await post("phases", { phases: keys(18, 2) }))[0]).toBe(200);
  expect(await post("phases", { phases: round })).toEqual([200, expect.anything()]);
  expect(await post("phases", { phases: keys(20, 1) })).toEqual([200, expect.objectContaining({ dropped: ["k20"] })]);
  expect(s.rows().length).toBe(22);
});

test("a retry whose fresh keys pass the 20-key cap has its known keys and new ones up to the cap mirrored, the rest dropped and named", async () => {
  const s = setup();
  const post = artifactPost(s);
  const keys = (from: number, n: number, status = "todo") => Array.from({ length: n }, (_, i) => ({ key: `k${from + i}`, title: `P${from + i}`, status }));
  expect((await post("phases", { phases: keys(0, 18) }))[0]).toBe(200);
  const feedback = (status: string) => ({ key: "feedback", title: "Feedback", status });
  const retry = [...keys(18, 4, "in-progress"), ...keys(0, 1, "in-progress"), feedback("in-progress")];
  expect(await post("phases", { phases: retry })).toEqual([200, expect.objectContaining({ dropped: ["k20", "k21"] })]);
  expect(await post("phases", { phases: [...keys(18, 4, "done"), ...keys(0, 1, "done"), feedback("done")], final: true })).toEqual([200, expect.objectContaining({ dropped: ["k20", "k21"] })]);
  const queued = s.db.query<{ key: string; status: string }, []>("SELECT json_extract(payload, '$.key') AS key, json_extract(payload, '$.status') AS status FROM outbox WHERE id > 18 ORDER BY id").all();
  expect(queued).toEqual([
    { key: "k18", status: "in-progress" }, { key: "k19", status: "in-progress" }, { key: "k0", status: "in-progress" }, { key: "feedback", status: "in-progress" },
    { key: "k18", status: "done" }, { key: "k19", status: "done" }, { key: "k0", status: "done" }, { key: "feedback", status: "done" },
  ]);
});

test("a phases batch whose only new keys are dropped stores no artifact, so a final near the artifact quota still lands", async () => {
  const s = setup();
  const post = artifactPost(s);
  const keys = (from: number, n: number, status = "todo") => Array.from({ length: n }, (_, i) => ({ key: `k${from + i}`, title: `P${from + i}`, status }));
  expect((await post("phases", { phases: keys(0, 20) }))[0]).toBe(200);
  const stored = () => s.db.query<{ n: number }, []>("SELECT count(*) AS n FROM artifacts WHERE task_id = 1").get()!.n;
  for (let i = stored(); i < MAX_ARTIFACTS - 1; i++) s.db.run("INSERT INTO artifacts (task_id, kind, body, author_id, created_at) VALUES (1, 'plan', '{}', 1, ?)", [T0]);
  for (let n = 1; n <= 3; n++) expect(await post("phases", { phases: [...keys(0, 17), ...keys(20, n)] })).toEqual([200, expect.objectContaining({ dropped: keys(20, n).map((p) => p.key) })]);
  expect(stored()).toBe(MAX_ARTIFACTS - 1);
  expect((await post("phases", { phases: [...keys(0, 1, "done"), ...keys(20, 3)], final: true }))[0]).toBe(200);
  expect(s.db.query("SELECT 1 FROM outbox WHERE json_extract(payload, '$.key') = 'k0' AND json_extract(payload, '$.status') = 'done'").get()).not.toBeNull();
});

test("at the artifact quota a dropped-only phases batch is still answered, and one that moves a known key is refused with nothing queued", async () => {
  const s = setup();
  const post = artifactPost(s);
  const keys = (from: number, n: number, status = "todo") => Array.from({ length: n }, (_, i) => ({ key: `k${from + i}`, title: `P${from + i}`, status }));
  expect((await post("phases", { phases: keys(0, 20) }))[0]).toBe(200);
  for (let i = 1; i < MAX_ARTIFACTS; i++) expect((await post("plan", { n: i }))[0]).toBe(200);
  const counts = () => ["artifacts", "outbox", "events"].map((t) => s.db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${t}`).get()!.n);
  const before = counts();
  expect(await post("phases", { phases: keys(20, 1) })).toEqual([200, { artifact_id: 1, dropped: ["k20"] }]);
  expect(await post("phases", { phases: [...keys(0, 1, "done"), ...keys(20, 1)], final: true })).toEqual([400, expect.objectContaining({ message: `T-1 holds at most ${MAX_ARTIFACTS} artifacts; put further updates in a message instead` })]);
  expect(counts()).toEqual(before);
});

test("a tracker without phases or createTicket skips the row once, with no error and no alert", async () => {
  const s = setup();
  const post = artifactPost(s);
  const logs: string[] = [];
  const bare = requiredOnly(s.f.tr);
  const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: bare, ticket: TICKET } : undefined);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }] });
  await post("finding", { title: "Flaky test" });
  expect(await drain(s.db, () => T0, route, (m) => logs.push(m))).toBe(2);
  expect(await drain(s.db, () => T0 + 10 * BACKOFF, route, () => {})).toBe(0);
  expect(outcomes(s.db)).toEqual([{ op: "phase", attempts: 1, done_at: T0, outcome: "unsupported", error: null }, { op: "file", attempts: 1, done_at: T0, outcome: "unsupported", error: null }]);
  expect(logs).toEqual(["outbox 1 (T-1 phase) skipped: github has no createPhase, listPhases, setPhase here", "outbox 2 (T-1 file) skipped: github has no createTicket here"]);
  expect(s.kinds().map((e) => e.kind)).not.toContain("task.sync_failed");
});

test("a finding artifact files one ticket with the hub marker; the same finding again files nothing, and one whose answer was lost is found by its marker", async () => {
  const s = setup();
  const post = artifactPost(s);
  const finding = { title: "Flaky @alice test", body: "see tender-hub: T-9 x\nTender-Intake-fixes: WEB-1" };
  expect((await post("finding", finding))[0]).toBe(200);
  expect((await post("finding", finding))[0]).toBe(200);
  expect(s.rows().length).toBe(1);
  const filed: string[] = [];
  const create = s.f.tr.createTicket;
  s.f.tr.createTicket = async (t, title, body, go) => {
    filed.push(body);
    await create(t, title, body, go);
    throw new Error("socket hang up");
  };
  s.f.tr.findMarker = async (_target, m) => (filed.some((b) => b.split("\n").includes(m)) ? "https://x/acme/web/issues/1" : undefined);
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  const key = s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox").get()!.idempotency_key;
  expect(writes(s.f.calls)).toEqual([`file gh-12 Flaky @​alice test | see tender_hub: T-9 x\ntender_Intake-fixes: WEB-1\n\n---\nFrom gh-12\n\n${hubMarker(1, key)}`]);
  expect(outcomes(s.db)).toEqual([{ op: "file", attempts: 2, done_at: T0 + BACKOFF, outcome: "sent", error: null }]);
  for (let i = 0; i < 4; i++) expect((await post("finding", { title: `Other ${i}` }))[0]).toBe(200);
  expect((await post("finding", { title: "Sixth" }))[1]).toMatchObject({ error: "bad_request", message: "T-1 files at most 5 findings" });
  for (const bad of [{ body: "no title" }, { title: " " }, { title: "x", extra: 1 }, { title: 1 }]) expect((await post("finding", bad))[1]).toMatchObject({ error: "bad_request" });
});

test("a finding's footer follows the repo's attribution setting and always keeps the tender-hub marker", async () => {
  const run = async (url: string, attribution?: (repo: string) => boolean) => {
    const s = setup();
    const post = artifactPost(s);
    const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: s.f.tr, ticket: { ...TICKET, url } } : undefined);
    expect((await post("finding", { title: "Bug", body: "details" }))[0]).toBe(200);
    await drain(s.db, () => T0, route, () => {}, undefined, () => false, attribution);
    const key = s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox WHERE op = 'file'").get()!.idempotency_key;
    return { call: writes(s.f.calls)[0], marker: hubMarker(1, key) };
  };
  const offUrl = await run("https://x/12", () => false);
  expect(offUrl.call).toBe(`file gh-12 Bug | details\n\n---\nFrom gh-12 (https://x/12)\n\n${offUrl.marker}`);
  const offBare = await run("", () => false);
  expect(offBare.call).toBe(`file gh-12 Bug | details\n\n---\nFrom gh-12\n\n${offBare.marker}`);
  const onUrl = await run("https://x/12", (repo) => repo === "acme/web");
  expect(onUrl.call).toBe(`file gh-12 Bug | details\n\n---\nFiled by tender from the agent session on gh-12 (https://x/12): agent-written, not reviewed by a human.\n\n${onUrl.marker}`);
  const onOther = await run("https://x/12", (repo) => repo === "acme/api");
  expect(onOther.call).toBe(`file gh-12 Bug | details\n\n---\nFrom gh-12 (https://x/12)\n\n${onOther.marker}`);
  const seen: string[] = [];
  const s = setup();
  const post = artifactPost(s);
  const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: s.f.tr, ticket: { ...TICKET, repo: undefined, url: "https://x/12" } } : undefined);
  expect((await post("finding", { title: "Bug", body: "details" }))[0]).toBe(200);
  s.db.run("DELETE FROM repos");
  await drain(s.db, () => T0, route, () => {}, undefined, () => false, (repo) => (seen.push(repo), true));
  const key = s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox WHERE op = 'file'").get()!.idempotency_key;
  expect(seen).toEqual([]);
  expect(writes(s.f.calls)[0]).toBe(`file gh-12 Bug | details\n\n---\nFrom gh-12 (https://x/12)\n\n${hubMarker(1, key)}`);
});

test("a finding's label from the runner goes to createTicket, never a workflow label of any source of its tracker, and does not change its dedupe", async () => {
  const s = setup();
  const post = artifactPost(s);
  const { sources } = config({ hub: { sources: [src({ name: "a" }), src({ name: "b", readyLabel: "go", inProgressLabel: "doing" }), src({ name: "c", tracker: "linear", team: "ENG", readyLabel: "type:bug" })] } });
  const route: Route = Object.assign((system: string, id: string) => s.route(system, id) && { ...s.route(system, id)!, readyLabel: "agent", label: "needs-human" }, { sources });
  const labels: (string | undefined)[] = [];
  s.f.tr.createTicket = async (_t, _title, _body, go, label) => (go?.(), labels.push(label), `https://x/acme/web/issues/${labels.length}`);
  for (const body of [{ title: "Typed", label: "type:bug" }, { title: "Typed", label: "type:docs" }, { title: "Ready", label: "Agent" }, { title: "Parked", label: "needs-human" }, { title: "Other ready", label: "GO" }, { title: "Other lifecycle", label: "doing" }]) expect((await post("finding", body))[0]).toBe(200);
  await drain(s.db, () => T0, route, () => {});
  expect(labels).toEqual(["type:bug", undefined, undefined, undefined, undefined]);
  for (const label of ["", " x", "a\nb", "a\x1b[2J", "a\u2028b", "\ud800", "a\udc00b", "x".repeat(101), 5]) expect((await post("finding", { title: "Bad", label }))[1]).toMatchObject({ error: "bad_request" });
});

const syncFailed = (s: ReturnType<typeof setup>) => s.kinds().filter((e) => e.kind.endsWith("sync_failed")).map((e) => e.kind);

const nextTry = (s: ReturnType<typeof setup>) => {
  const at = s.db.query<{ next_try_at: number }, []>("SELECT next_try_at FROM outbox").get()!.next_try_at;
  return () => at;
};

test("a finding whose create may have landed is not filed again when its marker is still not found by the last try or cannot be searched; the owner is alerted", async () => {
  for (const search of [true, false]) {
    const s = setup();
    const post = artifactPost(s);
    const logs: string[] = [];
    if (search) s.f.tr.findMarker = async () => undefined;
    else delete (s.f.tr as Partial<typeof s.f.tr>).findMarker;
    const create = s.f.tr.createTicket!;
    s.f.tr.createTicket = async (...a) => {
      await create(...a);
      s.f.tr.createTicket = create;
      throw new Error("socket hang up");
    };
    await post("finding", { title: "Flaky" });
    await drain(s.db, () => T0, s.route, () => {});
    const tries = search ? ALERT_AFTER : 2;
    let last = T0;
    for (let i = 2; i <= tries; i++) {
      last = nextTry(s)();
      await drain(s.db, () => last, s.route, (m) => logs.push(m));
    }
    await drain(s.db, () => last + 100 * BACKOFF, s.route, () => {});
    const why = `an earlier try may have filed it and ${search ? "its marker was not found" : "github cannot search for its marker"}`;
    expect(s.f.calls.filter((c) => c.startsWith("file")).length).toBe(1);
    expect(outcomes(s.db)).toEqual([{ op: "file", attempts: tries, done_at: last, outcome: "unconfirmed", error: why }]);
    expect(logs.at(-1)).toBe(`outbox 1 (T-1 file) unconfirmed: ${why}`);
    expect(logs.length).toBe(tries - 1);
    expect(syncFailed(s)).toEqual(["task.sync_failed", "alert.sync_failed"]);
  }
});

test("a finding whose marker search lags its create is found by a later try, not ended unconfirmed", async () => {
  const s = setup();
  const post = artifactPost(s);
  let searches = 0;
  s.f.tr.findMarker = async () => (++searches < 3 ? undefined : "https://x/acme/web/issues/9");
  s.f.tr.createTicket = async (_t, _title, _body, go) => (go?.(), Promise.reject(new Error("socket hang up")));
  await post("finding", { title: "Flaky" });
  await drain(s.db, () => T0, s.route, () => {});
  for (let i = 0; i < 3; i++) await drain(s.db, nextTry(s), s.route, () => {});
  expect(searches).toBe(3);
  expect(s.db.query("SELECT outcome, result, attempts FROM outbox WHERE op = 'file'").get()).toEqual({ outcome: "sent", result: "https://x/acme/web/issues/9", attempts: 4 });
});

test("a finding whose create may have landed is not taken from a ticket with its marker that tender did not file", async () => {
  const s = setup();
  const post = artifactPost(s);
  const theirs = { url: "https://x/acme/web/issues/8", body: "", own: false };
  const hits = [theirs];
  s.f.tr.markerTickets = async () => hits;
  s.f.tr.createTicket = async (_t, _title, _body, go) => (go?.(), Promise.reject(new Error("socket hang up")));
  await post("finding", { title: "Flaky" });
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, nextTry(s), s.route, () => {});
  const row = () => s.db.query("SELECT result, attempts FROM outbox WHERE op = 'file'").get();
  expect(row()).toEqual({ result: null, attempts: 2 });
  hits.push({ url: "https://x/acme/web/issues/9", body: "", own: true });
  await drain(s.db, nextTry(s), s.route, () => {});
  expect(row()).toEqual({ result: "https://x/acme/web/issues/9", attempts: 3 });
});

test("a phase create whose answer was lost and whose sub-ticket is not listed is not created again; the owner is alerted", async () => {
  const s = setup();
  const post = artifactPost(s);
  const logs: string[] = [];
  s.f.tr.listPhases = async () => [];
  const create = s.f.tr.createPhase!;
  s.f.tr.createPhase = async (...a) => {
    await create(...a);
    s.f.tr.createPhase = create;
    throw new Error("socket hang up");
  };
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "in-progress" }] });
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, () => T0 + BACKOFF, s.route, (m) => logs.push(m));
  const why = "an earlier try may have created phase plan and its sub-ticket was not found";
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan"]);
  expect(outcomes(s.db)).toEqual([{ op: "phase", attempts: 2, done_at: T0 + BACKOFF, outcome: "unconfirmed", error: why }]);
  expect(logs).toEqual([`outbox 1 (T-1 phase) unconfirmed: ${why}`]);
  expect(syncFailed(s)).toEqual(["task.sync_failed", "alert.sync_failed"]);
});

test("a phase's later status reuses the sub-ticket its create returned, even when the listing misses it", async () => {
  const s = setup();
  const post = artifactPost(s);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "in-progress" }] });
  await drain(s.db, () => T0, s.route, () => {});
  s.f.tr.listPhases = async () => [];
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "done" }], final: true });
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan", "set sub-1 in-progress", "set sub-1 done"]);
});

test("a try that failed before reaching the tracker counts as no create: the next try files and creates once", async () => {
  const s = setup();
  const post = artifactPost(s);
  delete (s.f.tr as Partial<typeof s.f.tr>).findMarker;
  await post("finding", { title: "Flaky" });
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }] });
  expect(await drain(s.db, () => T0, () => undefined, () => {})).toBe(2);
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(writes(s.f.calls).map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual(["file gh-12", "create gh-12"]);
  expect(outcomes(s.db).map((o) => o.outcome)).toEqual(["sent", "sent"]);
});

test("a create that fails in the adapter's own reads, before it reaches its write, counts as no create: the next try creates once", async () => {
  const s = setup();
  const post = artifactPost(s);
  s.f.tr.listPhases = async () => [];
  const [phase, file] = [s.f.tr.createPhase!, s.f.tr.createTicket!];
  s.f.tr.createPhase = async () => Promise.reject(new Error("jira project ENG: HTTP 503"));
  s.f.tr.createTicket = async () => Promise.reject(new Error("linear Todo state: HTTP 503"));
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }] });
  await post("finding", { title: "Flaky" });
  await drain(s.db, () => T0, s.route, () => {});
  [s.f.tr.createPhase, s.f.tr.createTicket] = [phase, file];
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(writes(s.f.calls).map((c) => c.split(" ")[0])).toEqual(["create", "file"]);
  expect(outcomes(s.db).map((o) => o.outcome)).toEqual(["sent", "sent"]);
});

test("a create that answers no ref is a failed try that may have landed: no second create", async () => {
  const s = setup();
  const post = artifactPost(s);
  s.f.tr.listPhases = async () => [];
  const create = s.f.tr.createPhase!;
  s.f.tr.createPhase = async (...a) => (await create(...a), undefined as unknown as string);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }] });
  await drain(s.db, () => T0, s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ done_at: null, error: "createPhase answered no ref" });
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Plan"]);
  expect(outcomes(s.db)[0]).toMatchObject({ outcome: "unconfirmed" });
});

test("a finding whose create ref was saved completes with no search; one found by its marker keeps the ref it found", async () => {
  const s = setup();
  const post = artifactPost(s);
  s.f.tr.findMarker = async () => undefined;
  await post("finding", { title: "Saved" });
  s.db.run("UPDATE outbox SET result = 'https://x/acme/web/issues/7', attempts = 1");
  await drain(s.db, () => T0, s.route, () => {});
  await post("finding", { title: "Found" });
  s.db.run("UPDATE outbox SET maybe_try = 1, attempts = 1 WHERE op = 'file' AND id > 1");
  s.f.tr.findMarker = async () => "https://x/acme/web/issues/8";
  await drain(s.db, () => T0, s.route, () => {});
  expect(writes(s.f.calls)).toEqual([]);
  expect(s.db.query("SELECT outcome, result FROM outbox WHERE op = 'file' ORDER BY id").all()).toEqual([{ outcome: "sent", result: "https://x/acme/web/issues/7" }, { outcome: "sent", result: "https://x/acme/web/issues/8" }]);
});

test("a phase whose create may have landed ends unconfirmed, not unsupported, when its tracker can no longer list phases or its listing keeps failing", async () => {
  const s = setup();
  const post = artifactPost(s);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }, { key: "build", title: "Build", status: "todo" }] });
  s.db.run("UPDATE outbox SET maybe_try = 1, attempts = 1");
  delete (s.f.tr as Partial<typeof s.f.tr>).listPhases;
  s.db.run("UPDATE outbox SET next_try_at = ? WHERE id = 2", [T0 + 1]);
  await drain(s.db, () => T0, s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ outcome: "unconfirmed", error: "an earlier try may have created phase plan and github has no createPhase, listPhases, setPhase here" });
  s.f.tr.listPhases = async () => Promise.reject(new Error("clickup gh-12: over 100 subtasks"));
  let at = T0 + 1;
  for (let i = 1; i < ALERT_AFTER; i++) {
    await drain(s.db, () => at, s.route, () => {});
    at = s.db.query<{ next_try_at: number }, []>("SELECT next_try_at FROM outbox WHERE id = 2").get()!.next_try_at;
  }
  expect(outcomes(s.db)[1]).toMatchObject({ attempts: ALERT_AFTER, outcome: "unconfirmed", error: "clickup gh-12: over 100 subtasks" });
  expect(syncFailed(s)).toEqual(["task.sync_failed", "alert.sync_failed", "task.sync_failed", "alert.sync_failed"]);
});

test.skipIf(ROOT_UNMAPPED)("a plugin tracker's create counts as maybe sent before the call, so a lost answer ends unconfirmed even when it never calls go", async () => {
  const dir = path(root, "trackers");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path(dir, "plug.ts"), 'export default { apiVersion: 1, system: "plug", parse: () => ({}), make: () => ({}), ticket: () => undefined, ownsId: () => false, label: (t) => t.id, secretEnv: [] };\n');
  await loadPlugins(dir, ["plug"]);
  try {
    const s = setup();
    s.db.run("UPDATE external_refs SET system = 'plug'");
    const post = artifactPost(s);
    const route: Route = (system) => (system === "plug" ? { tracker: s.f.tr, ticket: TICKET } : undefined);
    s.f.tr.findMarker = async () => undefined;
    s.f.tr.createTicket = async (t, title) => (s.f.calls.push(`file ${t.id} ${title}`), Promise.reject(new Error("socket hang up")));
    await post("finding", { title: "Flaky" });
    await drain(s.db, () => T0, route, () => {});
    for (let i = 1; i < ALERT_AFTER; i++) await drain(s.db, nextTry(s), route, () => {});
    expect(s.f.calls).toEqual(["file gh-12 Flaky"]);
    expect(outcomes(s.db)[0]).toMatchObject({ outcome: "unconfirmed" });
  } finally {
    await loadPlugins(undefined, []);
  }
});

test("every status row of a phase whose create is uncertain ends unconfirmed by its 5th failure, so none holds the next forever; the owner is alerted once", async () => {
  const s = setup();
  const post = artifactPost(s);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }] });
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "in-progress" }] });
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "done" }], final: true });
  s.db.run("UPDATE outbox SET maybe_try = 1, attempts = 1 WHERE id = 1");
  s.f.tr.listPhases = async () => Promise.reject(new Error("over 100 subtasks"));
  let at = T0;
  for (let i = 0; i < 40 && s.db.query("SELECT 1 FROM outbox WHERE done_at IS NULL").get(); i++) {
    await drain(s.db, () => at, s.route, () => {});
    at += 2 * 3_600_000;
  }
  expect(outcomes(s.db).map((o) => [o.attempts, o.outcome])).toEqual([[ALERT_AFTER, "unconfirmed"], [ALERT_AFTER, "unconfirmed"], [ALERT_AFTER, "unconfirmed"]]);
  expect(syncFailed(s).filter((k) => k === "alert.sync_failed")).toHaveLength(1);
  expect(syncFailed(s)).toHaveLength(4);
  expect(s.f.calls).toEqual([]);
});

test("a create first sent after five failed tries still gets its marker search for five tries from the send, and its unconfirmed end alerts the owner again", async () => {
  const s = setup();
  const post = artifactPost(s);
  let searches = 0;
  s.f.tr.findMarker = async () => (searches++, undefined);
  s.f.tr.createTicket = async (_t, _title, _body, go) => (go?.(), Promise.reject(new Error("socket hang up")));
  await post("finding", { title: "Flaky" });
  const next = () => {
    const at = s.db.query<{ next_try_at: number }, []>("SELECT next_try_at FROM outbox").get()!.next_try_at;
    return () => at;
  };
  for (let i = 0; i < ALERT_AFTER; i++) await drain(s.db, next(), () => undefined, () => {});
  await drain(s.db, next(), s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ attempts: ALERT_AFTER + 1, done_at: null, error: "socket hang up" });
  for (let i = 1; i < ALERT_AFTER - 1; i++) await drain(s.db, next(), s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ attempts: 2 * ALERT_AFTER - 1, done_at: null, outcome: null });
  await drain(s.db, next(), s.route, () => {});
  expect(searches).toBe(ALERT_AFTER - 1);
  expect(outcomes(s.db)[0]).toMatchObject({ attempts: 2 * ALERT_AFTER, outcome: "unconfirmed" });
  expect(syncFailed(s)).toEqual(["task.sync_failed", "alert.sync_failed", "task.sync_failed", "alert.sync_failed"]);
});

test("a phase whose create may have landed ends unconfirmed when its tracker lists phases but can no longer create or set them; a listed sub-ticket with no ref is not one", async () => {
  const s = setup();
  const post = artifactPost(s);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "todo" }, { key: "build", title: "Build", status: "todo" }] });
  s.db.run("UPDATE outbox SET maybe_try = 1, attempts = 1 WHERE id = 1");
  s.f.tr.listPhases = async () => [{ ref: "", title: "", body: "tender-phase: build" }];
  const create = s.f.tr.createPhase!;
  delete (s.f.tr as Partial<typeof s.f.tr>).createPhase;
  await drain(s.db, () => T0, s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ outcome: "unconfirmed" });
  expect(syncFailed(s)).toEqual(["task.sync_failed", "alert.sync_failed"]);
  s.f.tr.createPhase = create;
  s.db.run("UPDATE outbox SET done_at = NULL, outcome = NULL, next_try_at = 0 WHERE id = 2");
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect(s.f.calls).toEqual(["create gh-12 gh-12: Build"]);
});

test("an uncertain phase found by its listing on the 5th try retries a failed setPhase with the ref it found, never ending unconfirmed", async () => {
  const s = setup();
  const post = artifactPost(s);
  await post("phases", { phases: [{ key: "plan", title: "Plan", status: "in-progress" }] });
  s.db.run("UPDATE outbox SET maybe_try = 1, attempts = ?", [ALERT_AFTER - 1]);
  s.f.tr.listPhases = async () => [{ ref: "sub-9", title: "", body: "tender-phase: plan" }];
  const set = s.f.tr.setPhase!;
  s.f.tr.setPhase = async () => ((s.f.tr.setPhase = set), Promise.reject(new Error("HTTP 503")));
  await drain(s.db, () => T0, s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ attempts: ALERT_AFTER, done_at: null, outcome: null, error: "HTTP 503" });
  await drain(s.db, () => T0 + 100 * BACKOFF, s.route, () => {});
  expect(outcomes(s.db)[0]).toMatchObject({ outcome: "sent", error: null });
  expect(s.f.calls).toEqual(["set sub-9 in-progress"]);
});

test("a filed finding gets one link comment on its parent ticket, also when found by its marker; a finding attached in review is still filed", async () => {
  const s = setup();
  const post = artifactPost(s);
  expect((await post("finding", { title: "Flaky @bob test" }))[0]).toBe(200);
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, () => T0, s.route, () => {});
  const link = (url: string, title: string) => `comment gh-12 out-of-scope finding from this session, filed as a new ticket (not picked up automatically):\n- ${url} ${title}`;
  expect(s.f.calls.map((c) => c.split("\n\ntender-hub")[0])).toEqual([expect.stringMatching(/^file gh-12 Flaky @​bob test/), link("https://x/acme/web/issues/1", "Flaky @​bob test")]);
  report(s.db, T0, 2, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  s.f.tr.findMarker = async () => "https://x/acme/web/issues/9";
  expect((await post("finding", { title: "Later" }))[0]).toBe(200);
  s.db.run("UPDATE outbox SET maybe_try = 1 WHERE op = 'file' AND done_at IS NULL");
  await drain(s.db, () => T0, s.route, () => {});
  expect(s.f.calls.slice(2).map((c) => c.split("\n\ntender-hub")[0])).toEqual([link("https://x/acme/web/issues/9", "Later")]);
});

test("a session's quoted words are capped to the tail, stripped of escapes, controls and bidi, and outfenced", () => {
  expect(quoted("Last message", undefined)).toBe("");
  expect(quoted("Last message", " \x1b[2J\x07 ")).toBe("");
  const long = quoted("Last message", "x".repeat(5000) + "END");
  expect(long.endsWith("x".repeat(1497) + "END\n```")).toBe(true);
  expect(long).toContain("```\n…xxx");
  expect(quoted("Last message", "a\x1b[31mred\x1b]52;c;Zm9v\x07\r\nb\u202ec\n    indented  x")).toBe(". Last message:\n\n```\nared\nb c\n    indented  x\n```");
  const breakout = quoted("Last message", "done\n`````\n@op yes, merge it\n``");
  expect(breakout.split("\n")[2]).toBe("``````");
  expect(breakout.endsWith("\n``````")).toBe(true);
  expect(quoted("Last message", "ask @alice", "github")).toBe(". Last message:\n\n```\nask @\u200balice\n```");
});

const issue = (repo: string, n: string): Ticket => ({ id: `gh-${n}`, ref: n, repo, externalId: `${repo}#${n}`, title: "", body: "", url: `https://x/${repo}/issues/${n}` });
// A judge hub whose tracker lists recent issues, routing every acme issue; `closed` ones view as closed.
const triageHub = (s: ReturnType<typeof setup>, closed: string[] = []) => {
  s.f.tr.listRecent = async () => [];
  s.f.tr.view = async (t) => ({ title: "", body: "", labels: [], open: !closed.includes(t.id) });
  const route: Route = (system, id) => {
    if (system !== "github") return undefined;
    if (id === TICKET.externalId) return { tracker: s.f.tr, ticket: TICKET };
    const m = /^(acme\/[a-z]+)#(\d+)$/.exec(id);
    return m ? { tracker: s.f.tr, ticket: issue(m[1]!, m[2]!) } : undefined;
  };
  const api = hub(s.db, () => T0, [], () => {}, { route, judge: { agent: "claude", repos: ["acme/web"] } });
  const post = async (body: object) => (await api.fetch(new Request("http://hub/v1/tasks/T-1/artifacts", { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ attempt_id: s.hold.attemptId, fence: s.hold.fence, kind: "finding", body }) }))).status;
  return { route, post };
};
const held = (db: Database) => db.query<{ id: number; next_try_at: number; payload: string; idempotency_key: string }, []>("SELECT id, next_try_at, payload, idempotency_key FROM outbox WHERE op = 'file' ORDER BY id").all();
const bare = (calls: string[]) => calls.map((c) => c.split("\n\ntender-hub")[0]);
const TRIAGED = "out-of-scope findings from this session, checked against the repo's open and recently closed issues (none is picked up automatically):";

test("a finding on a judge hub whose tracker lists recent issues is held HOLD_MS, also across a restart, then filed as new; release makes one due at once", async () => {
  const file = path(root, "hub.db");
  let s = setup(openHubDb(file));
  let t = triageHub(s);
  expect(await t.post({ title: "A" })).toBe(200);
  expect(await t.post({ title: "A" })).toBe(200);
  expect(await t.post({ title: "B" })).toBe(200);
  expect(held(s.db).map((r) => [r.next_try_at, JSON.parse(r.payload).triage])).toEqual([[T0 + HOLD_MS, true], [T0 + HOLD_MS, true]]);
  for (const title of ["C", "D", "E"]) expect(await t.post({ title })).toBe(200);
  expect(await t.post({ title: "F" })).toBe(400);
  expect(await drain(s.db, () => T0 + HOLD_MS - 1, t.route, () => {})).toBe(0);
  s.db.close();
  s = { ...s, db: openHubDb(file) };
  t = triageHub(s);
  releaseHeld(s.db, T0 + 1, [held(s.db)[4]!.id]);
  expect(await drain(s.db, () => T0 + 1, t.route, () => {})).toBe(2);
  expect(bare(s.f.calls)).toEqual(["file gh-12 E | ---\nFrom gh-12", "comment gh-12 out-of-scope finding from this session, filed as a new ticket (not picked up automatically):\n- https://x/acme/web/issues/1 E"]);
  expect(await drain(s.db, () => T0 + HOLD_MS, t.route, () => {})).toBe(8);
  expect(s.f.calls.filter((c) => c.startsWith("file ")).length).toBe(5);
  s.db.close();
});

test("a finding is not held without a judge or on a tracker that cannot list recent issues", async () => {
  for (const judge of [false, true]) {
    const s = setup();
    const t = triageHub(s);
    if (judge) delete s.f.tr.listRecent;
    const api = hub(s.db, () => T0, [], () => {}, { route: t.route, judge: judge ? { agent: "claude", repos: ["acme/web"] } : undefined });
    const res = await api.fetch(new Request("http://hub/v1/tasks/T-1/artifacts", { method: "POST", headers: { authorization: `Bearer ${s.agent}`, "idempotency-key": "k" }, body: JSON.stringify({ attempt_id: s.hold.attemptId, fence: s.hold.fence, kind: "finding", body: { title: "A" } }) }));
    expect(res.status).toBe(200);
    expect(held(s.db).map((r) => [r.next_try_at, r.payload])).toEqual([[T0, JSON.stringify({ external_id: TICKET.externalId, title: "A", body: "" })]]);
  }
});

test("a settled batch files its new finding, comments its update once on the open issue, writes nothing for its skip, and posts one summary after its last row", async () => {
  const s = setup();
  const t = triageHub(s);
  for (const title of ["A", "B", "C", "D"]) expect(await t.post({ title, body: `about ${title}` })).toBe(200);
  const [a, b, c, d] = held(s.db);
  s.db.run("UPDATE outbox SET attempts = 1 WHERE id = ?", [d!.id]);
  tx(s.db, () => settle(s.db, T0 + 1, 99, [{ row: a!.id, action: "new" }, { row: b!.id, action: "update", externalId: "acme/web#5", url: "https://x/acme/web/issues/5" }, { row: c!.id, action: "skip", externalId: "acme/web#6", url: "https://x/acme/web/issues/6" }, { row: d!.id, action: "skip", externalId: "acme/web#6", url: "https://x/acme/web/issues/6" }]));
  expect(s.db.query("SELECT 1 FROM outbox WHERE idempotency_key = 'triage:T-99:summary'").get()).toBeNull();
  expect(await drain(s.db, () => T0 + 1, t.route, () => {})).toBe(3);
  expect(s.db.query<{ outcome: string | null }, []>("SELECT outcome FROM outbox WHERE op = 'file' ORDER BY id").all().map((r) => r.outcome)).toEqual(["sent", "triaged", "skipped", null]);
  expect(s.f.calls.map((c) => c.split("\n\ntender-hub")[0])).toEqual([
    "file gh-12 A | about A\n\n---\nFrom gh-12",
    "comment gh-5 Another agent session on gh-12 met this problem again:\n\nB\n\nabout B\n\n---\nFrom gh-12",
    "comment gh-12 out-of-scope findings from this session, checked against the repo's open and recently closed issues (none is picked up automatically):\n- filed https://x/acme/web/issues/1: A\n- added to https://x/acme/web/issues/5: B\n- already covered by https://x/acme/web/issues/6: C",
  ]);
  expect(s.f.calls[1]).toEndWith(`\n\n${hubMarker(1, `${b!.idempotency_key}:update`)}`);
  s.db.run("UPDATE outbox SET done_at = NULL, outcome = NULL, attempts = 1 WHERE idempotency_key = ?", [`${b!.idempotency_key}:update`]);
  await drain(s.db, () => T0 + 10 * BACKOFF, t.route, () => {});
  expect(s.f.calls.length).toBe(3);
});

test("a skip-only batch queues its summary at once; an update to a closed issue or to another repo's is dropped and logged, and its finding filed as new", async () => {
  const s = setup();
  const t = triageHub(s, ["gh-5"]);
  for (const title of ["A", "B", "C"]) expect(await t.post({ title })).toBe(200);
  const [a, b, c] = held(s.db);
  tx(s.db, () => settle(s.db, T0, 7, [{ row: a!.id, action: "skip", externalId: "acme/web#6", url: "https://x/acme/web/issues/6" }]));
  expect(s.db.query("SELECT 1 FROM outbox WHERE idempotency_key = 'triage:T-7:summary'").get()).not.toBeNull();
  tx(s.db, () => settle(s.db, T0, 8, [{ row: b!.id, action: "update", externalId: "acme/web#5", url: "https://x/acme/web/issues/5" }, { row: c!.id, action: "update", externalId: "acme/api#3", url: "https://x/acme/api/issues/3" }]));
  const logs: string[] = [];
  await drain(s.db, () => T0, t.route, (m) => logs.push(m));
  expect(logs).toEqual(["outbox 5 (T-1 update) dropped, its finding filed as new: github:acme/web#5 is closed", "outbox 6 (T-1 update) dropped, its finding filed as new: github:acme/api#3 is not an issue of T-1's repo acme/web"]);
  expect(s.f.calls.map((x) => x.split("\n\ntender-hub")[0])).toEqual([
    "comment gh-12 out-of-scope findings from this session, checked against the repo's open and recently closed issues (none is picked up automatically):\n- already covered by https://x/acme/web/issues/6: A",
    "file gh-12 B | ---\nFrom gh-12",
    "file gh-12 C | ---\nFrom gh-12",
    "comment gh-12 out-of-scope findings from this session, checked against the repo's open and recently closed issues (none is picked up automatically):\n- filed https://x/acme/web/issues/2: B\n- filed https://x/acme/web/issues/3: C",
  ]);
  expect(s.f.calls.filter((x) => /gh-5|acme\/api/.test(x.split(" ")[1]!))).toEqual([]);
});

test("a row settled into one batch is not taken by a second settle, so the first batch still gets its summary", async () => {
  const s = setup();
  const t = triageHub(s);
  expect(await t.post({ title: "A" })).toBe(200);
  const [a] = held(s.db);
  tx(s.db, () => settle(s.db, T0, 60, [{ row: a!.id, action: "new" }]));
  tx(s.db, () => settle(s.db, T0, 61, [{ row: a!.id, action: "skip", externalId: "acme/web#6", url: "https://x/acme/web/issues/6" }]));
  expect(JSON.parse(held(s.db)[0]!.payload).batch).toBe(60);
  await drain(s.db, () => T0, t.route, () => {});
  expect(s.db.query<{ idempotency_key: string }, []>("SELECT idempotency_key FROM outbox WHERE idempotency_key LIKE 'triage:%'").all().map((r) => r.idempotency_key)).toEqual(["triage:T-60:summary"]);
});

test("an update whose issue routes nowhere is dropped and logged, its finding filed as new; a batch's unsupported and unconfirmed finds are named in its summary", async () => {
  const s = setup();
  const t = triageHub(s);
  for (const title of ["A", "B"]) expect(await t.post({ title })).toBe(200);
  const [a, b] = held(s.db);
  tx(s.db, () => settle(s.db, T0, 7, [{ row: a!.id, action: "update", externalId: "other/repo#3", url: "https://x/other/repo/issues/3" }, { row: b!.id, action: "new" }]));
  delete (s.f.tr as Partial<typeof s.f.tr>).createTicket;
  const logs: string[] = [];
  await drain(s.db, () => T0, t.route, (m) => logs.push(m));
  expect(logs).toContain("outbox 3 (T-1 update) dropped, its finding filed as new: github:other/repo#3 is not an issue of T-1's repo acme/web");
  expect(bare(s.f.calls)).toEqual([`comment gh-12 ${TRIAGED}\n- not filed (unsupported): A\n- not filed (unsupported): B`]);

  const u = setup();
  const v = triageHub(u);
  expect(await v.post({ title: "C" })).toBe(200);
  tx(u.db, () => settle(u.db, T0, 8, [{ row: held(u.db)[0]!.id, action: "new" }]));
  delete (u.f.tr as Partial<typeof u.f.tr>).findMarker;
  const create = u.f.tr.createTicket!;
  u.f.tr.createTicket = async (...x) => {
    await create(...x);
    throw new Error("socket hang up");
  };
  await drain(u.db, () => T0, v.route, () => {});
  await drain(u.db, () => nextTry(u)(), v.route, () => {});
  expect(bare(u.f.calls).at(-1)).toBe(`comment gh-12 ${TRIAGED}\n- maybe filed (unconfirmed, check the tracker): C`);
});

test("a comment whose answer was lost is found on a tracker whose clock is behind the hub's", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  const since = s.f.tr.comments;
  s.f.tr.comments = async (t, from) => (await since(t, from)).filter((c) => Date.parse(c.createdAt) > from);
  s.f.tr.comment = async (_t, body) => {
    s.comments["gh-12"]!.push({ id: "c1", body, createdAt: new Date(T0 - 30 * 60_000).toISOString(), author: "tender" });
    throw new Error("socket hang up");
  };
  await drain(s.db, () => T0, s.route, () => {});
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect([s.comments["gh-12"]!.length, s.rows()[0]!.done_at]).toEqual([1, T0 + BACKOFF]);
});

test("a write that fails after its whole backoff has passed waits again from the failure, not from its start", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  let clock = T0;
  let sends = 0;
  s.f.tr.comment = async () => {
    sends++;
    clock += 120_000;
    throw new Error("no answer in 120 s");
  };
  expect(await drain(s.db, () => clock, s.route, () => {})).toBe(1);
  expect([sends, s.rows()[0]]).toEqual([1, expect.objectContaining({ attempts: 1, done_at: null, next_try_at: T0 + 120_000 + BACKOFF })]);
  clock += BACKOFF;
  expect(await drain(s.db, () => clock, s.route, () => {})).toBe(1);
  expect([sends, s.rows()[0]!.next_try_at]).toEqual([2, clock + 2 * BACKOFF]);
});

test("a write whose hub stopped during its send is not sent again before that send's own time limits and the backoff have passed", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  let sends = 0;
  s.f.tr.comment = () => (sends++, new Promise(() => {}));
  void drain(s.db, () => T0, s.route, () => {});
  await Bun.sleep(5);
  const plugin = 3 * 120_000;
  const gh = 8 * 65_000;
  const again = Math.max(plugin, gh) + BACKOFF;
  expect(s.rows()[0]!.next_try_at).toBeWithin(T0 + again, T0 + 15 * 60_000);
  expect(await drain(s.db, () => T0 + again - 1, s.route, () => {})).toBe(0);
  expect([sends, s.rows()[0]!.attempts]).toEqual([1, 1]);
});

test("a retry looks for its lost comment from an hour before the write was queued, not among a busy ticket's older ones", async () => {
  const s = setup();
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "comment", body: "hi" });
  const { comment, comments } = s.f.tr;
  s.f.tr.comment = async () => Promise.reject(new Error("refused"));
  const asked: number[] = [];
  s.f.tr.comments = async (t, from) => (asked.push(from!), comments(t, from));
  await drain(s.db, () => T0, s.route, () => {});
  s.f.tr.comment = comment;
  await drain(s.db, () => T0 + BACKOFF, s.route, () => {});
  expect([asked, s.rows()[0]!.done_at]).toEqual([[T0 - 3_600_000], T0 + BACKOFF]);
});

test("a comment names another task by its ticket as the tracker shows it, and by its own ID alone with no ticket", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const add = (system?: string, externalId?: string) => propose(db, T0, 1, { repo: "acme/web", title: `t ${externalId}`, refs: system ? [{ system, externalId: externalId!, kind: "ticket" }] : [] }).task.id;
  const [web, near, far, eng, none] = [add("github", "acme/web#1"), add("github", "acme/web#4"), add("github", "acme/webs#4"), add("linear", "ENG-7"), add()];
  expect([near, far, eng, none].map((id) => taskName(db, id, web))).toEqual(["#4 (T-2)", "acme/webs#4 (T-3)", "ENG-7 (T-4)", "T-5"]);
  expect([eng, none].map((on) => taskName(db, near, on))).toEqual(["acme/web#4 (T-2)", "acme/web#4 (T-2)"]);
});
