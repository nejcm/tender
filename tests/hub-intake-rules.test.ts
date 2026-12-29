import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, issue, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { intake, reportResult } from "../src/hub/intake-rules";
import { runs } from "../src/hub/runs";
import { serve } from "../src/hub/serve";
import { claim, claimNext, findTask, LEASE, linkRef, ORPHAN_GRACE, propose, report, reserve, startup, sweep } from "../src/hub/tasks";
import { RENEW_MS } from "../src/node/worker";
import { INTAKE_CMD_MS } from "../src/session/intake";
import { jsonBytes, MAX_RESULT, MAX_STATE, MAX_VERDICT, parseCollect, parseResult } from "../src/intake-protocol";
import { answerOf } from "../src/judge";
import { INTAKE_KIND } from "../src/protocol";
import { config, FAKE_TOKEN, fakeIo, fakeTracker, repoFiles, root, setBaseSha, useTempRoot, refusal } from "./helpers";

useTempRoot();

const T0 = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;

test("a due rule yields exactly one open intake task, which waits for a runner however many slots pass", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  const cfg = config({ hub: { intake: { enabled: ["acme/web:errs"] } } });
  const { io, logs } = fakeIo();
  const spawned: string[][] = [];
  const run = io.run;
  io.run = (argv, ...rest) => (spawned.push(argv), run(argv, ...rest));
  const { tr } = fakeTracker({});
  const tasks = () => {
    const db = new Database(join(root, "tender.db"));
    try {
      return db.query<{ id: number; kind: string; state: string; title: string; body: string; dedupe_key: string }, []>("SELECT id, kind, state, title, body, dedupe_key FROM tasks").all();
    } finally {
      db.close();
    }
  };
  await intake(cfg, io, { now: T0, tracker: () => tr });
  const want = [{ id: 1, kind: INTAKE_KIND, state: "open", title: "intake acme/web:errs", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), dedupe_key: "intake:acme/web:errs@2026-01-01T00:00:00.000Z" }];
  expect(tasks()).toEqual(want);
  await intake(cfg, io, { now: T0 + 3 * HOUR, tracker: () => tr });
  await intake(cfg, io, { now: T0 + 3 * HOUR, only: "errs", tracker: () => tr });
  expect(tasks()).toEqual(want);
  expect(logs.filter((l) => l === "intake acme/web:errs: T-1 is open; the rule waits for a runner to finish it")).toHaveLength(2);
  expect(spawned.filter((a) => !["git", "gh"].includes(a[0]!))).toEqual([]);
});

test("the intake pass that schedules a run logs the task it made, once, however many passes overlap", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  const cfg = config({ hub: { intake: { enabled: ["acme/web:errs"] } } });
  const { io, logs } = fakeIo();
  const { tr } = fakeTracker({});
  await Promise.all([intake(cfg, io, { now: T0, only: "errs", tracker: () => tr }), intake(cfg, io, { now: T0, only: "errs", tracker: () => tr })]);
  await intake(cfg, io, { now: T0 + 3 * HOUR, tracker: () => tr });
  expect(logs.filter((l) => / scheduled T-/.test(l))).toEqual([expect.stringMatching(/^intake acme\/web:errs: scheduled T-1$/)]);
});

test("an intake task is never session work: listings, claim-next, claims, reservations, PR reports and session routes skip or refuse it", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  const api = hub(db, () => T0, []);
  let n = 0;
  const call = async (token: string, method: string, url: string, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": `k${++n}` }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
  const run = propose(db, T0, 1, { repo: "acme/web", title: "intake acme/web:errs", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  propose(db, T0, 1, { repo: "acme/web", title: "Fix it" });
  for (const q of ["claimable=1", "open=1"]) expect((await call(agent, "GET", `/v1/tasks?${q}`)).body.tasks.map((t: { id: string }) => t.id)).toEqual(["T-2"]);
  expect(refusal(() => claim(db, T0, 1, run))).toBe("409 intake_runner");
  expect(refusal(() => reserve(db, T0, 1, run))).toBe("409 not_reservable");
  expect((await call(owner, "POST", `/v1/tasks/T-${run}/claim`, {})).status).toBe(409);
  expect((await call(agent, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe("T-2");
  expect((await call(agent, "POST", "/v1/claim-next")).status).toBe(204);
  expect((await call(agent, "POST", "/v1/claim-next", { kinds: [INTAKE_KIND] })).status).toBe(204);
  expect((await call(agent, "POST", "/v1/claim-next", { intake: "yes" })).status).toBe(400);
  const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
  expect(g.task.id).toBe(`T-${run}`);
  const hold = { attempt_id: g.attempt_id, fence: g.fence };
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" })).body.error).toBe("result_expected");
  for (const [route, body] of [["artifacts", { kind: "finding", body: { title: "t" } }], ["github-token", {}], ["session-token", {}], ["tracker", { op: "park" }], ["refs", { system: "github", external_id: "acme/web#1" }]] as const)
    expect([route, (await call(agent, "POST", `/v1/tasks/T-${run}/${route}`, { ...(route !== "refs" && hold), ...body })).body.error]).toEqual([route, "forbidden"]);
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, outcome: "working", result: { findings: [], rechecks: [] } })).status).toBe(400);
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, result: { findings: [{ key: "a b", title: "t", body: "" }], rechecks: [] } })).status).toBe(400);
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, result: { error: "boom", rechecks: [] } })).status).toBe(200);
  expect(db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(run)!.state).toBe("done");
  expect(db.query<{ kind: string }, [number]>("SELECT kind FROM events WHERE subject_id = ? AND kind LIKE 'task.%' ORDER BY id DESC LIMIT 1").get(run)!.kind).toBe("task.result");
});

test("a runner's startup leaves its intake claims to the sweep, which takes them back only after any command of theirs ran out", () => {
  const db = memoryDb();
  const node = createIdentity(db, T0, "node", "box");
  const run = propose(db, T0, node, { repo: "acme/web", title: "intake", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  const token = issue(db, T0, node, { idle: 240 * HOUR, ttl: 240 * HOUR }).id;
  const c = claimNext(db, T0, node, { repos: ["*"], intake: true, tokenId: token })!;
  report(db, T0, node, { taskId: run, attemptId: c.attemptId, fence: c.fence, outcome: "working" });
  expect(startup(db, T0 + 1, node, [], token)).toEqual([]);
  const state = () => db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(run)!;
  expect(state().state).toBe("working");
  // The restarted runner keeps calling under the same token, which must not hold the old run's claim.
  for (let at = T0; at <= T0 + LEASE + ORPHAN_GRACE; at += RENEW_MS) db.run("UPDATE tokens SET last_used_at = ? WHERE id = ?", [at, token]), sweep(db, at);
  expect(state()).toEqual({ state: "requeued" });
  // A runner renewing on time is never closer than this to its claim's requeue, so a run stopped INTAKE_CMD_MS before it always outlasts a healthy lease.
  expect(INTAKE_CMD_MS).toBeLessThan(LEASE + ORPHAN_GRACE - 2 * RENEW_MS);
});

test("claimNext takes an intake task only when asked, and a result reports only on an intake task", () => {
  const db = memoryDb();
  const node = createIdentity(db, T0, "node", "box");
  const run = propose(db, T0, node, { repo: "acme/web", title: "intake", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  const work = propose(db, T0, node, { repo: "acme/web", title: "Fix it" }).task.id;
  expect(claimNext(db, T0, node, { repos: ["*"], kinds: [INTAKE_KIND] })).toBeUndefined();
  const w = claimNext(db, T0, node, { repos: ["*"] })!;
  expect(w.task.id).toBe(work);
  expect(refusal(() => reportResult(db, T0, node, { taskId: work, attemptId: w.attemptId, fence: w.fence, result: { findings: [], rechecks: [] } }))).toBe("409 not_intake");
  expect(claimNext(db, T0, node, { repos: ["*"], intake: true })!.task.id).toBe(run);
});

test("a judge task reports only a bounded verdict, alone; a typed timeout requeues it once as an agent fault, then it fails", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const ask = (n: number) => propose(db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "claude", model: "sonnet", prompt: "p", candidates: [] }), kind: INTAKE_KIND, dedupeKey: `intake:judge:x@${n}` }).task.id;
  const state = (id: number) => db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  let g: { task: { id: string }; attempt_id: number; fence: number };
  const take = async () => (g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0]);
  const report = async (body: object) => (await call(agent, "POST", `/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, ...body })).status;
  const slow = ask(1);
  await take();
  expect(await report({ result: { findings: [], rechecks: [] } })).toBe(400);
  expect(await report({ verdict: { reply: "x".repeat(MAX_VERDICT) } })).toBe(400);
  expect(await report({ outcome: "working", verdict: { reply: 1 } })).toBe(400);
  expect(await report({ verdict: { error: "" } })).toBe(400);
  expect(await report({ verdict: { error: "slow", timeout: true } })).toBe(200);
  expect(state(slow)).toBe("requeued");
  await take();
  expect(await report({ verdict: { error: "slow", timeout: true } })).toBe(200);
  expect(state(slow)).toBe("failed");
  expect(db.query<{ end_reason: string }, [number]>("SELECT end_reason FROM attempts WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(slow)!.end_reason).toBe("timed_out");
  const ok = ask(2);
  await take();
  expect((await call(agent, "POST", `/v1/tasks/T-${ok}/artifacts`, { attempt_id: g!.attempt_id, fence: g!.fence, kind: "verdict", body: { reply: 1 } })).status).toBe(403);
  expect(await report({ verdict: { reply: { worth: 1 } } })).toBe(200);
  expect(state(ok)).toBe("done");
  expect(answerOf(db, findTask(db, `T-${ok}`)!)).toEqual({ reply: { worth: 1 } });
  const run = propose(db, T0, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:acme/web:errs@x" }).task.id;
  await take();
  expect(await report({ verdict: { reply: 1 } })).toBe(400);
  expect(state(run)).toBe("claimed");
});

const agentToken = (db: Database, at: number) => (ownerToken(db, at, "nejc"), redeem(db, at, newAgent(db, at, "claude")).token);
const api = (db: Database, at = T0) => {
  const h = hub(db, () => at, []);
  let n = 0;
  return async (token: string, method: string, url: string, body?: object) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": `k${++n}` }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
};

test("a result's and a verdict's text is stored redacted, the rule's state kept as sent; a token-shaped key is refused without being echoed", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const AWS = "AKIAABCDEFGHIJKLMNOP";
  const run = propose(db, T0, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  db.run("INSERT INTO intake_runs (rule, ran_at, task_id) VALUES ('acme/web:errs', '', ?)", [run]);
  propose(db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "claude", model: "sonnet", prompt: "p", candidates: [] }), kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" }).task.id;
  const report = async (body: { result?: object; verdict?: object }) => {
    const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
    const send = (b: object) => call(agent, "POST", `/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, ...b });
    if (body.result) {
      const refused = await send({ result: { findings: [{ key: AWS, title: "t", body: "" }], rechecks: [] } });
      expect([refused.status, refused.body.message]).toEqual([400, "result.findings[0].key holds a token shape"]);
      const keyed = await send({ result: { findings: [{ key: "k0", title: "t", body: "", facts: { [FAKE_TOKEN]: 1 } }], rechecks: [] } });
      expect([keyed.status, keyed.body.message]).toEqual([400, "a key of result.findings[0].facts holds a token shape"]);
    }
    return (await send(body)).status;
  };
  expect(await report({ result: { findings: [{ key: "k1", title: `leak ${FAKE_TOKEN}`, body: `body ${FAKE_TOKEN}`, facts: { n: `x ${FAKE_TOKEN}` } }], state: AWS, rechecks: [] } })).toBe(200);
  expect(await report({ verdict: { reply: { worth: 1, fixable: 1, size: "s", duplicateOf: null, reason: `because ${FAKE_TOKEN}` } } })).toBe(200);
  const stored = ["artifacts", "events", "idempotency"].map((t) => JSON.stringify(db.query(`SELECT * FROM ${t}`).all())).join("\n");
  expect(stored).not.toContain(FAKE_TOKEN);
  expect(stored).toContain("because [redacted]");
  const result = JSON.parse(db.query<{ body: string }, []>("SELECT body FROM artifacts WHERE kind = 'result'").get()!.body);
  expect(result).toMatchObject({ findings: [{ key: "k1", title: "leak [redacted]", body: "body [redacted]", facts: { n: "x [redacted]" } }] });
  expect(db.query("SELECT next_state FROM intake_runs").get()).toEqual({ next_state: AWS });
});

test("a token split by a color code or control character, or joined to a word, is redacted in a result's and a verdict's errors, details and facts", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const [split, joined] = ["bad ghp_1234\x00567890abcdef1234567890abcdef1234", "foo\x1b[31mAKIA\x1b[0mIOSFODNN7EXAMPLE"];
  const report = async (body: object) => {
    const id = propose(db, T0, 1, { repo: "acme/web", title: "x", body: JSON.stringify("verdict" in body ? { ask: "verdict" } : { rule: "acme/web:errs", rechecks: [{ key: "r1" }, { key: "r2" }] }), kind: INTAKE_KIND, dedupeKey: crypto.randomUUID() }).task.id;
    const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
    const got = await call(agent, "POST", `/v1/tasks/T-${id}/report`, { attempt_id: g.attempt_id, fence: g.fence, ...body });
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    return JSON.parse(db.query<{ body: string }, []>("SELECT body FROM artifacts ORDER BY id DESC").get()!.body);
  };
  const rechecks = [{ key: "r1", state: "still", detail: split }, { key: "r2", error: joined }];
  const hidden = [{ key: "r1", state: "still", detail: "bad [redacted]" }, { key: "r2", error: "foo[redacted]" }];
  expect(await report({ result: { findings: [{ key: "k1", title: "t", body: "", facts: { a: split, b: joined } }], rechecks } })).toMatchObject({ findings: [{ facts: { a: "bad [redacted]", b: "foo[redacted]" } }], rechecks: hidden });
  expect(await report({ result: { error: split, rechecks } })).toEqual({ error: "bad [redacted]", rechecks: hidden });
  expect(await report({ verdict: { error: joined } })).toEqual({ error: "foo[redacted]" });
  // An operator rule's findings go to the tracker without passing the hub API.
  expect(parseCollect(JSON.stringify({ key: "k1", title: joined, body: split }))).toMatchObject([{ title: "foo\x1b[31m[redacted]", body: "bad [redacted]" }]);
});

test("a reported finding's happened is stored as toISOString writes it, and a malformed one refuses the report", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const run = propose(db, T0, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
  const report = (happened: unknown) => call(agent, "POST", `/v1/tasks/T-${run}/report`, { attempt_id: g.attempt_id, fence: g.fence, result: { findings: [{ key: "a", title: "t", body: "", happened }], rechecks: [] } });
  const bad = await report("2026-02-30T00:00:00Z");
  expect([bad.status, JSON.stringify(bad.body)]).toEqual([400, expect.stringContaining("result.findings[0].happened")]);
  expect((await report("2026-01-31T12:00:00Z")).status).toBe(200);
  const stored = db.query<{ body: string }, []>("SELECT body FROM artifacts WHERE kind = 'result'").get()!.body;
  expect(JSON.parse(stored).findings).toEqual([{ key: "a", title: "t", body: "", facts: {}, happened: "2026-01-31T12:00:00.000Z" }]);
});

test("a judge, guardrail or triage reply is checked before redaction: one over a cap stays unusable however much redaction would shorten it", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const pad = (n: number) => `${"a".repeat(n)} ${FAKE_TOKEN}`;
  const verdict = (reason: string) => ({ worth: 1, fixable: 1, size: "s", duplicateOf: null, reason });
  const proposal = (title: string) => ({ propose: true, kind: "lint", title, body: "b", reason: "r" });
  const triaged = (reason: string) => ({ decisions: [{ finding: 1, action: "skip", ref: "5", reason }] });
  const replies = [verdict(pad(250)), verdict(pad(270)), proposal(pad(70)), proposal(pad(90)), triaged(pad(250)), triaged(pad(270))];
  const stored = [];
  for (const [i, reply] of replies.entries()) {
    const id = propose(db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: (["verdict", "proposal", "triage"] as const)[i >> 1], agent: "claude", model: "sonnet", prompt: "p" }), kind: INTAKE_KIND, dedupeKey: `intake:judge:x@${i}` }).task.id;
    const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
    expect((await call(agent, "POST", `/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, verdict: { reply } })).status).toBe(200);
    stored.push(answerOf(db, findTask(db, `T-${id}`)!));
  }
  expect(stored).toEqual([{ reply: verdict(`${"a".repeat(250)} [redacted]`) }, { error: "reply: invalid", answered: true }, { reply: proposal(`${"a".repeat(70)} [redacted]`) }, { error: "reply: invalid", answered: true }, { reply: triaged(`${"a".repeat(250)} [redacted]`) }, { error: "reply: invalid", answered: true }]);
  expect(JSON.stringify(db.query("SELECT * FROM artifacts").all())).not.toContain(FAKE_TOKEN);
});

test("intake runs and the intake: key namespace are the scheduler's: the propose API refuses both", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  expect((await call(agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", kind: INTAKE_KIND })).body.error).toBe("scope_denied");
  expect((await call(agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", dedupe_key: "intake:acme/web:errs@2026-01-01T00:00:00.000Z" })).body.error).toBe("scope_denied");
  expect((await call(agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", dedupe_key: "mine" })).status).toBe(200);
});

test("an intake run takes no direct claim, no area and no PR, and its result answers exactly the rechecks it asked", async () => {
  const db = memoryDb();
  const agent = agentToken(db, T0);
  const call = api(db);
  const body = JSON.stringify({ rule: "acme/web:errs", rechecks: [{ key: "a", done_at: "2026-01-01T00:00:00.000Z" }] });
  const run = propose(db, T0, 1, { repo: "acme/web", title: "intake", body, kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/claim`, {})).body.error).toBe("intake_runner");
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/claim`, { paths: ["src/"], mode: "exclusive" })).body.error).toBe("intake_runner");
  const node = createIdentity(db, T0, "node", "box");
  expect(refusal(() => claim(db, T0, node, run, { area: { paths: ["src/"], mode: "exclusive" }, intake: true }))).toBe("409 intake_runner");
  const g = (await call(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
  const hold = { attempt_id: g.attempt_id, fence: g.fence };
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, outcome: "working", pr: "https://github.com/acme/web/pull/1" })).body.error).toBe("result_expected");
  expect((await call(agent, "POST", `/v1/tasks/T-${run}/refs`, { system: "pr", external_id: "https://github.com/acme/web/pull/2", kind: "pr" })).body.error).toBe("forbidden");
  const report = (result: object) => call(agent, "POST", `/v1/tasks/T-${run}/report`, { ...hold, result });
  expect((await report({ findings: [], rechecks: [] })).body.error).toBe("bad_result");
  expect((await report({ findings: [], rechecks: [{ key: "a", state: "gone" }, { key: "b", state: "gone" }] })).body.error).toBe("bad_result");
  expect((await report({ findings: [], rechecks: [{ key: "a", state: "gone", extra: 1 }] })).status).toBe(400);
  expect((await report({ error: "boom", rechecks: [] })).status).toBe(200);
});

test("a rule's state follows it from one runner's accepted result to the next run's claim on another", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  const cfg = config({ hub: { intake: { enabled: ["acme/web:errs"] } } });
  const { io } = fakeIo();
  const { tr } = fakeTracker({});
  await intake(cfg, io, { now: T0, tracker: () => tr });
  const db = new Database(join(root, "tender.db"));
  const [a, b] = [createIdentity(db, T0, "node", "a"), createIdentity(db, T0, "node", "b")];
  const first = claimNext(db, T0, a, { repos: ["*"], intake: true })!;
  reportResult(db, T0, a, { taskId: first.task.id, attemptId: first.attemptId, fence: first.fence, result: { findings: [], state: "c3RhdGU=", rechecks: [] } });
  db.close();
  await intake(cfg, io, { now: T0 + HOUR, tracker: () => tr });
  const store = new Database(join(root, "tender.db"));
  const agent = agentToken(store, T0 + HOUR);
  const g = (await api(store, T0 + HOUR)(agent, "POST", "/v1/claim-next", { intake: true })).body.grants[0];
  expect([g.task.id, g.state]).toEqual(["T-2", "c3RhdGU="]);
  expect(b).toBeGreaterThan(a);
  store.close();
});

test("a rule's state is never in its task's result, and advances only with a result that files: not on a discarded, failed or retired run", async () => {
  const yaml = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  repoFiles["config.yaml"] = yaml;
  const cfg = config({ hub: { intake: { enabled: ["acme/web:errs"] } } });
  const { io } = fakeIo();
  const { tr } = fakeTracker({});
  const file = join(root, "tender.db");
  const runner = (at: number, result: object) => {
    const db = new Database(file);
    try {
      const node = createIdentity(db, at, "node", `n${at}`);
      const c = claimNext(db, at, node, { repos: ["*"], intake: true })!;
      reportResult(db, at, node, { taskId: c.task.id, attemptId: c.attemptId, fence: c.fence, result: result as any });
      return c.task.id;
    } finally {
      db.close();
    }
  };
  const read = async (at: number, f: (db: Database, owner: string) => Promise<unknown>) => {
    const db = new Database(file);
    try {
      return await f(db, ownerToken(db, at, `o${at}`));
    } finally {
      db.close();
    }
  };
  const ruleState = () => read(0, async (db) => db.query("SELECT state, next_state FROM intake_runs").get());
  await intake(cfg, io, { now: T0, tracker: () => tr });
  const first = runner(T0, { findings: [], state: "c3RhdGU=", rechecks: [] });
  const seen = await read(T0, async (db, owner) => JSON.stringify([(await api(db, T0)(owner, "GET", `/v1/tasks/T-${first}`)).body, (await api(db, T0)(owner, "GET", "/v1/feed")).body]));
  expect(seen).toContain('"artifacts"');
  expect(seen).not.toContain("c3RhdGU=");
  expect(await ruleState()).toEqual({ state: null, next_state: "c3RhdGU=" });
  await intake(cfg, io, { now: T0 + HOUR, tracker: () => tr });
  expect(await ruleState()).toEqual({ state: "c3RhdGU=", next_state: null });
  // Discarded at filing: the ready label became one of the rule's labels.
  runner(T0 + HOUR, { findings: [], state: "bmV4dA==", rechecks: [] });
  repoFiles["config.yaml"] = yaml + "    labels: [agent]\n";
  setBaseSha("d".repeat(40));
  await intake(cfg, io, { now: T0 + 2 * HOUR, tracker: () => tr });
  expect(await ruleState()).toEqual({ state: "c3RhdGU=", next_state: null });
  repoFiles["config.yaml"] = yaml;
  setBaseSha("e".repeat(40));
  await intake(cfg, io, { now: T0 + 3 * HOUR, tracker: () => tr });
  runner(T0 + 3 * HOUR, { error: "boom", rechecks: [] });
  await intake(cfg, io, { now: T0 + 4 * HOUR, tracker: () => tr });
  expect(await ruleState()).toEqual({ state: "c3RhdGU=", next_state: null });
  // Retired: done but never filed once the rule leaves tender.json.
  runner(T0 + 4 * HOUR, { findings: [], state: "bmV4dA==", rechecks: [] });
  await intake(config({ hub: { intake: { enabled: [] } } }), io, { now: T0 + 5 * HOUR, tracker: () => tr });
  expect(await ruleState()).toEqual({ state: "c3RhdGU=", next_state: null });
});

test("a state over MAX_STATE, or not canonical base64, is no result", () => {
  const big = Buffer.alloc(MAX_STATE + 1).toString("base64");
  for (const state of [big, "A", "AB=", "c3RhdGU"]) expect(() => parseResult({ findings: [], state, rechecks: [] })).toThrow("result.state");
  expect(parseResult({ findings: [], state: Buffer.alloc(MAX_STATE).toString("base64"), rechecks: [] })).toMatchObject({ findings: [] });
});

test("PR backpressure holds back only the kinds that go to review, never an intake run", () => {
  const db = memoryDb();
  const node = createIdentity(db, T0, "node", "box");
  const review = propose(db, T0, node, { repo: "acme/web", title: "In review" }).task.id;
  const c = claimNext(db, T0, node, { repos: ["*"] })!;
  linkRef(db, T0, node, review, { system: "pr", externalId: "https://github.com/acme/web/pull/1", kind: "pr" });
  db.run("UPDATE tasks SET state = 'in_review' WHERE id = ?", [c.task.id]);
  propose(db, T0, node, { repo: "acme/web", title: "Waiting" });
  const run = propose(db, T0, node, { repo: "acme/web", title: "intake", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  expect(claimNext(db, T0, node, { repos: ["*"], intake: true, pace: () => ({ maxInReview: 1 }) })!.task.id).toBe(run);
});

test("a result of MAX_RESULT bytes reports through the real listener; one byte more is refused by validation, not by the body cap", async () => {
  const db = memoryDb();
  const now = Date.now();
  const agent = agentToken(db, now);
  propose(db, now, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:x" });
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    let n = 0;
    const post = async (url: string, body: object) => {
      const res = await fetch(`${s.url.origin}${url}`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "idempotency-key": `loop${++n}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
    };
    const g = (await post("/v1/claim-next", { intake: true })).body.grants[0];
    const sized = (bytes: number) => {
      const r = { findings: [{ key: "a", title: "t", body: "", facts: {} }], rechecks: [] };
      r.findings[0]!.body = "é".repeat(Math.floor((bytes - jsonBytes(r)) / 2)) + "x".repeat((bytes - jsonBytes(r)) % 2);
      return r;
    };
    expect(jsonBytes(sized(MAX_RESULT + 1))).toBe(MAX_RESULT + 1);
    expect((await post(`/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, result: sized(MAX_RESULT + 1) })).status).toBe(400);
    expect(jsonBytes(sized(MAX_RESULT))).toBe(MAX_RESULT);
    expect((await post(`/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, result: sized(MAX_RESULT) })).status).toBe(200);
  } finally {
    await s.stop();
  }
});

test("claim-next counts no intake grant against a repo's limits, and a limit of 0 still lets that repo's intake work through", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  const api = hub(db, () => T0, []);
  const next = async (body: object) => {
    const res = await api.fetch(new Request("http://hub/v1/claim-next", { method: "POST", headers: { authorization: `Bearer ${agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return res.status === 200 ? ((await res.json()) as { grants: { task: { id: string } }[] }).grants.map((g) => g.task.id) : res.status;
  };
  const run = (key: string) => propose(db, T0, 1, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: key, priority: 1 }).task.id;
  const first = run("intake:a");
  const work = propose(db, T0, 1, { repo: "acme/web", title: "Fix it", priority: 2 }).task.id;
  expect(await next({ max: 3, repos: ["acme/web"], limits: { "acme/web": 1 }, intake: true })).toEqual([`T-${first}`, `T-${work}`]);
  const second = run("intake:b");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix more" });
  expect(await next({ max: 3, repos: ["acme/web"], limits: { "acme/web": 0 }, intake: true })).toEqual([`T-${second}`]);
  expect(await next({ max: 3, repos: ["acme/web"], limits: { "acme/web": -1 } })).toBe(400);
});

test("an intake attempt that times out, or fails for it, is no run in /v1/runs", () => {
  const db = memoryDb();
  const node = createIdentity(db, T0, "node", "box");
  const run = propose(db, T0, node, { repo: "acme/web", title: "intake", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }), kind: INTAKE_KIND, dedupeKey: "intake:x" }).task.id;
  const timeout = () => {
    const c = claimNext(db, T0, node, { repos: ["*"], intake: true })!;
    reportResult(db, T0, node, { taskId: run, attemptId: c.attemptId, fence: c.fence, result: { error: "slow", timeout: true, rechecks: [] } });
  };
  timeout();
  timeout();
  expect(db.query<{ end_reason: string }, []>("SELECT end_reason FROM attempts").all().map((a) => a.end_reason)).toEqual(["timed_out", "timed_out"]);
  expect(runs(db, 0, ["*"])).toEqual([]);
});
