import { expect, test } from "bun:test";
import { join as path } from "node:path";
import { append, openHubDb, recorder, tx } from "../src/db";
import { candidates } from "../src/guardrail";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { runs } from "../src/hub/runs";
import { propose } from "../src/hub/tasks";
import { judgeRule } from "../src/judge";
import { forward, NODE_DB } from "../src/node/client";
import type { IntakeRule, Session, Tracker } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { config, fakeIo, fakeTracker, gh, root, useTempRoot, nodeStore } from "./helpers";

useTempRoot();

const PR = "https://github.com/acme/web/pull/1";
const ID = "acme/web:errs";
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const setup = () => {
  const file = path(root, "hub.db");
  const db = openHubDb(file);
  ownerToken(db, Date.now(), "nejc");
  const agent = join(db, Date.now(), newAgent(db, Date.now(), "w1")).token;
  for (const n of [1, 2]) propose(db, Date.now(), 1, { repo: "acme/web", title: `Fix ${n}`, refs: [{ system: "github", externalId: `acme/web#${n}`, kind: "ticket" }] });
  const route = (system: string, id: string) => {
    const [, repo, n] = (system === "github" && /^(acme\/\w+)#(\d+)$/.exec(id)) || [];
    return n ? { tracker: {} as Tracker, ticket: { id: `gh-${n}`, ref: n, repo, externalId: id, title: "", body: "", url: "" } } : undefined;
  };
  const api = hub(db, Date.now, [], () => {}, undefined, undefined, undefined, route);
  const post = async (url: string, body: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    expect(res.status).toBe(200);
    return res.json();
  };
  const cfg = config({ repos: [{ name: "acme/web", path: path(root, "src-web"), feedbackAuthors: ["op"] }], hub: { intake: { enabled: [ID], host: "box" }, judge: { agent: "claude", model: "sonnet", maxPerRun: 10 } } });
  return { file, db, agent, api, post, cfg, local: recorder(file, "box", () => {}) };
};

test("an agent token's judge, guardrail, merged and done events decide nothing in intake and hold no key a local writer needs", async () => {
  const h = setup();
  const forged = { repo: "acme/web", ticket: "gh-1" };
  await h.post("/v1/events", { ...forged, kind: "judge", data: { rule: ID, worth: 0, fixable: 0, size: "l" }, once: "verdict" });
  await h.post("/v1/events", { ...forged, kind: "guardrail", data: { pr: PR, propose: false }, once: PR });
  await h.post("/v1/events", { ...forged, kind: "merged", data: { pr: PR, auto: true }, once: PR });
  await h.post("/v1/events", { ...forged, kind: "done", data: { pr: PR }, once: PR });
  await h.post("/v1/events", { ...forged, kind: "feedback-round", data: { round: 1 } });
  expect(candidates(h.cfg, h.db, ago(14))).toEqual([]);

  h.db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, state, facts) VALUES (?, 'k1', 'https://github.com/acme/web/issues/1', '2026-01-01T00:00:00Z', 'open', '{}')", [ID]);
  const { io } = fakeIo();
  io.event = h.local;
  const { tr } = fakeTracker({});
  tr.comments = async () => [];
  const rule = { name: "errs", run: "x", args: [], every: "1h", maxPerRun: 3, secrets: [], network: [], autoLabel: [], labels: [], recheck: true, recheckAfter: "24h", private: false, loopback: false } as IntakeRule;
  const prompts: string[] = [];
  const judge = () =>
    judgeRule(h.cfg, io, h.db, path(root, ".intake"), TENDER_DIR, ID, { key: "acme/web" } as Session, rule, gh(h.cfg), tr, { left: 10 }, async (_c, _io, _w, _t, p) => (prompts.push(p), JSON.stringify({ is_error: false, structured_output: { worth: 0.8, fixable: 0.7, size: "s", duplicateOf: null, reason: "small fix" } })));
  await judge();
  await judge();
  expect(prompts).toHaveLength(1);

  h.local("merged", "acme/web", "gh-1", { pr: PR, auto: false }, PR);
  h.local("feedback-round", "acme/web", "gh-1", { round: 1 });
  expect(candidates(h.cfg, h.db, ago(14)).map((c) => [c.ticket, c.pr])).toEqual([["gh-1", PR]]);
  const rows = h.db.query("SELECT kind, actor_id IS NULL AS local, once FROM events WHERE kind IN ('judge', 'merged') ORDER BY id").all();
  expect(rows).toEqual([
    { kind: "judge", local: 0, once: null },
    { kind: "merged", local: 0, once: null },
    { kind: "judge", local: 1, once: "verdict" },
    { kind: "merged", local: 1, once: PR },
  ]);
});

test("a node's feedback round counts for guardrails only from the attempt that holds the task, on its own ticket", async () => {
  const h = setup();
  const c = await h.post("/v1/tasks/T-1/claim", {});
  await h.post("/v1/tasks/T-1/report", { attempt_id: c.attempt_id, fence: c.fence, outcome: "in_review", pr: PR });
  h.local("merged", "acme/web", "gh-1", { pr: PR, auto: false }, PR);
  await h.post("/v1/events", { kind: "feedback-round", repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: c.attempt_id, fence: c.fence + 1 });
  await h.post("/v1/events", { kind: "feedback-round", repo: "acme/web", ticket: "gh-2", task: "T-1", attempt_id: c.attempt_id, fence: c.fence });
  expect(candidates(h.cfg, h.db, ago(14))).toEqual([]);

  const node = { hub: "http://hub.test", tokenFile: path(root, "node.token") };
  await Bun.write(node.tokenFile, `${h.agent}\n`);
  const ndb = nodeStore(path(root, NODE_DB));
  ndb.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-1', ?, ?, 'held', NULL)", [c.attempt_id, c.fence]);
  ndb.close();
  const logs: string[] = [];
  await forward({ fetch: (r: Request) => h.api.fetch(r) } as never, node, path(root, NODE_DB), (m) => logs.push(m))("feedback-round", "acme/web", "gh-1", { round: 1 });
  expect(logs).toEqual([]);
  expect(candidates(h.cfg, h.db, ago(14)).map((x) => [x.ticket, x.pr])).toEqual([["gh-1", PR]]);
  expect(h.db.query("SELECT ticket, subject_type, subject_id FROM events WHERE kind = 'feedback-round' ORDER BY id").all()).toEqual([
    { ticket: "gh-1", subject_type: "run", subject_id: 1 },
    { ticket: "gh-2", subject_type: "run", subject_id: 1 },
    { ticket: "gh-1", subject_type: "attempt", subject_id: c.attempt_id },
  ]);
  tx(h.db, () => append(h.db, { at: Date.now(), actorId: null, kind: "task.done", subjectType: "task", subjectId: 1 }));
  expect(runs(h.db, 0, ["*"]).map((r) => r.rounds)).toEqual([3]);
});

test("a feedback round binds only on its task's ticket in the task's repo, and a token's unbound round never holds its key", async () => {
  const h = setup();
  propose(h.db, Date.now(), 1, { repo: "acme/web", title: "Fix api", refs: [{ system: "github", externalId: "acme/api#1", kind: "ticket" }] });
  h.local("merged", "acme/web", "gh-1", { pr: PR, auto: false }, PR);
  const foreign = await h.post("/v1/tasks/T-3/claim", {});
  await h.post("/v1/events", { kind: "feedback-round", repo: "acme/web", ticket: "gh-1", task: "T-3", attempt_id: foreign.attempt_id, fence: foreign.fence });
  expect(candidates(h.cfg, h.db, ago(14))).toEqual([]);

  const c = await h.post("/v1/tasks/T-1/claim", {});
  const round = { kind: "feedback-round", repo: "acme/web", ticket: "gh-1", task: "T-1", once: "r1" };
  await h.post("/v1/events", round);
  await h.post("/v1/events", { ...round, attempt_id: c.attempt_id, fence: c.fence });
  await h.post("/v1/events", { ...round, attempt_id: c.attempt_id, fence: c.fence });
  expect(candidates(h.cfg, h.db, ago(14)).map((x) => x.ticket)).toEqual(["gh-1"]);
  expect(h.db.query("SELECT subject_type, once FROM events WHERE kind = 'feedback-round' AND subject_id <> 3 ORDER BY id").all()).toEqual([
    { subject_type: "run", once: null },
    { subject_type: "attempt", once: "r1" },
  ]);
});
