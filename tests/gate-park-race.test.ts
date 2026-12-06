import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { trackerWrite } from "../src/hub/outbox";
import { linkPr } from "../src/hub/intake";
import { cancel, claim, follow, park, propose, reopen, report } from "../src/hub/tasks";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = { number: 7, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [ok], labels: [] };
const t1: Ticket = { ...ticket(1), externalId: "acme/web#1", labels: [] };

const inReview = () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1, false);
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR });
  return db;
};
const files = { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) };
const cfg = () => config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "shadow" }] });
const route = (tr: ReturnType<typeof fakeTracker>["tr"]) => (system: string, id: string) => (system === "github" && id === "acme/web#1" ? { tracker: tr, ticket: t1 } : undefined);

test("a ticket parked after the gate read its labels gets no stale shadow verdict that round", async () => {
  const db = inReview();
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  // `tender runner open` adds the label while the gate awaits GitHub, after its first label read.
  let reads = 0;
  f.tr.parked = async () => reads++ > 0;
  const { io } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) }
    : a[1] === "api" && a[2] === "--paginate" ? files
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  await gate(db, () => T0, cfg(), io, route(f.tr));
  expect(f.calls).toEqual([]);
  expect(reads).toBeGreaterThan(1);
});

test("a ticket parked while the gate looks up a fresh head's patch-id gets no stale shadow verdict", async () => {
  const db = inReview();
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  let parked = false;
  f.tr.parked = async () => parked;
  const { io } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) }
    : a[1] === "api" && a[2] === "--paginate" ? files
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : a[0] === "bash" && a[2]!.includes("patch-id") ? ((parked = true), { out: `${"9".repeat(40)} ${"0".repeat(40)}\n` })
    : undefined);
  await gate(db, () => T0, cfg(), io, route(f.tr));
  expect([parked, f.calls]).toEqual([true, []]);
});

test("a task with no ticket paused between the gate's judgement and its merge is not merged", async () => {
  const db = inReview();
  db.run("DELETE FROM external_refs WHERE kind = 'ticket'");
  let fresh = 0;
  const cmds: string[] = [];
  const { io } = fakeIo((a) => {
    cmds.push(a.join(" "));
    // The view without `headRefName` is the fresh one autoMerge takes right before `gh pr merge`.
    if (a[1] === "pr" && a[2] === "view") return (!a.at(-1)!.includes("headRefName") && (fresh++, park(db, T0, 1, 1)), { out: JSON.stringify({ ...facts, headRefName: "agent/T-1" }) });
    return a[1] === "api" && a[2] === "--paginate" ? files : a[1] === "api" && a[2] === "graphql" ? { out: "[]" } : undefined;
  });
  await gate(db, () => T0, config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] }), io, () => undefined);
  expect([fresh, cmds.filter((c) => c.startsWith("gh pr merge"))]).toEqual([1, []]);
  expect(db.query<{ state: string }, []>("SELECT state FROM tasks").get()!.state).toBe("in_review");
});

// Records the pause flag as each `gh pr merge` starts; `park` parks the task on the next microtask.
const mergeWatch = (db: ReturnType<typeof memoryDb>, queue: boolean) => {
  db.run("DELETE FROM external_refs WHERE kind = 'ticket'");
  const seen: number[] = [];
  const { io } = fakeIo((a) => {
    if (a[1] === "pr" && a[2] === "merge") {
      seen.push(db.query<{ paused: number }, []>("SELECT paused FROM tasks WHERE id = 1").get()!.paused);
      if (queue && a.includes("--delete-branch")) return { code: 1, err: "X Cannot use `-d` or `--delete-branch` when merge queue enabled" };
    }
    if (a[1] === "pr" && a[2] === "view") return { out: JSON.stringify({ ...facts, headRefName: "agent/T-1" }) };
    return a[1] === "api" && a[2] === "--paginate" ? files : a[1] === "api" && a[2] === "graphql" ? { out: "[]" } : undefined;
  });
  const run = () => gate(db, () => T0, config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] }), io, () => undefined);
  return { seen, run, park: () => queueMicrotask(() => expect(() => park(db, T0, 1, 1)).toThrow("merge sent")) };
};

test("a park tried on the microtask after the gate's verifying step is refused, and the merge is dispatched unpaused", async () => {
  const db = inReview();
  const w = mergeWatch(db, false);
  const run = db.run.bind(db);
  db.run = ((sql: string, p?: unknown[]) => (sql.startsWith("UPDATE tasks SET state = ?") && p?.[0] === "verifying" && w.park(), run(sql, p as never))) as typeof db.run;
  await w.run();
  expect(w.seen).toEqual([0]);
});

test("a park tried on the microtask after the merge-queue retry's pause check is refused, and the retry is dispatched unpaused", async () => {
  const db = inReview();
  const w = mergeWatch(db, true);
  const query = db.query.bind(db);
  db.query = ((sql: string) => (w.seen.length === 1 && sql.includes("AND paused") && w.park(), query(sql))) as typeof db.query;
  await w.run();
  expect(w.seen).toEqual([0, 0]);
});

// A ticketless task in review whose GitHub the test steers: the PR's state, whether `gh pr merge` merges, queues or fails, and pending checks.
// With `tracker`, the task keeps its ticket until the gate routed it, so the test can step into the tracker's pause reads.
const merging = (tracker?: ReturnType<typeof fakeTracker>["tr"]) => {
  const db = inReview();
  if (!tracker) db.run("DELETE FROM external_refs WHERE kind = 'ticket'");
  const merges: string[] = [];
  const gh = { state: "OPEN", state8: "OPEN", merges: "now" as "now" | "queue" | "auto" | "fail", pending: false, onMerge: (_: string[]) => {}, hold: undefined as Promise<void> | undefined, unread: false, nullState: false };
  const { io, logs } = fakeIo((a) => {
    if (a[1] === "pr" && a[2] === "merge") {
      merges.push(a[3]!);
      if (gh.merges === "fail") return { code: 1, err: "X Pull request is not mergeable" };
      if (gh.merges === "queue" && a.includes("--delete-branch")) return { code: 1, err: "X Cannot use `-d` or `--delete-branch` when merge queue enabled" };
      if (gh.merges === "now") gh.state = "MERGED";
    }
    if (a[1] === "pr" && a[2] === "view" && gh.unread) return { code: 1, err: "HTTP 502" };
    if (a[1] === "pr" && a[2] === "view" && gh.nullState && a.at(-1) === "state") return { out: "null" };
    if (a[1] === "pr" && a[2] === "view" && a[3] === "8") return { out: JSON.stringify({ ...facts, number: 8, url: PR8, headRefName: "agent/T-1", state: gh.state8 }) };
    if (a[1] === "pr" && a[2] === "view") return { out: JSON.stringify({ ...facts, ...(gh.pending && { statusCheckRollup: [{ ...ok, status: "IN_PROGRESS", conclusion: null }] }), headRefName: tracker ? "agent/gh-1" : "agent/T-1", state: gh.state, mergedAt: gh.state === "MERGED" ? new Date(T0).toISOString() : null }) };
    return a[1] === "api" && a[2] === "--paginate" ? files : a[1] === "api" && a[2] === "graphql" ? { out: "[]" } : undefined;
  });
  const run = io.run;
  io.run = async (argv, ...rest) => {
    if (argv[1] === "pr" && argv[2] === "merge") gh.onMerge(argv), gh.hold && (await gh.hold);
    return run(argv, ...rest);
  };
  const round = (configured = true) => gate(db, () => T0, config({ repos: [{ name: configured ? "acme/web" : "acme/other", path: join(root, "src-web"), autoMerge: "all" }] }), io, tracker ? route(tracker) : () => undefined);
  const refusal = (f: () => unknown) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return (e as { code: string }).code;
    }
  };
  const parks = () => {
    const h = db.query<{ attempt_id: number; fence: number }, []>("SELECT attempt_id, fence FROM tasks WHERE id = 1").get()!;
    return [refusal(() => park(db, T0, 1, 1)), refusal(() => trackerWrite(db, T0, 1, { taskId: 1, attemptId: h.attempt_id, fence: h.fence, op: "park" }))];
  };
  const task = () => db.query<{ state: string; paused: number; merging: string | null }, []>("SELECT state, paused, merging FROM tasks WHERE id = 1").get();
  return { db, gh, round, parks, task, merges, logs };
};
const PR8 = "https://github.com/acme/web/pull/8";

test("a park while gh pr merge is outstanding is refused, by human or holder, and the task merges unpaused", async () => {
  const m = merging();
  let land = () => {};
  let sent = () => {};
  const dispatched = new Promise<void>((r) => (sent = r));
  m.gh.hold = new Promise((r) => (land = r));
  m.gh.onMerge = () => sent();
  const round = m.round();
  await dispatched;
  expect([m.task()!.merging, m.parks()]).toEqual([PR, ["merging", "merging"]]);
  land();
  await round;
  expect(m.task()).toEqual({ state: "done", paused: 0, merging: null });
});

test("a merge sent to the queue or as auto-merge refuses parks in every later round, through a re-dispatch's queue refusal, until it lands", async () => {
  for (const how of ["queue", "auto"] as const) {
    const m = merging();
    m.gh.merges = how;
    await m.round();
    expect([how, m.task()]).toEqual([how, { state: "verifying", paused: 0, merging: PR }]);
    const seen: string[][] = [];
    m.gh.onMerge = () => seen.push(m.parks());
    // Open, out of the queue, checks running again: what GitHub shows while an auto-merge waits.
    if (how === "auto") m.gh.pending = true;
    await m.round();
    seen.push(m.parks());
    expect([how, seen.flat().every((c) => c === "merging"), seen.length]).toEqual([how, true, how === "queue" ? 3 : 1]);
    m.gh.state = "MERGED";
    await m.round();
    expect([how, m.task()]).toEqual([how, { state: "done", paused: 0, merging: null }]);
  }
});

test("a failed merge keeps parks refused until the PR is seen closed; a cancel clears the marker too", async () => {
  const m = merging();
  m.gh.merges = "fail";
  await m.round();
  await m.round();
  expect([m.task()!.merging, m.parks()[0]]).toEqual([PR, "merging"]);
  m.gh.state = "CLOSED";
  await m.round();
  expect([m.task()!.merging, m.parks()[0]]).toEqual([null, "ok"]);
  const c = merging();
  c.gh.merges = "queue";
  await c.round();
  cancel(c.db, T0, 1, 1);
  expect(c.task()).toEqual({ state: "canceled", paused: 0, merging: null });
});

test("a task that goes failed clears its merge marker, as done and cancel do", async () => {
  const m = merging();
  m.db.run("UPDATE attempts SET session = 1");
  m.gh.merges = "queue";
  await m.round();
  linkPr(m.db, T0, 1, { repo: "acme/web", url: PR, state: "open", draft: true, branch: "agent/T-1" }, () => {});
  reopen(m.db, T0, 1, 1);
  const c = claim(m.db, T0, 1, 1);
  expect(m.task()!.merging).toBe(PR);
  report(m.db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "failed" });
  expect(m.task()).toEqual({ state: "failed", paused: 0, merging: null });
});

test("a failed read of the marked PR keeps the marker and parks refused", async () => {
  const m = merging();
  m.gh.merges = "queue";
  await m.round();
  m.gh.state = "CLOSED";
  m.gh.unread = true;
  await m.round();
  expect([m.task()!.merging, m.parks()[0], m.logs.some((l) => l.includes(`${PR} unread, so parks stay refused`))]).toEqual([PR, "merging", true]);
});

test("a marked PR whose state reads as null keeps the marker and parks refused, with no unread log", async () => {
  const m = merging();
  m.gh.merges = "queue";
  await m.round();
  m.gh.nullState = true;
  const before = m.logs.length;
  await m.round();
  expect([m.task()!.merging, m.parks()[0], m.logs.slice(before).filter((l) => l.includes("unread"))]).toEqual([PR, "merging", []]);
});

test("a merge sent for PR 7 keeps parks refused and blocks a merge of a later attempt's PR 8 until the gate reads PR 7 closed", async () => {
  const m = merging();
  m.db.run("UPDATE attempts SET session = 1");
  m.gh.merges = "queue";
  await m.round();
  linkPr(m.db, T0, 1, { repo: "acme/web", url: PR, state: "open", draft: true, branch: "agent/T-1" }, () => {});
  expect(m.task()).toEqual({ state: "blocked", paused: 0, merging: PR });
  reopen(m.db, T0, 1, 1);
  const c = claim(m.db, T0, 1, 1);
  report(m.db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR8 });
  m.gh.merges = "now";
  await m.round();
  expect([m.merges.includes("8"), m.task()!.merging, m.parks()]).toEqual([false, PR, ["merging", "merging"]]);
  m.gh.state8 = "CLOSED";
  linkPr(m.db, T0, 1, { repo: "acme/web", url: PR8, state: "closed", branch: "agent/T-1" }, () => {});
  await m.round();
  expect([m.task()!.merging, m.parks()[0]]).toEqual([PR, "merging"]);
  m.gh.state = "CLOSED";
  await m.round();
  expect([m.task()!.merging, m.parks()[0]]).toEqual([null, "ok"]);
});

test("intake alone never clears the marker; the gate's read of a closed PR does, and a merged PR no longer under review clears too", async () => {
  for (const end of ["CLOSED", "MERGED"]) {
    const m = merging();
    m.db.run("UPDATE attempts SET session = 1");
    m.gh.merges = "queue";
    await m.round();
    linkPr(m.db, T0, 1, { repo: "acme/web", url: PR, state: "open", draft: true, branch: "agent/T-1" }, () => {});
    linkPr(m.db, T0, 1, { repo: "acme/web", url: PR, state: end === "CLOSED" ? "closed" : "merged", branch: "agent/T-1" }, () => {});
    expect([end, m.task()!.merging]).toEqual([end, PR]);
    reopen(m.db, T0, 1, 1);
    m.gh.state = end;
    await m.round();
    expect([end, m.task(), m.parks()[0]]).toEqual([end, { state: "open", paused: 0, merging: null }, "ok"]);
  }
});

test("a merged PR still under review keeps its marker until the task is done", async () => {
  const m = merging();
  m.gh.merges = "queue";
  await m.round();
  m.gh.state = "MERGED";
  await m.round(false);
  expect([m.task(), m.parks()]).toEqual([{ state: "verifying", paused: 0, merging: PR }, ["merging", "merging"]]);
  await m.round();
  expect(m.task()).toEqual({ state: "done", paused: 0, merging: null });
});

test("both parks are refused inside the queue retry's tracker pause read, after gh refused -d", async () => {
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  const m = merging(f.tr);
  const view = f.tr.view;
  f.tr.view = async (t) => (m.db.run("DELETE FROM external_refs WHERE kind = 'ticket'"), view(t));
  m.gh.merges = "queue";
  let refused = false;
  const seen: string[][] = [];
  m.gh.onMerge = (a) => void (refused = a.includes("--delete-branch"));
  f.tr.parked = async () => (refused && seen.push(m.parks()), false);
  await m.round();
  expect(seen).toEqual([["merging", "merging"]]);
});

test("a tracker's cancel of a task clears its marker", async () => {
  const m = merging();
  m.db.run("UPDATE attempts SET session = 1");
  m.gh.merges = "queue";
  await m.round();
  linkPr(m.db, T0, 1, { repo: "acme/web", url: PR, state: "open", draft: true, branch: "agent/T-1" }, () => {});
  reopen(m.db, T0, 1, 1);
  expect([m.task()!.merging, follow(m.db, T0, 1, 1, "closed")]).toEqual([PR, true]);
  expect(m.task()).toEqual({ state: "canceled", paused: 0, merging: null });
});
