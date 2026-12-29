import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";
import { append, DB_FILE, events, memoryDb, openHubDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join, newAgent, ownerToken, type Scopes } from "../src/hub/auth";
import { linkPr } from "../src/hub/intake";
import { cancel, propose, reopen } from "../src/hub/tasks";
import { forward, NODE_DB } from "../src/node/client";
import { stats } from "../src/stats";
import { config, fakeIo, repoFiles, root, useTempRoot, nodeStore } from "./helpers";

useTempRoot();

// Sunday 23:00 UTC, an hour before ISO week 46.
const T0 = Date.UTC(2026, 10, 8, 23);
const MIN = 60_000;
const HOUR = 60 * MIN;
const PR = "https://github.com/acme/web/pull/1";

const setup = (db: Database = memoryDb()) => {
  let clock = T0;
  const owner = ownerToken(db, T0, "nejc");
  const worker = join(db, T0, newAgent(db, T0, "w1")).token;
  const other = join(db, T0, newAgent(db, T0, "w2")).token;
  const api = hub(db, () => clock);
  const send = async (token: string, method: string, url: string, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": crypto.randomUUID() }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
  };
  const post = async (token: string, url: string, body: object = {}) => JSON.parse((await send(token, "POST", url, body)).text);
  const claim = (id: string, token = worker) => post(token, `/v1/tasks/${id}/claim`);
  const hold = (c: { attempt_id: number; fence: number }) => ({ attempt_id: c.attempt_id, fence: c.fence });
  const done = (id: number) =>
    tx(db, () => {
      db.run("UPDATE tasks SET state = 'done', updated_at = ? WHERE id = ?", [clock, id]);
      append(db, { at: clock, actorId: null, kind: "task.done", subjectType: "task", subjectId: id, payload: { pr: PR } });
    });
  const lines = async (query = "", token = owner) => {
    const r = await send(token, "GET", `/v1/runs${query}`);
    expect([r.status, r.type]).toEqual([200, "application/x-ndjson"]);
    return r;
  };
  return { db, api, owner, worker, other, send, post, claim, hold, done, lines, step: (ms: number) => (clock += ms) };
};

const ticketed = (db: Database, n: number, repo = "acme/web") => propose(db, T0, 1, { repo, title: `Fix ${n}`, refs: [{ system: "github", externalId: `${repo}#${n}`, kind: "ticket" }] });

test("one JSON line per finished attempt, with every run-log field; a task still in review has none yet", async () => {
  const h = setup();
  for (const n of [1, 2, 3]) ticketed(h.db, n);
  ticketed(h.db, 4, "acme/api");

  const a = await h.claim("T-1");
  expect(await h.post(h.worker, "/v1/events", { kind: "start", repo: "acme/web", ticket: "gh-1", data: { agent: "claude", model: "claude-opus-5-5", source: "web" }, task: "T-1" })).toEqual({ ok: true });
  h.step(MIN);
  await h.post(h.worker, "/v1/tasks/T-1/report", { ...h.hold(a), outcome: "in_review", pr: PR });
  // The gate's rounds count; a token's `feedback-round` is stats telemetry alone.
  for (const round of [1, 2]) tx(h.db, () => append(h.db, { at: T0 + MIN, actorId: null, kind: "task.feedback", subjectType: "task", subjectId: 1, payload: { attempt_id: a.attempt_id, round } }));
  await h.post(h.worker, "/v1/events", { kind: "feedback-round", repo: "acme/web", ticket: "gh-1", task: "T-1" });
  await h.post(h.worker, "/v1/events", { kind: "park", repo: "acme/web", ticket: "gh-1", data: { why: "feedback rounds" }, task: "T-1" });
  await h.post(h.worker, "/v1/events", { kind: "handoff", repo: "acme/web", ticket: "gh-1", data: { tool: "claude" }, task: "T-1" });
  h.step(MIN);
  h.done(1);

  const b1 = await h.claim("T-2");
  await h.post(h.worker, "/v1/tasks/T-2/report", { ...h.hold(b1), outcome: "working" });
  await h.post(h.worker, "/v1/tasks/T-2/exited", h.hold(b1));
  const b2 = await h.claim("T-2");
  await h.post(h.worker, "/v1/tasks/T-2/report", { ...h.hold(b2), outcome: "failed" });

  const c = await h.claim("T-3");
  await h.post(h.worker, "/v1/tasks/T-3/report", { ...h.hold(c), outcome: "in_review", pr: "https://github.com/acme/web/pull/3" });

  const d = await h.claim("T-4");
  await h.post(h.worker, "/v1/tasks/T-4/release", { ...h.hold(d), reason: "no time" });
  // A give-back is no attempt: no line, and the next claim is attempt 1.
  const d2 = await h.claim("T-4");
  await h.post(h.worker, "/v1/tasks/T-4/report", { ...h.hold(d2), outcome: "working" });
  await h.post(h.worker, "/v1/tasks/T-4/exited", h.hold(d2));

  const r = await h.lines();
  expect(r.text.endsWith("\n")).toBe(true);
  const runs = r.text.trimEnd().split("\n").map((l) => JSON.parse(l));
  const at = (ms: number) => new Date(T0 + ms).toISOString().replace(".000", "");
  const base = { cli: null, model: null, tokens_in: null, tokens_out: null, cost_usd: null, rounds: 0, handoff: false, parked: false, merged: false, kind: "task" };
  expect(runs).toEqual([
    { ...base, task: "T-1", attempt_id: 1, external_ref: "github:acme/web#1", repo: "acme/web", attempts: 1, cli: "claude", model: "claude-opus-5-5", rounds: 2, end_reason: "completed", handoff: true, parked: true, merged: true, started_at: at(0), finished_at: at(2 * MIN) },
    { ...base, task: "T-2", attempt_id: 2, external_ref: "github:acme/web#2", repo: "acme/web", attempts: 1, end_reason: "session_dead", started_at: at(2 * MIN), finished_at: at(2 * MIN) },
    { ...base, task: "T-2", attempt_id: 3, external_ref: "github:acme/web#2", repo: "acme/web", attempts: 2, end_reason: "failed", started_at: at(2 * MIN), finished_at: at(2 * MIN) },
    { ...base, task: "T-4", attempt_id: 6, external_ref: "github:acme/api#4", repo: "acme/api", attempts: 1, end_reason: "session_dead", started_at: at(2 * MIN), finished_at: at(2 * MIN) },
  ]);
  expect(Object.keys(runs[0]).sort()).toEqual(["attempt_id", "attempts", "cli", "cost_usd", "end_reason", "external_ref", "finished_at", "handoff", "kind", "merged", "model", "parked", "repo", "rounds", "started_at", "task", "tokens_in", "tokens_out"]);

  cancel(h.db, h.step(MIN), 1, 3);
  const later = await h.lines(`?since=${new Date(T0 + 3 * MIN).toISOString()}`);
  expect(later.text.trimEnd().split("\n").map((l) => JSON.parse(l)).map((x) => [x.task, x.end_reason, x.merged])).toEqual([["T-3", "completed", false]]);
  expect((await h.lines(`?since=${T0 + 4 * MIN}`)).text).toBe("");

  const narrow = ownerToken(h.db, T0, "nejc");
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/api"], actions: ["runs:read"] } satisfies Scopes), authenticate(h.db, T0, narrow).tokenId]);
  expect((await h.lines("", narrow)).text.trimEnd().split("\n").map((l) => JSON.parse(l).task)).toEqual(["T-4"]);
  expect(JSON.parse((await h.send(h.owner, "GET", "/v1/runs?since=soon")).text).error).toBe("bad_request");

  h.step(30 * 86_400_000);
  expect((await h.lines()).text.trimEnd().split("\n").map((l) => JSON.parse(l).task)).toEqual(["T-3"]);
  expect((await h.lines("?since=0")).text.trimEnd().split("\n")).toHaveLength(5);
});

test("a jq one-liner counts merged and parked runs per week", async () => {
  const h = setup();
  for (const n of [1, 2, 3]) ticketed(h.db, n);
  const finish = async (id: number, park: "" | "tracker" | "node", merge: boolean) => {
    const c = await h.claim(`T-${id}`);
    if (park === "tracker") expect(await h.post(h.worker, `/v1/tasks/T-${id}/tracker`, { ...h.hold(c), op: "park" })).toHaveProperty("outbox_id");
    await h.post(h.worker, `/v1/tasks/T-${id}/report`, { ...h.hold(c), outcome: "in_review", pr: `https://github.com/acme/web/pull/${id}` });
    if (park === "node") await h.post(h.worker, "/v1/events", { kind: "park", repo: "acme/web", ticket: `gh-${id}`, task: `T-${id}` });
    if (merge) h.done(id);
    else cancel(h.db, h.step(0), 1, id);
  };
  await finish(1, "", true);
  await finish(2, "tracker", true);
  h.step(2 * HOUR);
  await finish(3, "node", false);
  const { text } = await h.lines();
  const jq = Bun.spawnSync(["jq", "-sc", 'group_by(.finished_at | fromdate | strftime("%G-W%V")) | map({week: (.[0].finished_at | fromdate | strftime("%G-W%V")), merged: map(select(.merged)) | length, parked: map(select(.parked)) | length})'], { stdin: Buffer.from(text) });
  expect(jq.stderr.toString()).toBe("");
  expect(JSON.parse(jq.stdout.toString())).toEqual([
    { week: "2026-W45", merged: 2, parked: 1 },
    { week: "2026-W46", merged: 0, parked: 1 },
  ]);
});

test("a holder's park of a task with no ticket marks its run parked; an owner's park does not", async () => {
  const h = setup();
  for (const n of [1, 2]) propose(h.db, T0, 1, { repo: "acme/web", title: `Native ${n}` });
  const a = await h.claim("T-1");
  expect(await h.post(h.worker, "/v1/tasks/T-1/tracker", { ...h.hold(a), op: "park" })).toEqual({ outbox_id: null });
  await h.post(h.worker, "/v1/tasks/T-1/report", { ...h.hold(a), outcome: "failed" });
  const b = await h.claim("T-2");
  await h.post(h.owner, "/v1/tasks/T-2/park");
  await h.post(h.worker, "/v1/tasks/T-2/report", { ...h.hold(b), outcome: "failed" });
  const { text } = await h.lines();
  expect(text.trimEnd().split("\n").map((l) => JSON.parse(l)).map((x) => [x.task, x.parked])).toEqual([["T-1", true], ["T-2", false]]);
});

test("a holder's park counts only on its own attempt, not on an earlier one still waiting in review", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Native" });
  const a = await h.claim("T-1");
  await h.post(h.worker, "/v1/tasks/T-1/report", { ...h.hold(a), outcome: "in_review", pr: PR });
  h.db.run("UPDATE attempts SET session = 1");
  linkPr(h.db, T0, 1, { repo: "acme/web", url: PR, state: "open", draft: true, branch: "agent/T-1" }, () => {});
  reopen(h.db, T0, 1, 1);
  const b = await h.claim("T-1");
  expect(await h.post(h.worker, "/v1/tasks/T-1/tracker", { ...h.hold(b), op: "park" })).toEqual({ outbox_id: null });
  cancel(h.db, h.step(MIN), 1, 1);
  const { text } = await h.lines();
  expect(text.trimEnd().split("\n").map((l) => JSON.parse(l)).map((x) => [x.attempts, x.parked])).toEqual([[1, false], [2, true]]);
});

test("a feedback round's attempts: the run it reopened ends at the feedback, unmerged, and only the last one is merged", async () => {
  const h = setup();
  ticketed(h.db, 1);
  const round = (n: number) =>
    tx(h.db, () => {
      h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = 'f' WHERE id = 1");
      append(h.db, { at: h.step(MIN), actorId: null, kind: "task.feedback", subjectType: "task", subjectId: 1, payload: { pr: PR, round: n } });
    });
  for (let n = 1; n <= 3; n++) {
    const c = await h.claim("T-1");
    h.step(MIN);
    await h.post(h.worker, "/v1/tasks/T-1/report", { ...h.hold(c), outcome: "in_review", pr: PR });
    if (n < 3) round(n);
  }
  h.step(MIN);
  h.done(1);
  const { text } = await h.lines();
  const at = (m: number) => new Date(T0 + m * MIN).toISOString().replace(".000", "");
  expect(text.trimEnd().split("\n").map((l) => JSON.parse(l)).map((x) => [x.attempts, x.rounds, x.merged, x.finished_at])).toEqual([
    [1, 1, false, at(2)],
    [2, 1, false, at(4)],
    [3, 0, true, at(6)],
  ]);
});

test("POST /v1/events checks its input and keeps the event where stats reads it", async () => {
  const h = setup();
  ticketed(h.db, 1);
  const bad = async (body: object) => JSON.parse((await h.send(h.worker, "POST", "/v1/events", body)).text).error;
  expect(await bad({ kind: "task.done", repo: "acme/web", ticket: "gh-1" })).toBe("bad_request");
  expect(await bad({ kind: "start", repo: "acme/web", ticket: "" })).toBe("bad_request");
  expect(await bad({ kind: "start", repo: "acme/web", ticket: "gh-1", data: [] })).toBe("bad_request");
  expect(await bad({ kind: "start", repo: "acme/web", ticket: "gh-1", data: { x: "y".repeat(5000) } })).toBe("bad_request");
  const narrow = ownerToken(h.db, T0, "nejc");
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/api"], actions: ["*"] }), authenticate(h.db, T0, narrow).tokenId]);
  expect(JSON.parse((await h.send(narrow, "POST", "/v1/events", { kind: "start", repo: "acme/web", ticket: "gh-1" })).text).error).toBe("scope_denied");
  // Not held by the sender: stored, but the attempt keeps no CLI from it.
  const a = await h.claim("T-1");
  await h.post(h.other, "/v1/events", { kind: "start", repo: "acme/web", ticket: "gh-1", data: { agent: "codex" }, task: "T-1" });
  for (const _ of [1, 2]) await h.post(h.worker, "/v1/events", { kind: "merged", repo: "acme/web", ticket: "gh-1", data: { pr: PR, auto: true }, once: PR });
  expect(h.db.query("SELECT host, repo, ticket, kind, data, once, subject_type, subject_id FROM events WHERE repo <> '' ORDER BY id").all()).toEqual([
    { host: "w2", repo: "acme/web", ticket: "gh-1", kind: "start", data: '{"agent":"codex"}', once: null, subject_type: null, subject_id: null },
    { host: "w1", repo: "acme/web", ticket: "gh-1", kind: "merged", data: `{"pr":"${PR}","auto":true}`, once: PR, subject_type: null, subject_id: null },
  ]);
  expect(h.db.query("SELECT cli FROM attempts WHERE id = ?").get(a.attempt_id)).toEqual({ cli: null });
  // Kept out of the feed: it is telemetry, not a task event.
  await h.post(h.worker, "/v1/events", { kind: "stall", repo: "acme/web", ticket: "gh-1", task: "T-1" });
  const feed = JSON.parse((await h.send(h.worker, "GET", "/v1/feed?after=0")).text);
  expect(feed.events.map((e: { kind: string }) => e.kind)).not.toContain("stall");
});

test("a node forwards its events to the hub with the task it holds, and stats on the hub host reads them", async () => {
  const file = path(root, "hub.db");
  const db = openHubDb(file);
  const h = setup(db);
  ticketed(db, 1);
  const node = { hub: "http://hub.test", tokenFile: path(root, "node.token") };
  writeFileSync(node.tokenFile, `${h.worker}\n`);
  const c = await h.claim("T-1");
  const ndb = nodeStore(path(root, NODE_DB));
  ndb.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-1', ?, ?, 'held', NULL, NULL)", [c.attempt_id, c.fence]);
  ndb.close();
  const logs: string[] = [];
  const event = forward({ fetch: (r: Request) => h.api.fetch(r) } as never, node, path(root, NODE_DB), (m) => logs.push(m));
  await event("start", "acme/web", "gh-1", { agent: "codex", model: "gpt-6" });
  for (const round of [1, 2, 3]) await event("feedback-round", "acme/web", "gh-1", { round });
  await event("feedback-round", "acme/web", "gh-9");
  expect(logs).toEqual([]);
  expect(db.query("SELECT cli, model FROM attempts WHERE id = ?").get(c.attempt_id)).toEqual({ cli: "codex", model: "gpt-6" });
  expect(db.query("SELECT ticket, subject_type, subject_id FROM events WHERE kind = 'feedback-round' ORDER BY id").all()).toEqual([
    ...[1, 2, 3].map(() => ({ ticket: "gh-1", subject_type: "run", subject_id: 1 })),
    { ticket: "gh-9", subject_type: null, subject_id: null },
  ]);
  await event("stall", "acme/web", "gh-1", { quietMinutes: 30 });
  // One sent under an earlier attempt that lands after the task's next claim is not that claim's stall.
  await h.post(h.worker, "/v1/events", { kind: "stall", repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: c.attempt_id + 1 });
  expect(db.query("SELECT subject_type FROM events WHERE kind = 'stall' ORDER BY id").all()).toEqual([{ subject_type: "run" }, { subject_type: null }]);
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind = 'alert.stall'").get()).toEqual({ n: 1 });

  const down = forward({ fetch: async () => new Response('{"error":"busy","message":"retry"}', { status: 503 }) } as never, node, path(root, NODE_DB), (m) => logs.push(m));
  await down("stall", "acme/web", "gh-1");
  expect(logs).toEqual(["event stall acme/web/gh-1 not sent: hub: busy: retry"]);

  repoFiles["config.yaml"] = "autoMerge: shadow\n";
  const now = Date.now();
  const merged = { number: 1, url: PR, state: "MERGED", headRefName: "agent/gh-1", headRefOid: "sha1", isCrossRepository: false, createdAt: new Date(now - 5 * 24 * HOUR).toISOString(), mergedAt: new Date(now - 4 * 24 * HOUR).toISOString(), body: "", files: [{ path: "a.md" }] };
  const { io } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([merged]) } : undefined));
  const cfg = config({ repos: [{ name: "acme/web", path: path(root, "src-web"), autoMerge: "all" }], hub: { listen: "127.0.0.1:7999", db: file } });
  db.run("UPDATE events SET at = ? WHERE kind = 'feedback-round'", [new Date(now - HOUR).toISOString()]);
  expect((await stats(cfg, io, { now })).repos[0]!.paths.map((p) => p.rounds)).toEqual([3]);
  db.close();
});

test("with a separate hub.db, this host's own events (intake's judge, a local run's) land in it, where stats and guardrails read", () => {
  const file = path(root, "hub.db");
  const cfg = config({ hub: { listen: "127.0.0.1:7999", db: file } });
  events(cfg, false, () => {})!("judge", "acme/web", "gh-1", { verdict: "ready" });
  const db = openHubDb(file);
  expect(db.query("SELECT kind, ticket FROM events WHERE repo = 'acme/web'").all()).toEqual([{ kind: "judge", ticket: "gh-1" }]);
  db.close();
  expect(existsSync(path(cfg.workspaceRoot, DB_FILE))).toBe(false);
});

test("schema=1 marks each line as the factory run-log format and changes nothing else", async () => {
  const h = setup();
  ticketed(h.db, 1);
  const c = await h.claim("T-1");
  await h.post(h.worker, "/v1/tasks/T-1/report", { ...h.hold(c), outcome: "in_review", pr: PR });
  h.step(MIN);
  h.done(1);
  const plain = JSON.parse((await h.lines()).text);
  const [line, ...rest] = (await h.lines("?schema=1")).text.trimEnd().split("\n").map((l) => JSON.parse(l));
  expect(rest).toEqual([]);
  expect(line).toEqual({ schema: 1, ...plain });
  expect(Object.keys(line)[0]).toBe("schema");
  expect(line.finished_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect([line.repo, line.merged, line.parked, line.cost_usd]).toEqual(["acme/web", true, false, null]);
  for (const q of ["?schema=2", "?schema="]) expect(JSON.parse((await h.send(h.owner, "GET", `/v1/runs${q}`)).text).error).toBe("bad_request");
});
