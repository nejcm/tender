import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";
import { parseTypes } from "../src/config/profile";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, HubError, join, newAgent, ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { plan } from "../src/hub/planner";
import { claim, claimNext, findTask, follow, propose } from "../src/hub/tasks";
import { PLANNER } from "../src/protocol";
import type { Ticket } from "../src/types";
import { config, FAKE_TOKEN, fakeIo, fast, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PLAN = { summary: "split the api work", children: [{ title: "Add the users endpoint", paths: ["src/api/**"] }, { title: "Add the users endpoint tests", paths: ["src/api/**"], needs: [0] }, { title: "Document the users endpoint", body: "docs only" }] };

const setup = (refs = false) => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const worker = join(db, T0, newAgent(db, T0, "worker")).token;
  const api = hub(db, () => T0);
  let n = 0;
  const call = async (url: string, body?: object, token = worker) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body && { "idempotency-key": `k${++n}` }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  propose(db, T0, 1, { repo: "acme/web", title: "Plan the users api", kind: PLANNER, paths: ["src/api/**"], ...(refs && { refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" as const }] }) });
  const state = (id: number) => findTask(db, `T-${id}`)!.state;
  const round = (route = () => undefined as { tracker: any; ticket: Ticket } | undefined) => gate(db, () => T0, config(), fakeIo().io, route);
  return { db, owner, call, state, round };
};

const planned = async (h: ReturnType<typeof setup>) => {
  const c = await h.call("/v1/tasks/T-1/claim", { paths: ["src/api/**"] });
  expect(c.status).toBe(200);
  const hold = { attempt_id: c.body.attempt_id, fence: c.body.fence };
  return { hold, r: await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", plan: PLAN }) };
};

test("a planner's report with N children proposes N tasks with needs and one plan artifact, and opens no PR", async () => {
  const h = setup();
  const { r } = await planned(h);
  expect(r).toEqual({ status: 200, body: { artifact_id: 1, children: ["T-2", "T-3", "T-4"] } });
  const parent = (await h.call("/v1/tasks/T-1")).body;
  expect(parent.task).toMatchObject({ state: "in_review", handoff_state: "plan_ready", lease_expires_at: null });
  expect(parent.refs).toEqual([]);
  const children = PLAN.children.map((c) => ({ needs: [], paths: [], ...c }));
  expect(parent.artifacts).toEqual([expect.objectContaining({ kind: "plan", attempt_id: 1, body: { ...PLAN, children, tasks: ["T-2", "T-3", "T-4"] } })]);
  const kids = h.db.query<{ id: number; parent_id: number; state: string; paths: string | null }, []>("SELECT id, parent_id, state, paths FROM tasks WHERE parent_id IS NOT NULL ORDER BY id").all();
  // Siblings and their parent share titles and paths by design, so none is a possible duplicate.
  expect(kids).toEqual([
    { id: 2, parent_id: 1, state: "open", paths: '["src/api/**"]' },
    { id: 3, parent_id: 1, state: "open", paths: '["src/api/**"]' },
    { id: 4, parent_id: 1, state: "open", paths: null },
  ]);
  expect(h.db.query("SELECT task_id, needs_task_id FROM task_needs").all()).toEqual([{ task_id: 3, needs_task_id: 2 }]);
  expect((await h.call("/v1/tasks/T-3")).body.task.parent_id).toBe("T-1");
  expect(h.db.query("SELECT end_reason FROM attempts WHERE task_id = 1").get()).toEqual({ end_reason: "completed" });
  expect(h.db.query("SELECT count(*) AS n FROM areas WHERE task_id = 1 AND released_at IS NULL").get()).toEqual({ n: 0 });
});

test("children with no open needs are claimable at once; a child whose need is not done is not", async () => {
  const h = setup();
  await planned(h);
  expect((await h.call("/v1/tasks/T-2/claim", { paths: ["src/api/**"] })).status).toBe(200);
  expect((await h.call("/v1/tasks/T-4/claim", {})).status).toBe(200);
  expect(await h.call("/v1/tasks/T-3/claim", {})).toMatchObject({ status: 409, body: { error: "needs_open" } });
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = 2");
  expect(claim(h.db, T0, 2, 3).fence).toBe(1);
});

test("a planner reports only its plan, a plan only a planner, and a child needs only earlier children", async () => {
  const h = setup();
  const c = await h.call("/v1/tasks/T-1/claim", {});
  const hold = { attempt_id: c.body.attempt_id, fence: c.body.fence };
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" })).toMatchObject({ status: 409, body: { error: "plan_expected" } });
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/7", plan: PLAN })).toMatchObject({ status: 400 });
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", plan: { children: [] } })).toMatchObject({ status: 400, body: { error: "bad_plan" } });
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", plan: { children: [{ title: "a", needs: [0] }] } })).toMatchObject({ status: 400, body: { error: "bad_plan" } });
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", plan: { children: [{ title: "a", paths: ["../x"] }] } })).toMatchObject({ status: 400, body: { error: "bad_request" } });
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "in_review", plan: { children: [{ title: "a" }, { title: "b".repeat(501) }] } })).toMatchObject({ status: 400, body: { error: "bad_task", message: expect.stringMatching(/^child 1: /) } });
  expect(h.db.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 1 });

  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const t = await h.call("/v1/tasks/T-2/claim", {});
  expect(await h.call("/v1/tasks/T-2/report", { attempt_id: t.body.attempt_id, fence: t.body.fence, outcome: "in_review", plan: PLAN })).toMatchObject({ status: 409, body: { error: "not_planner" } });
  expect(h.state(1)).toBe("claimed");
});

test("the parent is done only once every child is, and only the gate moves it there", async () => {
  const h = setup();
  const { hold } = await planned(h);
  expect(await h.call("/v1/tasks/T-1/report", { ...hold, outcome: "done" })).toMatchObject({ status: 400, body: { error: "bad_outcome" } });
  h.db.run("UPDATE tasks SET state = 'done' WHERE id IN (2, 3)");
  expect(await h.round()).toBe(0);
  expect(h.state(1)).toBe("in_review");
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = 4");
  expect(await h.round()).toBe(1);
  expect(h.state(1)).toBe("done");
  expect(h.db.query("SELECT actor_id, data FROM events WHERE kind = 'task.done'").all()).toEqual([{ actor_id: null, data: JSON.stringify({ reason: "every child is done" }) }]);
  expect(await h.round()).toBe(0);
});

test("a planner from a ticket is closed in the tracker through verifying, and stays verifying when that fails", async () => {
  const h = setup(true);
  await planned(h);
  h.db.run("UPDATE tasks SET state = 'done' WHERE parent_id = 1");
  const t1 = { ...ticket(1), externalId: "acme/web#1" };
  const f = fakeTracker({ inReview: [t1] });
  const done = f.tr.done;
  f.tr.done = async () => Promise.reject(new Error("tracker down"));
  const route = () => ({ tracker: f.tr, ticket: t1 });
  expect(await h.round(route)).toBe(1);
  expect(h.state(1)).toBe("verifying");
  f.tr.done = done;
  expect(await h.round(route)).toBe(1);
  expect(h.state(1)).toBe("done");
  expect(f.calls).toEqual(["done gh-1"]);
});

test("a planner's ticket in another repo, or with no configured tracker, is skipped and not closed", async () => {
  const h = setup(true);
  await planned(h);
  h.db.run("UPDATE tasks SET state = 'done' WHERE parent_id = 1");
  const t1 = { ...ticket(1), externalId: "acme/api#1", repo: "acme/api" };
  const f = fakeTracker({ inReview: [t1] });
  expect(await h.round(() => ({ tracker: f.tr, ticket: t1 }))).toBe(0);
  expect(await h.round()).toBe(0);
  expect(h.state(1)).toBe("in_review");
  expect(f.calls).toEqual([]);
});

test("closing a planner's ticket while it is in review cancels it, whatever its children's state", async () => {
  const h = setup(true);
  await planned(h);
  expect(follow(h.db, T0, 1, 1, "closed")).toBe(true);
  expect(h.state(1)).toBe("canceled");
  expect(h.state(2)).toBe("open");
});

test("a planner's in_review from a stale fence or another identity is refused as such, not as plan_expected", async () => {
  const h = setup();
  const c = await h.call("/v1/tasks/T-1/claim", {});
  const pr = { outcome: "in_review", pr: "https://github.com/acme/web/pull/7" };
  expect(await h.call("/v1/tasks/T-1/report", { attempt_id: c.body.attempt_id, fence: c.body.fence + 1, ...pr })).toMatchObject({ status: 409, body: { error: "fence_stale" } });
  const other = join(h.db, T0, newAgent(h.db, T0, "other")).token;
  expect(await h.call("/v1/tasks/T-1/report", { attempt_id: c.body.attempt_id, fence: c.body.fence, ...pr }, other)).toMatchObject({ status: 403, body: { error: "forbidden" } });
});

test("a plan's size limit counts the children's ids it is stored with", async () => {
  const h = setup();
  const c = await h.call("/v1/tasks/T-1/claim", {});
  const children = [{ title: "a" }, { title: "b" }];
  const pad = 16_000 - JSON.stringify({ summary: "", children }).length;
  const { claimed_by } = h.db.query<{ claimed_by: number }, []>("SELECT claimed_by FROM tasks WHERE id = 1").get()!;
  expect(() => plan(h.db, T0, claimed_by, { taskId: 1, attemptId: c.body.attempt_id, fence: c.body.fence, plan: { summary: "x".repeat(pad), children } })).toThrow("with its task ids");
  expect(h.db.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 1 });
  expect(h.state(1)).toBe("claimed");
});

test("a full plan is compared quickly with many open tasks, one too large is refused as quickly, and a child's repeated needs count once", async () => {
  const h = setup();
  const globs = (n: number, dir: string) => Array.from({ length: n }, (_, i) => `${dir}/${i}`);
  for (let t = 0; t < 100; t++) propose(h.db, T0, 1, { repo: "acme/web", title: `u${t}`, paths: globs(100, `t${t}`) });
  h.db.run("UPDATE tasks SET title = 'Fix it' WHERE id > 1");
  const c = await h.call("/v1/tasks/T-1/claim", {});
  const report = (n: number) => {
    const children = Array.from({ length: 50 }, (_, k) => ({ title: "Fix it", paths: globs(n, k === 49 ? "t99" : `${k}`), ...(k === 49 && { needs: Array(200_000).fill(0) }) }));
    return fast(() => h.call("/v1/tasks/T-1/report", { attempt_id: c.body.attempt_id, fence: c.body.fence, outcome: "in_review", plan: { children } }));
  };
  expect(await report(100)).toMatchObject({ status: 400, body: { error: "bad_plan" } });
  expect((await report(30)).status).toBe(200);
  const last = findTask(h.db, "T-151")!;
  expect([h.state(150), last.state]).toEqual(["open", "blocked"]);
  expect(h.db.query("SELECT json_extract(data, '$.duplicate_of') AS of FROM events WHERE kind = 'task.blocked'").all()).toEqual([{ of: "[101]" }]);
  expect(h.db.query("SELECT needs_task_id AS n FROM task_needs WHERE task_id = 151").all()).toEqual([{ n: 102 }]);
});

test("a plan over its size limit as sent is refused, however much redaction would shorten it", async () => {
  const h = setup();
  const c = await h.call("/v1/tasks/T-1/claim", {});
  const summary = `${FAKE_TOKEN} `.repeat(400);
  expect(summary.length).toBe(16_400);
  const r = await h.call("/v1/tasks/T-1/report", { attempt_id: c.body.attempt_id, fence: c.body.fence, outcome: "in_review", plan: { summary, children: [{ title: "x" }] } });
  expect([r.status, r.body.error]).toEqual([400, "bad_plan"]);
  expect(h.db.query("SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM artifacts) AS artifacts").get()).toEqual({ tasks: 1, artifacts: 0 });
  expect(h.state(1)).toBe("claimed");
});

test("a profile type with ends: tasks is a planner type, ending in tasks instead of a PR", () => {
  mkdirSync(path(root, "instructions"));
  writeFileSync(path(root, "instructions/plan.md"), "plan\n");
  const parse = (extra: string) => {
    const errs: string[] = [];
    const types = parseTypes(Bun.YAML.parse(`- { name: plan, match: { labels: [type:plan] }, instructions: instructions/plan.md${extra} }`), "types", root, (ok, m) => ok || errs.push(m));
    return errs.length ? errs : types[0]!.output;
  };
  expect(parse(", ends: tasks")).toBe("tasks");
  expect(parse("")).toBe("pr");
  expect(parse(", ends: pr")).toEqual(['types[0] (plan).ends: "tasks"']);
  expect(parse(", ends: tasks, output: pr")).toEqual(["types[0] (plan): ends: tasks replaces output: pr"]);
});

test("a planner's children start at least the stagger apart; other tasks and reserved children do not wait", () => {
  const db = memoryDb();
  const owner = createIdentity(db, T0, "human", "nejc");
  const agent = createIdentity(db, T0, "agent", "claude", owner);
  const at = (s: number) => T0 + s * 1000;
  const fanOut = (reservedFor?: number) => {
    const parent = propose(db, T0, owner, { repo: "acme/web", title: "Plan it", kind: PLANNER, reservedFor }).task.id;
    const c = claim(db, T0, reservedFor ?? agent, parent);
    return plan(db, T0, reservedFor ?? agent, { taskId: parent, attemptId: c.attemptId, fence: c.fence, plan: { children: [{ title: "Part one" }, { title: "Part two" }, { title: "Part three" }] } }).children;
  };
  const [a, b, c] = fanOut().map((t) => Number(t.slice(2)));
  const other = propose(db, T0, owner, { repo: "acme/web", title: "Unrelated" }).task.id;
  const pace = { staggerMs: 60_000 };
  const refused = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return e instanceof HubError ? e.code : e;
    }
  };
  claim(db, at(0), agent, a!, { pace });
  expect(refused(() => claim(db, at(59), agent, b!, { pace }))).toBe("staggered");
  expect(findTask(db, `T-${b}`)!.state).toBe("open");
  expect(claimNext(db, at(59), agent, { repos: ["*"], pace: () => pace })?.task.id).toBe(other);
  expect(claimNext(db, at(60), agent, { repos: ["*"], pace: () => pace })?.task.id).toBe(b!);
  expect(claimNext(db, at(119), agent, { repos: ["*"], pace: () => pace })).toBeUndefined();
  expect(claimNext(db, at(120), agent, { repos: ["*"], pace: () => pace })?.task.id).toBe(c!);
  const starts = db.query<{ started_at: number }, [number, number, number]>("SELECT started_at FROM attempts WHERE task_id IN (?, ?, ?) ORDER BY started_at").all(a!, b!, c!).map((r) => (r.started_at - T0) / 1000);
  expect(starts).toEqual([0, 60, 120]);
  const mine = fanOut(owner).map((t) => Number(t.slice(2)));
  for (const id of mine) claim(db, at(121), owner, id, { pace });
  expect(mine.map((id) => findTask(db, `T-${id}`)!.state)).toEqual(["claimed", "claimed", "claimed"]);
});

test("a planner whose ticket route throws is skipped with a log, and the gate round goes on", async () => {
  const h = setup(true);
  await planned(h);
  h.db.run("UPDATE tasks SET state = 'done' WHERE parent_id = 1");
  const { io, logs } = fakeIo();
  expect(await gate(h.db, () => T0, config(), io, () => { throw new Error("plugin ticket() failed"); })).toBe(0);
  expect(h.state(1)).toBe("in_review");
  expect(logs).toContain("gate T-1: skipped, its ticket github:acme/web#1 failed to route: plugin ticket() failed");
});
