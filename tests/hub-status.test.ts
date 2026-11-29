import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { observe } from "../src/hub/areas";
import { ask } from "../src/hub/asks";
import { hub } from "../src/hub/api";
import { authenticate, join, newAgent, ownerToken } from "../src/hub/auth";
import { trackerWrite } from "../src/hub/outbox";
import { report } from "../src/hub/presence";
import { status } from "../src/hub/status";
import { claim, propose } from "../src/hub/tasks";
import { palette } from "../src/ui/dash-view";
import { hubChip, hubLines, hubStatus } from "../src/ui/hub";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;

function hubWithWork() {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const ownerId = authenticate(db, T0, owner).identityId;
  const { token: agent, agentId } = join(db, T0, newAgent(db, T0, "claude"));
  newAgent(db, T0, "spare");
  ownerToken(db, T0, "other");
  join(db, T0, newAgent(db, T0, "theirs", "other"));
  const web = propose(db, T0, agentId, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] }).task.id;
  const api = propose(db, T0, agentId, { repo: "acme/api", title: "Other repo", refs: [{ system: "github", externalId: "acme/api#3", kind: "ticket" }] }).task.id;
  const c = claim(db, T0, agentId, web, false, { paths: ["src/**"], mode: "exclusive" });
  const d = claim(db, T0, agentId, api, false, { paths: ["lib/**"], mode: "shared" });
  observe(db, T0, agentId, [{ repoId: 1, paths: ["docs/a.md"] }]);
  ask(db, T0 + MIN, agentId, { taskId: web, attemptId: c.attemptId, fence: c.fence, question: `Which way?${" x".repeat(300)}` });
  trackerWrite(db, T0, agentId, { taskId: web, attemptId: c.attemptId, fence: c.fence, op: "park" });
  db.run("UPDATE outbox SET done_at = ? WHERE id = ?", [T0, trackerWrite(db, T0, agentId, { taskId: api, attemptId: d.attemptId, fence: d.fence, op: "park" })]);
  report(db, T0, agentId, [{ ref: "claude:s1", state: "working" }]);
  return { db, owner, ownerId, agent, agentId };
}

test("status: the owner's nodes, active areas, open asks and unsent outbox, cut to the caller's repos", () => {
  const h = hubWithWork();
  const all = { repos: ["*"], actions: ["*"] };
  const s = status(h.db, T0 + MIN, { identityId: h.ownerId, scopes: all }, new Set([h.agentId]));
  expect(s.nodes).toEqual([
    { name: "claude", last_seen_at: T0, sessions: 1, following: true },
    { name: "spare", last_seen_at: null, sessions: 0, following: false },
  ]);
  expect(s.areas).toEqual([
    { repo: "acme/web", task: "T-1", holder: "claude", paths: ["src/**"], mode: "exclusive", source: "declared", expires_at: null },
    { repo: "acme/api", task: "T-2", holder: "claude", paths: ["lib/**"], mode: "shared", source: "declared", expires_at: null },
    { repo: "acme/web", task: null, holder: "claude", paths: ["/docs/a.md"], mode: "exclusive", source: "observed", expires_at: T0 + 3 * MIN },
  ]);
  expect(s.asks).toEqual([{ id: 1, task: "T-1", kind: "question", from: "claude", question: expect.stringMatching(/^Which way\? x/), created_at: T0 + MIN }]);
  expect(s.asks[0]!.question).toHaveLength(200);
  expect(s.outbox).toBe(1);

  const later = status(h.db, T0 + 10 * MIN, { identityId: h.agentId, scopes: { repos: ["acme/api"], actions: ["*"] } }, new Set());
  expect(later).toEqual({ nodes: [{ name: "claude", last_seen_at: T0, sessions: 0, following: false }], areas: [expect.objectContaining({ task: "T-2" })], asks: [], outbox: 0 });
});

test("status and the dashboard read it over GET /v1/status; an unreachable hub is one line, not a failure", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0 + MIN);
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, `${h.owner}\n`);
  const s = await hubStatus({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node);
  expect(s).toMatchObject({ nodes: [{ name: "claude", following: false }, { name: "spare" }], outbox: 1 });
  expect(hubLines(node.hub, s, T0 + 2 * MIN)).toEqual([
    "hub http://hub.test  2 nodes, 0 following  3 areas  1 open ask  outbox 1",
    "node claude  not following  1 session  seen 2m ago",
    "node spare  not following  0 sessions  seen never",
    "area acme/web  T-1  claude  declared exclusive  src/**",
    "area acme/api  T-2  claude  declared shared  lib/**",
    "area acme/web  -  claude  observed exclusive  /docs/a.md",
    expect.stringMatching(/^ask 1  T-1  question  from claude  Which way\? x x/),
  ]);
  expect(hubChip(s, { mono: true }).map((x) => x.t)).toEqual([" ⇄ 0/2 nodes · 3 areas · outbox 1 ", " 1 ask "]);

  const stop = new AbortController();
  const poll = api.fetch(new Request(`http://hub.test/v1/feed?wait=30&after=${h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id}`, { headers: { authorization: `Bearer ${h.agent}` }, signal: stop.signal }));
  expect(((await hubStatus({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node)) as { nodes: { following: boolean }[] }).nodes.map((n) => n.following)).toEqual([true, false]);
  stop.abort();
  await poll;

  const down = await hubStatus({ fetch: (async () => Promise.reject(new Error("connection refused"))) as unknown as typeof fetch }, node);
  expect(down).toEqual({ error: "connection refused" });
  expect(hubLines(node.hub, down)).toEqual(["hub http://hub.test  connection refused"]);
  expect(hubChip(down, palette({ NO_COLOR: "1" })).map((x) => x.t)).toEqual([" hub ✕ "]);
  expect(hubChip(undefined, palette({}))).toEqual([]);
});
