import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { type Grant, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import type { Route } from "../src/hub/outbox";
import { enroll, newPool, revokePool } from "../src/hub/pools";
import { serve } from "../src/hub/serve";
import { type Pace, propose, UNREAD } from "../src/hub/tasks";
import { type HubStatus, INTAKE_KIND, PLANNER } from "../src/protocol";
import { CLI_TIMEOUT, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;

const setup = (pace: Pace = {}) => {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const route: Route = (system, id) => (system === "github" ? { tracker: { ...fakeTracker({}).tr, blockers: async () => [] } as never, ticket: { ...ticket(12), externalId: id }, label: "needs-human" } : undefined);
  const api = hub(db, () => clock, [], () => {}, { pace: () => pace, route });
  let n = 0;
  const call = async (method: string, url: string, token = owner, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": `k${++n}` }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
  const task = (title: string, over: object = {}) => propose(db, clock, 1, { repo: "acme/web", title, ...over }).task.id;
  const ticketed = (title: string, labels: string[] | null, blocked: string | null = null) => {
    const id = task(title, { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
    db.run("UPDATE tasks SET labels = ?, blocked = ? WHERE id = ?", [labels && JSON.stringify(labels), blocked, id]);
    return id;
  };
  const pool = (name: string, g: Grant = {}, by = "nejc") => newPool(db, T0, name, by, { max: 5, ...g });
  const queue = async (token = owner) => (await call("GET", "/v1/status?queue=1", token)).body.queue as NonNullable<HubStatus["queue"]>;
  return { db, owner, call, task, ticketed, pool, queue, step: (ms: number) => (clock += ms) };
};

test("a pool with no instances reports the work it could take, without what is held or routed elsewhere", async () => {
  const h = setup();
  h.pool("pods");
  h.pool("bugs", { labels: ["Bug"] });
  h.task("One");
  h.task("Two", { labels: ["runner:PODS"] });
  const three = h.task("Three", { labels: ["bug"] });
  h.db.run("UPDATE tasks SET paused = 1 WHERE id = ?", [h.task("Paused")]);
  h.task("Elsewhere", { labels: ["runner:bugs"] });
  h.task("Needs one", { needs: [three] });
  h.db.run("UPDATE tasks SET reserved_for = 1 WHERE id = ?", [h.task("Reserved")]);
  expect(await h.queue()).toEqual({ repos: { "acme/web": { ready: 4, oldest_ready_ms: 0 } }, pools: { bugs: { unclaimed: 1, running: 0 }, pods: { unclaimed: 3, running: 0 } } });

  const capped = setup({ maxInReview: 0 });
  capped.pool("pods");
  capped.task("One");
  expect(await capped.queue()).toEqual({ repos: {}, pools: { pods: { unclaimed: 0, running: 0 } } });
});

type H = ReturnType<typeof setup>;
const held = async (h: H, id: number) => expect((await h.call("POST", `/v1/tasks/T-${id}/claim`, h.owner, {})).status).toBe(200);
// Each case returns the task it is about; `free`: whether a live instance of a pool with `scopes` may claim it.
const CASES: { name: string; free: boolean; scopes?: Grant; pace?: Pace; arrange: (h: H) => number | Promise<number> }[] = [
  { name: "plain", free: true, arrange: (h) => h.task("A") },
  { name: "another repo", free: false, scopes: { repos: ["acme/api"] }, arrange: (h) => h.task("A") },
  { name: "kind in scope", free: true, scopes: { kinds: ["code"] }, arrange: (h) => h.task("A", { kind: "code" }) },
  { name: "kind out of scope", free: false, scopes: { kinds: ["code"] }, arrange: (h) => h.task("A", { kind: "docs" }) },
  { name: "label in scope", free: true, scopes: { labels: ["Bug"] }, arrange: (h) => h.task("A", { labels: ["bUG"] }) },
  { name: "label out of scope", free: false, scopes: { labels: ["bug"] }, arrange: (h) => h.task("A") },
  { name: "routed to the pool", free: true, arrange: (h) => h.task("A", { labels: ["Runner: pods "] }) },
  { name: "routed to another", free: false, arrange: (h) => h.task("A", { labels: ["runner:box"] }) },
  { name: "routed to the instance's own name", free: false, arrange: (h) => h.task("A", { labels: ["runner:pod-a"] }) },
  { name: "routed through its parent", free: false, arrange: (h) => h.task("A", { parentId: h.task("P", { kind: PLANNER, labels: ["runner:box"] }) }) },
  { name: "paused", free: false, arrange: (h) => (h.db.run("UPDATE tasks SET paused = 1 WHERE id = ?", [h.task("A")]), 1) },
  { name: "need open", free: false, arrange: async (h) => {
    const need = h.task("Need");
    await held(h, need);
    return h.task("A", { needs: [need] });
  } },
  { name: "need done", free: true, arrange: (h) => {
    const need = h.task("Need");
    h.db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [need]);
    return h.task("A", { needs: [need] });
  } },
  { name: "ticket ready", free: true, arrange: (h) => h.ticketed("A", ["agent"]) },
  { name: "ticket blocked", free: false, arrange: (h) => h.ticketed("A", [], "blocked by #3") },
  { name: "ticket's blockers unread", free: false, arrange: (h) => h.ticketed("A", [], UNREAD) },
  { name: "ticket's labels unread", free: false, arrange: (h) => h.ticketed("A", null) },
  { name: "ticket held for a human", free: false, arrange: (h) => h.ticketed("A", ["needs-human"]) },
  { name: "reserved", free: false, arrange: (h) => (h.db.run("UPDATE tasks SET reserved_for = 1 WHERE id = ?", [h.task("A")]), 1) },
  { name: "planner", free: false, arrange: (h) => h.task("A", { kind: PLANNER }) },
  { name: "under the PR cap", free: true, pace: { maxInReview: 2 }, arrange: async (h) => (await held(h, h.task("Busy")), h.task("A")) },
  { name: "at the PR cap", free: false, pace: { maxInReview: 1 }, arrange: async (h) => (await held(h, h.task("Busy")), h.task("A")) },
  { name: "a feedback round at the PR cap", free: true, pace: { maxInReview: 1 }, arrange: async (h) => {
    await held(h, h.task("Busy"));
    const id = h.task("A");
    h.db.run("UPDATE tasks SET feedback = '[]' WHERE id = ?", [id]);
    return id;
  } },
  ...[true, false].map((free) => ({ name: `sibling started ${free ? "long ago" : "just now"}`, free, pace: { staggerMs: MIN }, arrange: async (h: H) => {
    const parentId = h.task("P", { kind: PLANNER });
    await held(h, h.task("Sibling", { parentId }));
    if (free) h.step(2 * MIN);
    return h.task("A", { parentId });
  } })),
];

test("queue, why and claim-next agree on whether a live runner may claim a task", async () => {
  for (const { name, free, scopes, pace, arrange } of CASES) {
    const h = setup(pace);
    const pod = enroll(h.db, T0, h.pool("pods", scopes), "pod-a").token;
    const id = await arrange(h);
    const q = (await h.queue()).pools.pods!.unclaimed;
    const w = (await h.call("GET", `/v1/why?ref=T-${id}`)).body as { reasons: { code: string }[]; runners: { name: string; reasons: unknown[] }[] };
    const may = w.reasons.some((r) => r.code === "claimable") && w.runners.find((r) => r.name === "pod-a")?.reasons.length === 0;
    const got = (await h.call("POST", "/v1/claim-next", pod, {})).body as { grants?: { task: { id: string } }[] };
    expect([name, q, may, got.grants?.[0]?.task.id]).toEqual([name, free ? 1 : 0, free, free ? `T-${id}` : undefined]);
  }
});

test("a feedback round at the PR cap opens the cap for no other task, whichever comes first", async () => {
  for (const round of [2, 3]) {
    const h = setup({ maxInReview: 1 });
    h.pool("pods");
    await held(h, h.task("Busy"));
    h.task("A");
    h.task("B");
    h.db.run("UPDATE tasks SET feedback = '[]' WHERE id = ?", [round]);
    expect(await h.queue()).toMatchObject({ repos: { "acme/web": { ready: 1 } }, pools: { pods: { unclaimed: 1 } } });
  }
});

test("running counts what a pool's instances hold, also while they wait on an answer, and intake runs count only there", async () => {
  const h = setup();
  const pod = enroll(h.db, T0, h.pool("pods"), "pod-a").token;
  h.task("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1" });
  expect(await h.queue()).toEqual({ repos: {}, pools: { pods: { unclaimed: 0, running: 0 } } });
  h.task("Work");
  const g = (await h.call("POST", "/v1/claim-next", pod, {})).body.grants[0];
  expect((await h.queue()).pools.pods).toEqual({ unclaimed: 0, running: 1 });
  expect((await h.call("POST", "/v1/asks", pod, { task: g.task.id, attempt_id: g.attempt_id, fence: g.fence, question: "Which way?" })).status).toBe(200);
  expect((await h.queue()).pools.pods).toEqual({ unclaimed: 0, running: 1 });
  expect((await h.call("POST", "/v1/claim-next", pod, { intake: true })).body.grants).toHaveLength(1);
  expect((await h.queue()).pools.pods).toEqual({ unclaimed: 0, running: 2 });
});

test("a task is ready since its last change or its last need closing, whichever is later", async () => {
  const h = setup();
  const need = h.task("Need");
  h.task("Waits", { needs: [need] });
  h.step(10 * MIN);
  h.db.run("UPDATE tasks SET state = 'done', updated_at = ? WHERE id = ?", [T0 + 10 * MIN, need]);
  h.step(5 * MIN);
  expect((await h.queue()).repos).toEqual({ "acme/web": { ready: 1, oldest_ready_ms: 5 * MIN } });
  h.step(-20 * MIN);
  expect((await h.queue()).repos["acme/web"]!.oldest_ready_ms).toBe(0);
});

test("a caller sees only its repos' work and only pools status would show it", async () => {
  const h = setup();
  ownerToken(h.db, T0, "ana");
  const web = redeem(h.db, T0, newAgent(h.db, T0, "webonly", "ana", { repos: ["acme/web"] })).token;
  const pod = enroll(h.db, T0, h.pool("shared"), "pod-a").token;
  h.pool("secret", { repos: ["acme/api"] });
  h.task("Web");
  h.task("Api", { repo: "acme/api" });
  h.task("Api too", { repo: "acme/api" });
  expect((await h.call("POST", "/v1/claim-next", pod, { repos: ["acme/api"] })).body.grants).toHaveLength(1);
  expect(await h.queue(web)).toEqual({ repos: { "acme/web": { ready: 1, oldest_ready_ms: 0 } }, pools: { shared: { unclaimed: 1, running: 0 } } });
  expect((await h.queue()).pools).toEqual({ secret: { unclaimed: 1, running: 0 }, shared: { unclaimed: 2, running: 1 } });
  revokePool(h.db, T0, "shared");
  expect((await h.queue()).pools).toEqual({ secret: { unclaimed: 1, running: 0 } });
});

test("only queue=1 asks for the queue", async () => {
  const h = setup();
  h.task("One");
  expect((await h.call("GET", "/v1/status")).body).not.toHaveProperty("queue");
  expect(await h.call("GET", "/v1/status?queue=yes")).toMatchObject({ status: 400, body: { message: "queue must be 1" } });
});

test("tender status asks for the queue, as text and as JSON", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    writeFileSync(join(root, "node.token"), ownerToken(db, Date.now(), "nejc"), { mode: 0o600 });
    writeFileSync(join(root, "tender.json"), JSON.stringify({ host: "laptop", dev: { hub: s.url.origin, token: "file:node.token" } }));
    propose(db, Date.now(), 1, { repo: "acme/web", title: "Waits" });
    const tender = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tender.ts"), ...args, "--config", join(root, "tender.json")], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "ignore" });
      return new Response(p.stdout).text();
    };
    expect(await tender("status")).toContain("queue acme/web  1 ready  oldest ");
    expect(JSON.parse(await tender("status", "--json")).hub.queue.repos["acme/web"].ready).toBe(1);
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);
