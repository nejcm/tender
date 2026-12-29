import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { answer, ask } from "../src/hub/asks";
import { HubError, join, newAgent, ownerToken } from "../src/hub/auth";
import { board } from "../src/hub/board";
import { plan } from "../src/hub/planner";
import { reportResult } from "../src/hub/intake-rules";
import { cancel, claim, exited, fence, follow, type Hold, NEEDS_MET, paced, pinned, propose, release, renew, reopen, report, reserve, standing, startup, sweep, type Task } from "../src/hub/tasks";
import { why } from "../src/hub/why";
import { INTAKE_KIND, PLANNER } from "../src/protocol";
import { gateRig, prView, useTempRoot } from "./helpers";
import { T0 } from "./lifecycle";

useTempRoot();

const PR = "https://github.com/acme/web/pull/7";
const REPO = "acme/web";

const setup = () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "host-a")).agentId;
  return { db, owner, agent };
};
type Rig = ReturnType<typeof setup>;
const row = (db: Database, id: number) => db.query<Task, [number]>("SELECT * FROM tasks WHERE id = ?").get(id)!;
const held = (db: Database, id: number): Hold => {
  const t = row(db, id);
  return { taskId: id, attemptId: t.attempt_id!, fence: t.fence };
};
const make = (r: Rig, o: object = {}) => propose(r.db, T0, 1, { repo: REPO, title: "Fix the login page", ...o }).task.id;
const taken = (r: Rig, o: object = {}) => {
  const id = make(r, o);
  claim(r.db, T0, r.agent, id);
  return id;
};
const then = (id: number, ...did: unknown[]) => (void did, id);
const working = (r: Rig, id = taken(r)) => then(id, report(r.db, T0, r.agent, { ...held(r.db, id), outcome: "working" }));
const reviewed = (r: Rig, id = working(r)) => then(id, report(r.db, T0, r.agent, { ...held(r.db, id), outcome: "in_review", pr: PR }));
const area = { paths: ["src/login/**"], mode: "exclusive" as const };
const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HubError) return e.code;
    throw e;
  }
};

/** Each block cause, reached through the hub's own calls. */
const BLOCKED: Record<string, (r: Rig) => number> = {
  awaiting_human: (r, id = working(r)) => then(id, ask(r.db, T0, r.agent, { ...held(r.db, id), question: "which?" })),
  scope: (r) => {
    claim(r.db, T0, r.agent, make(r, { title: "Holder" }), { area });
    const id = make(r);
    return then(id, refused(() => claim(r.db, T0, r.agent, id, { area })));
  },
  retries_exhausted: (r, id = working(r)) => {
    report(r.db, T0, r.agent, { ...held(r.db, id), outcome: "failed" });
    claim(r.db, T0, r.agent, id);
    return then(id, report(r.db, T0, r.agent, { ...held(r.db, id), outcome: "failed" }));
  },
  agent_model: (r, id = working(r)) => then(id, exited(r.db, T0, r.agent, held(r.db, id), undefined, false, { cause: "model" })),
  possible_duplicate: (r) => (make(r, { paths: ["src/**"] }), make(r, { paths: ["src/**"], untilReady: true })),
  pr_unmergeable: (r, id = reviewed(r)) => then(id, pinned(r.db, T0, id, PR, "closed unmerged")),
  tracker: (r, id = working(r)) => then(id, follow(r.db, T0, 1, id, "taken")),
};

const STATES: Record<string, (r: Rig) => number> = {
  open: make,
  claimed: taken,
  working,
  in_review: reviewed,
  verifying: (r, id = reviewed(r)) => then(id, r.db.run("UPDATE tasks SET state = 'verifying' WHERE id = ?", [id])),
  done: (r, id = reviewed(r)) => then(id, r.db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [id])),
  failed: (r, id = make(r)) => (claim(r.db, T0, 1, id), then(id, report(r.db, T0, 1, { ...held(r.db, id), outcome: "failed" }))),
  canceled: (r, id = working(r)) => then(id, cancel(r.db, T0, 1, id)),
  orphaned: (r, id = working(r)) => then(id, sweep(r.db, row(r.db, id).lease_expires_at!)),
  requeued: (r, id = working(r)) => then(id, exited(r.db, T0, r.agent, held(r.db, id))),
  ...Object.fromEntries(Object.entries(BLOCKED).map(([cause, arrange]) => [`blocked: ${cause}`, arrange])),
};

class Undo extends Error {}
/** What `fn` answers, or the hub's refusal; its writes are undone. */
function probe<T>(db: Database, fn: () => T): T | string {
  let out: T | string | undefined;
  try {
    db.transaction(() => {
      try {
        out = fn();
      } catch (e) {
        if (!(e instanceof HubError)) throw e;
        out = e.code;
      }
      throw new Undo();
    })();
  } catch (e) {
    if (!(e instanceof Undo)) throw e;
  }
  return out as T | string;
}

const LATE = T0 + 86_400_000;
/** Every call that can move a task, or answer its holder. */
const MOVES: Record<string, (r: Rig, id: number, h: Hold) => unknown> = {
  claim: (r, id) => claim(r.db, T0, r.agent, id),
  reserve: (r, id) => reserve(r.db, T0, 1, id),
  renew: (r, _, h) => renew(r.db, T0, r.agent, h),
  exited: (r, _, h) => exited(r.db, T0, r.agent, h),
  review: (r, _, h) => report(r.db, T0, r.agent, { ...h, outcome: "in_review", pr: PR }),
  release: (r, _, h) => release(r.db, T0, r.agent, { ...h, reason: "no" }),
  ask: (r, _, h) => ask(r.db, T0, r.agent, { ...h, question: "sure?" }),
  answer: (r) => answer(r.db, T0, 1, 1, "that one"),
  lateAnswer: (r) => answer(r.db, LATE, 1, 1, "that one"),
  reopen: (r, id) => reopen(r.db, T0, 1, id),
  cancel: (r, id) => cancel(r.db, T0, 1, id),
  taken: (r, id) => follow(r.db, T0, 1, id, "taken"),
  notReady: (r, id) => follow(r.db, T0, 1, id, "open"),
  ready: (r, id) => follow(r.db, T0, 1, id, "ready"),
  closed: (r, id) => follow(r.db, T0, 1, id, "closed"),
  pinFails: (r, id) => pinned(r.db, T0, id, PR, "converted to draft"),
  pinHolds: (r, id) => pinned(r.db, T0, id, PR),
  areaFreed: (r, id) => id !== 1 && cancel(r.db, T0, 1, 1),
  startup: (r) => startup(r.db, T0, r.agent, []),
  fence: (r) => fence(r.db, T0, r.agent),
  sweep: (r) => sweep(r.db, LATE),
};

/** The state each move leaves, with its refusal; a move that changes nothing is left out. */
const moves = (r: Rig, id: number) => {
  const h = held(r.db, id);
  const was = row(r.db, id).state;
  return Object.entries(MOVES).flatMap(([name, fn]) => {
    let now = "";
    const said = probe(r.db, () => (fn(r, id, h), (now = row(r.db, id).state), undefined));
    return said === "not_found" ? [] : said ? [`${name}!${said}`] : now === was ? [] : [`${name}>${now}`];
  }).join(" ");
};

async function reads(r: Rig, id: number) {
  const { db } = r;
  const t = row(db, id);
  const api = hub(db, () => T0, [], () => {});
  const listed = async (q: string) => {
    const res = await api.fetch(new Request(`http://hub/v1/tasks?${q}`, { headers: { authorization: `Bearer ${r.owner}` } }));
    return ((await res.json()) as { tasks: { id: string }[] }).tasks.some((x) => x.id === `T-${id}`);
  };
  const lists = [];
  for (const q of ["state=open", "state=orphaned", "state=blocked", "open=1", "held=1"]) if (await listed(q)) lists.push(q);
  const b = board(db, () => undefined, ["*"]);
  const s = t.attempt_id === null ? undefined : standing(db, T0, r.agent, held(db, id));
  const other = make(r, { title: "Something else entirely" });
  const w = why(db, T0, t, REPO, { viewer: 1, pace: {} });
  return {
    state: t.state,
    standing: s ? `${s.as}${"live" in s ? ` live=${s.live}` : ""}${"ended" in s ? ` ended=${s.ended}` : ""}` : "none",
    why: w.reasons.map((x) => (x.code === "stopped" || x.code === "scope_conflict" || x.code === "ask_open" ? `${x.code}: ${x.text}` : x.code)),
    lists: lists.join(" "),
    board: b.queued.some((x) => x.task === `T-${id}`) ? "queued" : b.finished.some((x) => x.task === `T-${id}`) ? "finished" : "off",
    paced: probe(db, () => paced(db, T0, row(db, other), { maxInReview: 1 })) === "backpressure",
    needsMet: db.query(`SELECT 1 WHERE ${NEEDS_MET(String(other))}`).get() !== null && (db.run("INSERT INTO task_needs VALUES (?, ?)", [other, id]), db.query(`SELECT 1 WHERE ${NEEDS_MET(String(other))}`).get() !== null),
  };
}

const TABLE: Record<string, { reads: Awaited<ReturnType<typeof reads>>; moves: string }> = {
  open: {
    reads: { state: "open", standing: "none", why: ["claimable"], lists: "state=open open=1", board: "queued", paced: false, needsMet: false },
    moves: "claim>claimed renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel>canceled taken>blocked notReady>blocked closed>canceled",
  },
  claimed: {
    reads: { state: "claimed", standing: "holder live=true", why: ["not_claimable", "claimed"], lists: "held=1", board: "off", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable exited>open review>in_review release>open ask>blocked reopen!not_blocked cancel>canceled taken>blocked closed>canceled startup>open sweep>requeued",
  },
  working: {
    reads: { state: "working", standing: "holder live=true", why: ["not_claimable", "working"], lists: "held=1", board: "off", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable exited>requeued review>in_review release!not_releasable ask>blocked reopen!not_blocked cancel>canceled taken>blocked closed>canceled startup>requeued fence>orphaned sweep>requeued",
  },
  in_review: {
    reads: { state: "in_review", standing: "review", why: ["not_claimable", "in_review"], lists: "", board: "off", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel>canceled pinFails>blocked",
  },
  verifying: {
    reads: { state: "verifying", standing: "review", why: ["not_claimable", "verifying"], lists: "", board: "off", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel>canceled pinFails>blocked",
  },
  done: {
    reads: { state: "done", standing: "stale", why: ["not_claimable", "done"], lists: "", board: "finished", paced: false, needsMet: true },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel!task_closed",
  },
  failed: {
    reads: { state: "failed", standing: "stale", why: ["not_claimable", "stopped: failed by nejc at 2026-11-01T00:00:00.000Z; it is closed for good; file a new task for it"], lists: "", board: "finished", paced: false, needsMet: true },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel!task_closed",
  },
  canceled: {
    reads: { state: "canceled", standing: "canceled", why: ["not_claimable", "stopped: canceled by nejc at 2026-11-01T00:00:00.000Z; it is closed for good; file a new task for it"], lists: "", board: "finished", paced: false, needsMet: true },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel!task_closed taken>blocked ready>open",
  },
  orphaned: {
    reads: { state: "orphaned", standing: "orphan ended=false", why: ["not_claimable", "orphaned"], lists: "state=orphaned held=1", board: "off", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew>working exited>requeued review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel>canceled taken>blocked closed>canceled startup>requeued sweep>requeued",
  },
  requeued: {
    reads: { state: "requeued", standing: "orphan ended=true", why: ["claimable"], lists: "state=open open=1", board: "queued", paced: false, needsMet: false },
    moves: "claim>claimed reserve!not_reservable renew!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen!not_blocked cancel>canceled taken>blocked closed>canceled",
  },
  "blocked: awaiting_human": {
    reads: { state: "blocked", standing: "holder live=true", why: ["not_claimable", "ask_open: waits on an answer to ask 1: which?; its owner answers with tender asks answer 1 <answer>"], lists: "state=blocked held=1", board: "queued", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable exited>requeued review>in_review release!not_releasable answer>working lateAnswer>orphaned reopen>open cancel>canceled closed>canceled startup>requeued fence>orphaned sweep>requeued",
  },
  "blocked: scope": {
    reads: { state: "blocked", standing: "none", why: ["not_claimable", "scope_conflict: blocked at 2026-11-01T00:00:00.000Z: its area overlaps one held by T-1; it opens again when that area is released"], lists: "state=blocked", board: "queued", paced: true, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled closed>canceled areaFreed>open startup>open sweep>open",
  },
  "blocked: retries_exhausted": {
    reads: { state: "blocked", standing: "stale", why: ["not_claimable", "stopped: blocked by hub at 2026-11-01T00:00:00.000Z: retries_exhausted (failed); reopen: tender task reopen T-1"], lists: "state=blocked", board: "queued", paced: false, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled closed>canceled",
  },
  "blocked: agent_model": {
    reads: { state: "blocked", standing: "stale", why: ["not_claimable", "stopped: blocked by hub at 2026-11-01T00:00:00.000Z: agent_model; reopen: tender task reopen T-1"], lists: "state=blocked", board: "queued", paced: false, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled closed>canceled",
  },
  "blocked: possible_duplicate": {
    reads: { state: "blocked", standing: "none", why: ["not_claimable", "stopped: blocked by hub at 2026-11-01T00:00:00.000Z: possible_duplicate of T-1; reopen: tender task reopen T-2"], lists: "state=blocked", board: "queued", paced: false, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled ready>open closed>canceled",
  },
  "blocked: pr_unmergeable": {
    reads: { state: "blocked", standing: "stale", why: ["not_claimable", "stopped: blocked by hub at 2026-11-01T00:00:00.000Z: pr_unmergeable closed unmerged; reopen: tender task reopen T-1"], lists: "state=blocked", board: "queued", paced: false, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled pinHolds>in_review",
  },
  "blocked: tracker": {
    reads: { state: "blocked", standing: "stale", why: ["not_claimable", "stopped: blocked by tracker at 2026-11-01T00:00:00.000Z: its ticket was seen taken; it reopens when its ticket is ready again"], lists: "state=blocked", board: "queued", paced: false, needsMet: false },
    moves: "claim!not_claimable reserve!not_reservable renew!fence_stale exited!fence_stale review!fence_stale release!fence_stale ask!fence_stale reopen>open cancel>canceled ready>open closed>canceled",
  },
};

test.each(Object.entries(STATES))("a task %s: what each reader says of it and where each move takes it", async (name, arrange) => {
  const r = setup();
  const id = arrange(r);
  const got = { moves: moves(r, id), reads: await reads(r, id) };
  expect(got).toEqual(TABLE[name]!);
});

const cause = (db: Database, id: number) => row(db, id).block_cause;

// A move that keeps a task blocked and leaves it another cause.
const STILL: Record<string, [string, string][]> = { awaiting_human: [["taken", "tracker"]] };

test.each(Object.entries(BLOCKED))("a task blocked by %s names it, and every move out of it clears it", (name, arrange) => {
  const r = setup();
  const id = arrange(r);
  expect([row(r.db, id).state, cause(r.db, id)]).toEqual(["blocked", name as Task["block_cause"]]);
  const h = held(r.db, id);
  for (const [move, fn] of Object.entries(MOVES)) {
    probe(r.db, () => {
      fn(r, id, h);
      const t = row(r.db, id);
      const want = STILL[name]?.find(([m]) => m === move)?.[1] ?? name;
      expect([move, t.state, t.block_cause]).toEqual([move, t.state, (t.state === "blocked" ? want : null) as Task["block_cause"]]);
    });
  }
});

test("a task new from its tracker, not ready, is blocked by it", () => {
  const r = setup();
  expect(cause(r.db, make(r, { untilReady: true }))).toBe("tracker");
});

test("an intake run that would block fails with no cause", () => {
  const r = setup();
  const id = make(r, { kind: INTAKE_KIND, body: "{}" });
  const c = claim(r.db, T0, r.agent, id, { intake: true });
  exited(r.db, T0, r.agent, { taskId: id, attemptId: c.attemptId, fence: c.fence }, undefined, false, { cause: "model" });
  expect(row(r.db, id)).toMatchObject({ state: "failed", block_cause: null });
});

test("an asking holder orphaned and back before its requeue is blocked by its question again", () => {
  const r = setup();
  const id = BLOCKED.awaiting_human!(r);
  const h = held(r.db, id);
  fence(r.db, T0, r.agent);
  expect(row(r.db, id)).toMatchObject({ state: "orphaned", block_cause: null });
  renew(r.db, T0, r.agent, h);
  expect(row(r.db, id)).toMatchObject({ state: "blocked", block_cause: "awaiting_human" });
});

test("an asking planner's plan and an asking intake run's verdict clear the cause", () => {
  const r = setup();
  const planner = taken(r, { kind: PLANNER });
  ask(r.db, T0, r.agent, { ...held(r.db, planner), question: "which?" });
  plan(r.db, T0, r.agent, { ...held(r.db, planner), plan: { children: [{ title: "First step" }] } });
  expect(row(r.db, planner)).toMatchObject({ state: "in_review", block_cause: null });
  const run = make(r, { title: "Judge", kind: INTAKE_KIND, body: JSON.stringify({ ask: {} }) });
  claim(r.db, T0, r.agent, run, { intake: true });
  ask(r.db, T0, r.agent, { ...held(r.db, run), question: "which?" });
  reportResult(r.db, T0, r.agent, { ...held(r.db, run), verdict: { verdict: "ok" } as never });
  expect(row(r.db, run)).toMatchObject({ state: "done", block_cause: null });
});

test("a developer session's claim blocked on its question reopens, reserved, once its lease lapses", () => {
  const r = setup();
  const id = make(r);
  claim(r.db, T0, r.agent, id, { session: true });
  ask(r.db, T0, r.agent, { ...held(r.db, id), question: "which?" });
  sweep(r.db, LATE);
  expect(row(r.db, id)).toMatchObject({ state: "open", block_cause: null, reserved_for: 1 });
});

test("the gate clears the cause of a review blocked on its PR when that PR merges or its ticket closes", async () => {
  for (const [end, state] of [["merged", "done"], ["closed", "canceled"]] as const) {
    const d = gateRig();
    d.gh.pr = prView({ state: "CLOSED" });
    await d.round();
    expect(row(d.db, 1)).toMatchObject({ state: "blocked", block_cause: "pr_unmergeable" });
    if (end === "merged") d.gh.pr = prView({ state: "MERGED", mergedAt: new Date(d.clock.now).toISOString() });
    else d.views[d.t.id] = { open: false };
    await d.round();
    expect(row(d.db, 1)).toMatchObject({ state, block_cause: null });
  }
});

test("the store refuses a blocked task without a cause, and a cause on any other", () => {
  const r = setup();
  const id = make(r);
  expect(() => r.db.run("UPDATE tasks SET state = 'blocked' WHERE id = ?", [id])).toThrow("CHECK constraint failed");
  expect(() => r.db.run("UPDATE tasks SET block_cause = 'scope' WHERE id = ?", [id])).toThrow("CHECK constraint failed");
  expect(() => r.db.run("UPDATE tasks SET state = 'blocked', block_cause = 'other' WHERE id = ?", [id])).toThrow("CHECK constraint failed");
});
