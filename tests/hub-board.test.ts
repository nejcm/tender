import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join, newAgent, ownerToken } from "../src/hub/auth";
import type { Route } from "../src/hub/outbox";
import { propose } from "../src/hub/tasks";
import { type Board, INTAKE_KIND, type State } from "../src/protocol";
import { fakeTracker, ticket } from "./helpers";

const T0 = Date.UTC(2026, 10, 1);

const setup = (route?: Route) => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "claude"));
  const api = hub(db, () => T0, [], undefined, undefined, undefined, undefined, route);
  const get = async (token = owner) => {
    const res = await api.fetch(new Request("http://hub/v1/board", { headers: { authorization: `Bearer ${token}` } }));
    return { status: res.status, body: (await res.json()) as Board & { error?: string } };
  };
  const add = (title: string, over: { repo?: string; state?: State; at?: number; priority?: number; ref?: string } = {}) => {
    const id = propose(db, T0, agent.agentId, { repo: over.repo ?? "acme/web", title, refs: over.ref ? [{ system: "github", externalId: over.ref, kind: "ticket" }] : [] }).task.id;
    db.run("UPDATE tasks SET state = ?, updated_at = ?, priority = ? WHERE id = ?", [over.state ?? "open", over.at ?? T0, over.priority ?? null, id]);
    return id;
  };
  return { db, api, agent, get, add };
};
const titles = (ts: { title: string }[]) => ts.map((t) => t.title);

test("queued tasks come by priority then ID, blocked and requeued ones too, and a running one is in neither list", async () => {
  const h = setup();
  h.add("no priority");
  h.add("urgent", { priority: 1 });
  h.add("waits for a human", { state: "blocked", priority: 2 });
  h.db.run("UPDATE tasks SET requeue_ok = 1 WHERE id = ?", [h.add("requeued", { state: "orphaned" })]);
  h.add("lost", { state: "orphaned" });
  h.add("running", { state: "working" });
  h.db.run("UPDATE tasks SET paused = 1 WHERE id = ?", [h.add("later", { priority: 9 })]);
  const { body } = await h.get();
  expect(titles(body.queued)).toEqual(["urgent", "waits for a human", "no priority", "requeued", "later"]);
  expect(body.queued.map((t) => t.paused)).toEqual([false, false, false, false, true]);
  expect(body.queued.map((t) => t.finished_at)).toEqual([null, null, null, null, null]);
  expect([body.finished, body.finished_total]).toEqual([[], 0]);
});

test("each list stops at 200, finished tasks newest first with the full count", async () => {
  const h = setup();
  for (let i = 0; i < 205; i++) h.add(`q${i}`);
  for (let i = 0; i < 205; i++) h.add(`f${i}`, { state: (["done", "failed", "canceled"] as const)[i % 3], at: T0 + Math.floor(i / 2) });
  const { body } = await h.get();
  expect(titles(body.queued)).toEqual(Array.from({ length: 200 }, (_, i) => `q${i}`));
  expect(titles(body.finished)).toEqual(Array.from({ length: 200 }, (_, i) => `f${204 - i}`));
  expect(body.finished_total).toBe(205);
  expect(body.finished[0]).toMatchObject({ state: "done", finished_at: T0 + 102 });
});

test("the board holds the token's repos and no intake run, and refuses a session token", async () => {
  const h = setup();
  h.add("web");
  h.add("api", { repo: "acme/api" });
  h.add("web done", { state: "done" });
  h.add("api done", { repo: "acme/api", state: "done" });
  for (const state of ["open", "done"] as const) h.db.run("UPDATE tasks SET kind = ? WHERE id = ?", [INTAKE_KIND, h.add("sweep", { state })]);
  const all = (await h.get()).body;
  expect([titles(all.queued), titles(all.finished), all.finished_total]).toEqual([["web", "api"], ["api done", "web done"], 2]);

  const narrow = ownerToken(h.db, T0, "nejc");
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/api"], actions: ["tasks:read"] }), authenticate(h.db, T0, narrow).tokenId]);
  const { body } = await h.get(narrow);
  expect([titles(body.queued), titles(body.finished), body.finished_total]).toEqual([["api"], ["api done"], 1]);

  const post = async (path: string, body: object) => (await h.api.fetch(new Request(`http://hub/v1/tasks/T-1/${path}`, { method: "POST", headers: { authorization: `Bearer ${h.agent.token}`, "idempotency-key": path }, body: JSON.stringify(body) }))).json();
  const { attempt_id, fence } = (await post("claim", {})) as { attempt_id: number; fence: number };
  const { token: bound } = (await post("session-token", { attempt_id, fence })) as { token: string };
  expect(await h.get(bound)).toMatchObject({ status: 403, body: { error: "scope_denied" } });
});

test("a task carries its latest PR with its state and its last attempt, one given back not counted", async () => {
  const h = setup();
  const id = h.add("shipped", { state: "done" });
  const link = (n: number, state?: string) => {
    const url = `https://github.com/acme/web/pull/${n}`;
    h.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?, 'pr', 'pr', ?, NULL, 'link', ?)", [id, url, T0]);
    if (state) h.db.run("INSERT INTO prs (url, repo, state, seen_at) VALUES (?, 'acme/web', ?, ?)", [url, state, T0]);
  };
  const attempt = (cli: string, model: string | null, at: number, end: string) => h.db.run("INSERT INTO attempts (task_id, fence, agent_id, cli, model, started_at, ended_at, end_reason) VALUES (?, 1, ?, ?, ?, ?, ?, ?)", [id, h.agent.agentId, cli, model, at, at, end]);
  const row = async () => (await h.get()).body.finished[0]!;
  expect(await row()).toMatchObject({ pr: null, pr_state: null, cli: null, model: null, attempts: 0, started_at: null });
  link(1, "closed");
  link(2, "merged");
  attempt("codex", null, T0 + 1, "failed");
  attempt("claude", "opus", T0 + 2, "completed");
  attempt("codex", null, T0 + 3, "given_back");
  expect(await row()).toMatchObject({ pr: "https://github.com/acme/web/pull/2", pr_state: "merged", cli: "claude", model: "opus", attempts: 2, started_at: T0 + 2, created_at: T0 });
  link(3);
  expect(await row()).toMatchObject({ pr: "https://github.com/acme/web/pull/3", pr_state: null });
});

test("a task's id is its ticket's, else the ref's, else its own", async () => {
  const { tr } = fakeTracker({});
  const h = setup((system, id) => {
    if (id === "acme/bad#3") throw new Error("plugin broke");
    return system === "github" && id === "acme/web#12" ? { tracker: tr, ticket: ticket(12), readyLabel: "agent" } : undefined;
  });
  h.add("routed", { ref: "acme/web#12" });
  h.add("unrouted", { ref: "acme/old#7" });
  h.add("broken route", { ref: "acme/bad#3" });
  h.add("no ticket");
  const { queued } = (await h.get()).body;
  expect(queued.map((t) => [t.task, t.id, t.url])).toEqual([["T-1", "gh-12", ticket(12).url], ["T-2", "acme/old#7", null], ["T-3", "acme/bad#3", null], ["T-4", "T-4", null]]);
});
