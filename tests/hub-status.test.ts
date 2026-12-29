import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { observe } from "../src/hub/areas";
import { ask } from "../src/hub/asks";
import { hub } from "../src/hub/api";
import { authenticate, issue, join, newAgent, ownerToken, revokeTokensOf, SESSION_LIFE } from "../src/hub/auth";
import { notifyOwners, trackerWrite } from "../src/hub/outbox";
import { enroll, newPool } from "../src/hub/pools";
import { report } from "../src/hub/presence";
import { status } from "../src/hub/status";
import { claim, propose } from "../src/hub/tasks";
import { feed } from "../src/node/cli";
import { LOCAL_HUB } from "../src/node/client";
import type { AuthState } from "../src/protocol";
import { header } from "../src/ui/dash/view";
import { palette } from "../src/ui/spans";
import { teamPane } from "../src/ui/dash";
import { GONE } from "../src/protocol";
import { hubChip, hubLines, hubStatus, team, teamLines, teamScreen } from "../src/ui/hub";
import { authLines } from "../src/ui/status";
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
  const c = claim(db, T0, agentId, web, { area: { paths: ["src/**"], mode: "exclusive" } });
  const d = claim(db, T0, agentId, api, { area: { paths: ["lib/**"], mode: "shared" } });
  observe(db, T0, agentId, [{ repoId: 1, paths: ["docs/a.md"] }]);
  ask(db, T0 + MIN, agentId, { taskId: web, attemptId: c.attemptId, fence: c.fence, question: `Which way?${" x".repeat(300)}` });
  trackerWrite(db, T0, agentId, { taskId: web, attemptId: c.attemptId, fence: c.fence, op: "park" });
  db.run("UPDATE outbox SET done_at = ?, outcome = 'sent' WHERE id = ?", [T0, trackerWrite(db, T0, agentId, { taskId: api, attemptId: d.attemptId, fence: d.fence, op: "park" })]);
  report(db, T0, agentId, [{ ref: "claude:s1", state: "working" }]);
  return { db, owner, ownerId, agent, agentId };
}

test("status: every node in the caller's repos, active areas, open asks and unsent outbox, cut to the caller's repos", () => {
  const h = hubWithWork();
  join(h.db, T0, newAgent(h.db, T0, "webonly", "other", { repos: ["acme/web"] }));
  const all = { repos: ["*"], actions: ["*"] };
  const s = status(h.db, T0 + MIN, { identityId: h.ownerId, scopes: all }, new Set([h.agentId]));
  expect(s.nodes).toEqual([
    { name: "claude", owner: "nejc", pool: null, last_seen_at: T0, sessions: 1, following: true, token_expires_at: T0 + 30 * 24 * 60 * MIN },
    { name: "spare", owner: "nejc", pool: null, last_seen_at: null, sessions: 0, following: false },
    { name: "theirs", owner: "other", pool: null, last_seen_at: T0, sessions: 0, following: false },
    { name: "webonly", owner: "other", pool: null, last_seen_at: T0, sessions: 0, following: false },
  ]);
  expect(s.areas).toEqual([
    { repo: "acme/web", task: "T-1", holder: "claude", paths: ["src/**"], mode: "exclusive", source: "declared", expires_at: null },
    { repo: "acme/api", task: "T-2", holder: "claude", paths: ["lib/**"], mode: "shared", source: "declared", expires_at: null },
    { repo: "acme/web", task: null, holder: "claude", paths: ["/docs/a.md"], mode: "exclusive", source: "observed", expires_at: T0 + 3 * MIN },
  ]);
  expect(s.asks).toEqual([{ id: 1, task: "T-1", kind: "question", from: "claude", question: expect.stringMatching(/^Which way\? x/), created_at: T0 + MIN }]);
  expect(s.asks[0]!.question).toHaveLength(200);
  expect(s.outbox).toBe(2);

  const later = status(h.db, T0 + 10 * MIN, { identityId: h.agentId, scopes: { repos: ["acme/api"], actions: ["*"] } }, new Set());
  expect(later).toEqual({ at: T0 + 10 * MIN, nodes: [{ name: "claude", owner: "nejc", pool: null, last_seen_at: T0, sessions: 0, following: false, token_expires_at: T0 + 30 * 24 * 60 * MIN }, { name: "theirs", owner: "other", pool: null, last_seen_at: T0, sessions: 0, following: false }], areas: [expect.objectContaining({ task: "T-2" })], asks: [], outbox: 0 });
});

test("status shows what a runner last said it accepts, in its node row and line, until a renew sends no accept", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0 + MIN);
  const renew = (body: object) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
  const all = { repos: ["*"], actions: ["*"] };
  const claude = () => status(h.db, T0 + MIN, { identityId: h.ownerId, scopes: all }, new Set()).nodes.find((n) => n.name === "claude")!;
  expect((await renew({ holds: [], accept: { routed_only: true } })).status).toBe(200);
  expect(claude().accept).toEqual({ routed_only: true });
  expect(hubLines("http://hub", { at: T0 + MIN, nodes: [claude()], areas: [], asks: [], outbox: 0 }, T0 + MIN)[1]).toBe("node claude via nejc  routed tickets only  not following  1 session  seen 0s ago");
  expect((await renew({ holds: [], accept: { routed_only: true, from: "owner" } })).status).toBe(200);
  expect(claude().accept).toEqual({ routed_only: true, from: "owner" });
  expect(hubLines("http://hub", { at: T0 + MIN, nodes: [claude()], areas: [], asks: [], outbox: 0 }, T0 + MIN)[1]).toBe("node claude via nejc  routed tickets only  owner's tickets only  not following  1 session  seen 0s ago");
  expect((await renew({ holds: [], accept: { from: "owner" } })).status).toBe(200);
  expect(hubLines("http://hub", { at: T0 + MIN, nodes: [claude()], areas: [], asks: [], outbox: 0 }, T0 + MIN)[1]).toBe("node claude via nejc  owner's tickets only  not following  1 session  seen 0s ago");
  await renew({ holds: [] });
  expect(claude()).not.toHaveProperty("accept");
});

test("status tells a silent runner, tracker writes that keep failing and an orphaned claim", () => {
  const h = hubWithWork();
  const read = () => status(h.db, T0 + MIN, { identityId: h.agentId, scopes: { repos: ["*"], actions: ["*"] } }, new Set());
  expect(read()).not.toHaveProperty("outbox_failing");
  h.db.run("UPDATE outbox SET attempts = 2, error = 'HTTP 401\nbad login' WHERE id = (SELECT max(id) FROM outbox WHERE done_at IS NULL)");
  const s = read();
  expect(s.outbox_failing).toEqual({ count: 1, error: "HTTP 401\nbad login" });
  expect(hubLines("http://hub", s, T0)[0]).toEndWith("  outbox 2 (1 failing, last: HTTP 401 bad login)");

  const silent = ", so its runner is stopped or cannot reach the hub";
  const lineAt = (at: number, started?: number, viewer = at) => hubLines("http://hub", status(h.db, at, { identityId: h.agentId, scopes: { repos: ["*"], actions: ["*"] } }, new Set(), undefined, started), viewer)[1]!;
  const seen = h.db.query<{ at: number }, [number]>("SELECT max(last_used_at) AS at FROM tokens WHERE identity_id = ?").get(h.agentId)!.at;
  // Only a runner reports its agents' logins.
  expect(lineAt(seen + 2 * GONE)).not.toContain(silent);
  h.db.run("UPDATE identities SET auth = ? WHERE id = ?", [JSON.stringify({ claude: { source: "token", status: "ok" } }), h.agentId]);
  expect(lineAt(seen + GONE + 1)).toContain(`seen 15m ago${silent}`);
  expect(lineAt(seen + GONE)).not.toContain(silent);
  // Both times are the hub's: this machine's clock an hour off changes neither.
  for (const off of [-3_600_000, 3_600_000]) expect(lineAt(seen + MIN, undefined, seen + MIN + off)).toMatch(/ {2}seen 1m ago {2}auth/);
  // A hub that was down itself has heard nobody yet.
  expect(lineAt(seen + 5 * GONE, seen + 5 * GONE - MIN)).not.toContain(silent);
  expect(lineAt(seen + 5 * GONE, seen + 3 * GONE)).toContain(silent);
  expect(teamLines({ sessions: [], more: false, claims: [{ id: "T-1", ticket: { id: "gh-37" }, state: "orphaned", repo: "acme/web", holder: "box", holder_owner: null, title: "Fix" }] })).toEqual(["claim T-1 (gh-37)  orphaned  acme/web  box  Fix"]);
});

test("a node's session count holds only the sessions presence shows the caller", () => {
  const h = hubWithWork();
  const peer = join(h.db, T0, newAgent(h.db, T0, "peer", "other")).agentId;
  report(h.db, T0, peer, [{ ref: "claude:web", state: "working", taskId: 1 }, { ref: "claude:api", state: "working", taskId: 2 }]);
  const narrow = status(h.db, T0 + MIN, { identityId: h.agentId, scopes: { repos: ["acme/web"], actions: ["*"] } }, new Set());
  expect(narrow.nodes.find((n) => n.name === "peer")!.sessions).toBe(1);
});

test("a local hub read in-process shows following as unknown, and the narrow header keeps the node count and asks", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0 + MIN);
  const node = { hub: LOCAL_HUB, tokenFile: `${root}/owner.token` };
  await Bun.write(node.tokenFile, `${h.owner}\n`);
  const io = { fetch: ((r: Request) => api.fetch(r)) as typeof fetch };
  expect(((await hubStatus(io, node)) as { nodes: { following: boolean | null }[] }).nodes.map((n) => n.following)).toEqual([false, false, false]);
  const s = await hubStatus(io, node, true);
  if ("error" in s) throw new Error(s.error);
  expect(s.nodes.map((n) => n.following)).toEqual([null, null, null]);
  expect(hubLines(node.hub, s, T0 + MIN).slice(0, 2)).toEqual(["hub http://tender.local  3 nodes  3 areas  1 open ask  outbox 2", "node claude via nejc  1 session  seen 1m ago"]);
  const P = palette({ NO_COLOR: "1" });
  expect(hubChip(s, P).map((x) => x.t)[0]).toBe(" ⇄ 3 nodes · 3 areas · outbox 2 ");
  const top = header([], "box", "12:00:00", 2, 60, P, undefined, hubChip(s, P), hubChip(s, P, true)).map((x) => x.t).join("");
  expect(Bun.stringWidth(top)).toBe(60);
  expect(top).toContain(" ⇄ 3  1 ask ");
  const limited = header([], "box", "12:00:00", 2, 80, P, "maxInReview reached, no new starts: 1/1 on this host", hubChip(s, P), hubChip(s, P, true)).map((x) => x.t).join("");
  expect(Bun.stringWidth(limited)).toBe(80);
  expect(limited).toContain(" ⇄ 3  1 ask  review cap 1/1 ");
  expect(limited).toContain("12:00:00");

  const empty = memoryDb();
  const bareNode = { hub: LOCAL_HUB, tokenFile: `${root}/bare.token` };
  await Bun.write(bareNode.tokenFile, `${ownerToken(empty, T0, "nejc")}\n`);
  const bare = await hubStatus({ fetch: ((r: Request) => hub(empty, () => T0).fetch(r)) as typeof fetch }, bareNode, true);
  if ("error" in bare) throw new Error(bare.error);
  expect(hubLines(bareNode.hub, bare)[0]).toBe("hub http://tender.local  0 nodes  0 areas  0 open asks  outbox 0");
  expect(hubChip(bare, P)[0]!.t).toBe(" ⇄ 0 nodes ");
});

test("status and the dashboard read it over GET /v1/status; an unreachable hub is one line, not a failure", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0 + MIN);
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, `${h.owner}\n`);
  const s = await hubStatus({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node);
  expect(s).toMatchObject({ nodes: [{ name: "claude", following: false }, { name: "spare" }, { name: "theirs" }], outbox: 2 });
  expect(hubLines(node.hub, s, T0 + 2 * MIN)).toEqual([
    "hub http://hub.test  3 nodes, 0 following  3 areas  1 open ask  outbox 2",
    "node claude via nejc  not following  1 session  seen 1m ago",
    "node spare via nejc  not following  0 sessions  seen never",
    "node theirs via other  not following  0 sessions  seen 1m ago",
    "area acme/web  T-1  claude  declared exclusive  src/**",
    "area acme/api  T-2  claude  declared shared  lib/**",
    "area acme/web  -  claude  observed exclusive  /docs/a.md",
    expect.stringMatching(/^ask 1  T-1  question  from claude  Which way\? x x/),
  ]);
  expect(hubChip(s, { mono: true }).map((x) => x.t)).toEqual([" ⇄ 0/3 nodes · 3 areas · outbox 2 ", " 1 ask "]);

  const stop = new AbortController();
  const following = async () => ((await hubStatus({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node)) as { nodes: { following: boolean }[] }).nodes.map((n) => n.following);
  const reader = `${root}/reader.token`;
  await Bun.write(reader, h.agent);
  const reading = feed({ fetch: (async (r: Request) => (stop.signal.throwIfAborted(), api.fetch(new Request(r, { signal: stop.signal })))) as unknown as typeof fetch, log: () => {} }, { hub: node.hub, tokenFile: reader }, h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id, true, () => {}, undefined, () => Promise.reject(new Error("over"))).catch(() => {});
  await Bun.sleep(20);
  expect(await following()).toEqual([false, false, false]);
  const poll = api.fetch(new Request(`http://hub.test/v1/feed?wait=30&after=${h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id}`, { headers: { authorization: `Bearer ${h.agent}` }, signal: stop.signal }));
  expect(await following()).toEqual([true, false, false]);
  stop.abort();
  await Promise.all([poll, reading]);

  const down = await hubStatus({ fetch: (async () => Promise.reject(new Error("connection refused"))) as unknown as typeof fetch }, node);
  expect(down).toEqual({ error: "connection refused" });
  expect(hubLines(node.hub, down)).toEqual(["hub http://hub.test  connection refused"]);
  expect(hubChip(down, palette({ NO_COLOR: "1" })).map((x) => x.t)).toEqual([" hub ✕ (check hub; r retry) "]);
  expect(hubChip(down, palette({ NO_COLOR: "1" }), true).map((x) => x.t)).toEqual([" hub ✕ (r retry) "]);
  expect(hubChip(undefined, palette({}))).toEqual([]);
});

test("status warns of a token's end from 14 days before it: an owner for their own machines, a machine for itself, nobody for another's, nor on a local hub", async () => {
  const DAY = 86_400_000;
  const db = memoryDb();
  let clock = T0;
  const nejc = ownerToken(db, T0, "nejc");
  const ana = ownerToken(db, T0, "ana");
  const { token: box, agentId } = join(db, T0, newAgent(db, T0, "box", "nejc"));
  const api = hub(db, () => clock);
  const view = async (token: string, local = false) => {
    const node = { hub: "http://hub.test", tokenFile: `${root}/view.token` };
    await Bun.write(node.tokenFile, token);
    const s = await hubStatus({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node, local);
    return hubLines(node.hub, s, clock).map((l) => /token expires \S+/.exec(l)?.[0] ?? "-");
  };

  clock = T0 + 16 * DAY - 1;
  expect(await view(nejc)).toEqual(["-", "-"]);
  clock = T0 + 16 * DAY;
  expect(await view(nejc)).toEqual(["-", "token expires 2026-12-01"]);
  expect(await view(nejc, true)).toEqual(["-", "-"]);
  expect(await view(ana)).toEqual(["-", "-"]);
  expect(JSON.stringify(status(db, clock, authenticate(db, clock, ana), new Set()))).not.toContain("token_expires_at");

  db.run("UPDATE tokens SET expires_at = ? WHERE identity_id = ?", [clock + 14 * DAY + 1, agentId]);
  expect(await view(box)).toEqual(["-", "-"]);
  clock += 1;
  expect(await view(box)).toEqual(["token expires 2026-12-01", "token expires 2026-12-01"]);
});

test("status gives a machine's own token end while a claim's session token of it ends later, and none for a pool instance or a revoked, idle or aged-out token", async () => {
  const DAY = 86_400_000;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const pod = enroll(db, T0, newPool(db, T0, "pods", undefined, { max: 1 }), "pod-1").token;
  const { agentId } = join(db, T0, newAgent(db, T0, "box"));
  const { attemptId } = claim(db, T0, agentId, propose(db, T0, agentId, { repo: "acme/web", title: "Fix it" }).task.id);
  issue(db, T0, agentId, { idle: 30 * DAY, ttl: 30 * DAY }, null, { repos: ["*"], actions: ["*"] }, attemptId);
  db.run("UPDATE tokens SET expires_at = ? WHERE identity_id = ? AND attempt_id IS NULL", [T0 + 10 * DAY, agentId]);
  const joined = (name: string) => join(db, T0, newAgent(db, T0, name, "nejc")).agentId;
  joined("revoked");
  revokeTokensOf(db, T0, "agent", "revoked");
  db.run("UPDATE tokens SET idle_expires_at = ? WHERE identity_id = ?", [T0 + 1, joined("idle")]);
  db.run("UPDATE tokens SET expires_at = ? WHERE identity_id = ?", [T0 + 1, joined("aged")]);
  const get = async (token: string) => (await hub(db, () => T0 + MIN).fetch(new Request("http://hub.test/v1/status", { headers: { authorization: `Bearer ${token}` } }))).json();
  expect(JSON.stringify(await get(pod))).not.toContain("token_expires_at");
  const seen = await get(owner);
  expect(seen.token_expires_at).toBe(T0 + MIN + 90 * DAY);
  expect(seen.nodes.map((n: { name: string; token_expires_at?: number }) => [n.name, n.token_expires_at])).toEqual([["aged", undefined], ["box", T0 + 10 * DAY], ["idle", undefined], ["pod-1", undefined], ["revoked", undefined]]);
});

test("status shows the hub's judge to a token that can claim work, its repos cut to the token's", async () => {
  const h = hubWithWork();
  const judge = { agent: "antigravity", repos: ["acme/web", "acme/api"] };
  const get = async (api: ReturnType<typeof hub>, token: string) => (await api.fetch(new Request("http://hub.test/v1/status", { headers: { authorization: `Bearer ${token}` } }))).json();
  const api = hub(h.db, () => T0 + MIN, [], () => {}, { judge });
  const web = join(h.db, T0, newAgent(h.db, T0, "webonly", "nejc", { repos: ["acme/web"] })).token;
  const reader = issue(h.db, T0, h.ownerId, SESSION_LIFE, null, { repos: ["*"], actions: ["status:read"] }).token;
  expect((await get(api, h.owner)).judge).toEqual(judge);
  expect((await get(api, web)).judge).toEqual({ agent: "antigravity", repos: ["acme/web"] });
  expect(await get(api, reader)).not.toHaveProperty("judge");
  expect(await get(hub(h.db, () => T0 + MIN), h.owner)).not.toHaveProperty("judge");
});

test("team lists another owner's in-scope session and a worker's claim on its task as separate rows, telling same-named agents apart by owner", async () => {
  const db = memoryDb();
  const nejc = ownerToken(db, T0, "nejc");
  const other = ownerToken(db, T0, "other");
  const worker = join(db, T0, newAgent(db, T0, "worker", "nejc")).agentId;
  const mine = join(db, T0, newAgent(db, T0, "claude", "nejc")).agentId;
  // Runner names are unique hub-wide, so the other claude is a pool instance.
  const theirs = enroll(db, T0, newPool(db, T0, "other-pool", "other", { max: 1 }), "claude").agentId;
  const login = propose(db, T0, worker, { repo: "acme/web", title: "Fix login" }).task.id;
  const asked = propose(db, T0, worker, { repo: "acme/web", title: "Ask first" }).task.id;
  claim(db, T0, worker, login);
  const c = claim(db, T0, worker, asked);
  ask(db, T0, worker, { taskId: asked, attemptId: c.attemptId, fence: c.fence, question: "Which DB?" });
  report(db, T0, theirs, [{ ref: "claude:a", state: "working", taskId: login, branch: "fix-login", repo: "acme/web", verified: true }]);
  report(db, T0, mine, [{ ref: "claude:b", state: "idle" }]);
  const api = hub(db, () => T0 + 2 * MIN);
  const io = { fetch: ((r: Request) => api.fetch(r)) as typeof fetch };
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  const claims = ["claim T-1  claimed  acme/web  worker via nejc  Fix login", "claim T-2  awaiting human  acme/web  worker via nejc  Ask first"];

  await Bun.write(node.tokenFile, `${nejc}\n`);
  const t = await team(io, node);
  expect(t).toMatchObject({ sessions: [{ identity_id: theirs, session_ref: "claude:a" }, { identity_id: mine, session_ref: "claude:b" }], more: false });
  expect(teamLines(t, T0 + 2 * MIN)).toEqual(["session claude via other  working  acme/web  T-1  fix-login  seen 2m ago", "session claude via nejc  idle  -  -  -  seen 2m ago", "runner claude via other  pool other-pool  seen 2m ago", ...claims]);

  await Bun.write(node.tokenFile, `${other}\n`);
  expect(teamLines(await team(io, node), T0 + 2 * MIN)).toEqual(["session claude via other  working  acme/web  T-1  fix-login  seen 2m ago", "runner claude via other  pool other-pool  seen 2m ago", ...claims]);

  await Bun.write(`${root}/bad.token`, "tdr_nope\n");
  expect(await team(io, { ...node, tokenFile: `${root}/bad.token` })).toMatchObject({ code: "token_invalid" });
  const down = await team({ fetch: (async () => Promise.reject(new Error("connection refused"))) as unknown as typeof fetch }, node);
  expect(down).toEqual({ error: "connection refused" });
  expect(teamLines(down)).toEqual(["connection refused"]);
  const failing = (code: unknown) => ({ fetch: (async () => Promise.reject(Object.assign(new Error("no answer"), { code }))) as unknown as typeof fetch });
  expect(await team(failing(23), node)).toEqual({ error: "no answer" });
  expect(await team(failing("ECONNREFUSED"), node)).toEqual({ error: "hub http://hub.test: no answer" });
  expect(hubLines(node.hub, await hubStatus(failing("ECONNREFUSED"), node))).toEqual(["hub http://hub.test  no answer"]);

  await Bun.write(node.tokenFile, `${nejc}\n`);
  const s = await hubStatus(io, node);
  const lines = hubLines(node.hub, s, T0 + 2 * MIN, await team(io, node));
  expect(lines.filter((l) => /^(node|session|claim|runner) /.test(l))).toEqual([
    "node claude via nejc  not following  1 session  seen 2m ago",
    "node claude via other  pool other-pool  not following  1 session  seen 2m ago",
    "node worker via nejc  not following  0 sessions  seen 2m ago",
    "session claude via other  working  acme/web  T-1  fix-login  seen 2m ago",
    "session claude via nejc  idle  -  -  -  seen 2m ago",
    ...claims,
  ]);
  expect(hubLines(node.hub, s, T0, down).at(-1)).toBe("team connection refused");
  expect(teamLines({ sessions: [], claims: [], more: false, instances: [{ name: "vps", owner: "nejc", pool: null, last_seen_at: T0 }] }, T0)).toEqual(["node vps via nejc  seen 0s ago"]);
});

test("team pages through every held claim and says when sessions were left out", async () => {
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, "t\n");
  const seen: string[] = [];
  const task = (n: number) => ({ id: `T-${n}`, state: "working", repo: "acme/web", holder: null, holder_owner: null, title: `t${n}` });
  const fetch = (async (r: Request) => {
    const u = new URL(r.url);
    seen.push(u.pathname + u.search);
    if (u.pathname === "/v1/presence") return Response.json({ sessions: [], more: true });
    return Response.json({ tasks: u.searchParams.get("after") ? [task(501)] : Array.from({ length: 500 }, (_, i) => task(i + 1)) });
  }) as typeof globalThis.fetch;
  const t = await team({ fetch }, node);
  expect(seen.sort()).toEqual(["/v1/presence", "/v1/tasks?held=1", "/v1/tasks?held=1&after=T-500"]);
  if ("error" in t) throw new Error(t.error);
  expect(t.claims).toHaveLength(501);
  expect(teamLines(t).slice(-2)).toEqual(["claim T-501  working  acme/web  -  t501", "more sessions not shown"]);
});

test("team refuses a malformed hub answer, and teamLines keeps long owner names apart and cleans every field", async () => {
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, "t\n");
  const old = (tasks: object[], presence: object) => (async (r: Request) => Response.json(new URL(r.url).pathname === "/v1/presence" ? presence : { tasks })) as unknown as typeof fetch;
  const malformed = { error: "hub: malformed answer for tender team" };
  expect(await team({ fetch: old([{ id: "T-1", state: "open" }], { sessions: [], more: false }) }, node)).toEqual(malformed);
  expect(await team({ fetch: old([], { sessions: [] }) }, node)).toEqual(malformed);
  expect(await team({ fetch: old([], {}) }, node)).toEqual(malformed);

  const a = "a".repeat(64);
  const session = (owner: string) => ({ identity: a, owner, state: "idle\x1b[2J", repo: null, task: "T-1\nx", branch: null, last_seen_at: 0 });
  const lines = teamLines({ sessions: [session(`${"o".repeat(62)}x1`), session(`${"o".repeat(62)}x2`)], claims: [{ id: "T-\x071", state: "working\x1b]", repo: "acme/web", holder: a, holder_owner: `${"o".repeat(62)}x1`, title: "t" }], more: false }, 0);
  expect(lines[0]).toEndWith(`${"o".repeat(62)}x1  idle  -  T-1 x  -  seen 0s ago`);
  expect(lines[1]).toContain(`via ${"o".repeat(62)}x2  `);
  expect(lines[2]).toBe(`claim T- 1  working  acme/web  ${a} via ${"o".repeat(62)}x1  t`);
});

test("the dashboard's team pane reads only while open, once on entry, and shows only the current opening's result", async () => {
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, "t\n");
  const seen: string[] = [];
  const gates: (() => void)[] = [];
  const fetch = (async (r: Request) => {
    const u = new URL(r.url);
    seen.push(u.pathname);
    await new Promise<void>((ok) => gates.push(ok));
    r.signal.throwIfAborted();
    if (u.pathname === "/v1/presence") return Response.json({ sessions: [{ identity: `s${seen.length}`, owner: null, state: "idle", last_seen_at: T0 }], more: false });
    return Response.json({ tasks: [] });
  }) as typeof globalThis.fetch;
  const shown: unknown[] = [];
  const cancels: AbortSignal[] = [];
  const pane = teamPane((cancel) => (cancels.push(cancel), team({ fetch }, node, cancel)), (t) => shown.push(t));
  const settle = async () => {
    while (gates.length) gates.shift()!();
    await Bun.sleep(5);
  };
  await pane.tick();
  expect(seen).toEqual([]);
  const first = pane.open();
  void pane.tick();
  expect(seen.sort()).toEqual(["/v1/presence", "/v1/tasks"]);
  pane.close();
  const second = pane.open();
  await settle();
  await Promise.all([first, second]);
  expect(seen).toHaveLength(4);
  const results = shown.filter(Boolean) as { sessions: { identity: string }[] }[];
  expect(results).toHaveLength(1);
  expect(["s3", "s4"]).toContain(results[0]!.sessions[0]!.identity);
  pane.close();
  seen.length = 0;
  shown.length = 0;
  await pane.tick();
  await settle();
  expect([seen, shown]).toEqual([[], []]);
  const third = pane.open();
  pane.close();
  expect(cancels.at(-1)!.aborted).toBe(true);
  await settle();
  await third;
  expect(shown).toStrictEqual([undefined, undefined]);
});

test("teamScreen fills the terminal exactly, with a glyph per row, at every size", () => {
  const W = (l: { t: string }[]) => Bun.stringWidth(l.map((x) => x.t).join(""));
  const text = (l: { t: string }[]) => l.map((x) => x.t).join("");
  const sessions = ["working", "idle", "stale", "offline"].map((state, i) => ({ identity: `a${i}`, owner: "nejc", state, repo: "acme/web", task: null, branch: null, last_seen_at: T0 }));
  const t = { sessions, claims: [{ id: "T-1", state: "blocked", repo: "acme/web", holder: "w", holder_owner: null, title: "Fix 漢字" }], more: true };
  for (const P of [palette({}), palette({ NO_COLOR: "1" })])
    for (const [w, h] of [[120, 30], [80, 4], [40, 10], [20, 5], [1, 1], [5, 2], [80, 0]])
      for (const x of [t, { error: "hub: down" }, undefined, { sessions: [], claims: [], more: false }])
        for (const sel of [0, 5, 99]) {
          const ls = teamScreen(x, sel, sel === 5 ? "hello" : "", T0, w!, h!, P);
          expect(ls).toHaveLength(h!);
          for (const l of ls) expect(W(l)).toBe(w!);
        }
  const ls = teamScreen(t, 0, "", T0, 120, 10, palette({})).map(text);
  expect(ls[0]).toMatch(/^ team  4 sessions · 1 claim /);
  expect(ls.slice(1, 7).map((l) => l.slice(0, 3))).toEqual(["▌● ", " ○ ", " ◌ ", " ✕ ", " ● ", "   "]);
  expect(ls[5]).toContain("claim T-1  awaiting human");
  expect(ls.at(-1)).toMatch(/^ j\/k select  w\/esc back/);
  expect(teamScreen(t, 0, "", T0, 80, 10, palette({})).at(-1)!.some((x) => x.b)).toBe(true);
  const longTeam = {
    sessions: [],
    claims: [{ id: "PER-2", state: "blocked", repo: "acme/api-service", holder: "dev-mac", holder_owner: "nejc", title: "Fix auth token refresh on cold start after sleep" }],
    more: false,
  };
  const trunc = teamScreen(longTeam, 0, "", T0, 80, 10, palette({})).map(text);
  for (const l of trunc) expect(Bun.stringWidth(l)).toBe(80);
  expect(trunc.slice(1, -1).join(" ")).toContain("after sleep");
  expect(trunc.at(-1)).toContain("? help");
  expect(trunc.at(-1)).toContain("q quit");
  expect(teamScreen({ error: "hub: down" }, 0, "", T0, 40, 3, palette({})).map(text)[1]).toMatch(/^ hub: down/);

  const withNodes = teamScreen({ ...t, instances: [{ name: "box", owner: "nejc", pool: null, last_seen_at: T0 }] }, 0, "", T0, 120, 10, palette({})).map(text);
  expect(withNodes[0]).toMatch(/^ team  4 sessions · 1 claim · 1 node /);

  for (const w of [80, 200]) {
    const empty = teamScreen({ sessions: [], claims: [], more: false }, 0, "", T0, w, 12, palette({})).map(text);
    for (const l of empty) expect(Bun.stringWidth(l)).toBe(w);
    expect(empty.join("\n")).toContain("no sessions or claims");
    expect(empty.join("\n")).toContain("tender runner run");

    const noHub = teamScreen({ error: "no dev.hub or runner.hub in tender.json" }, 0, "", T0, w, 12, palette({})).map(text);
    for (const l of noHub) expect(Bun.stringWidth(l)).toBe(w);
    expect(noHub.join("\n")).toContain("no dev.hub or runner.hub in tender.json");
    expect(noHub.join("\n")).toContain("tender join");

    const err = teamScreen({ error: "connection refused" }, 0, "", T0, w, 12, palette({})).map(text);
    for (const l of err) expect(Bun.stringWidth(l)).toBe(w);
    expect(err.join("\n")).toContain("connection refused");
    expect(err.join("\n")).toContain("press r to retry");
  }
});

test("closing the team view stops paging claims", async () => {
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, "t\n");
  const seen: string[] = [];
  let release = () => {};
  const full = new Promise<void>((ok) => (release = ok));
  const task = (n: number) => ({ id: `T-${n}`, state: "working", repo: "acme/web", holder: null, holder_owner: null, title: `t${n}` });
  const fetch = (async (r: Request) => {
    const u = new URL(r.url);
    seen.push(u.pathname + u.search);
    if (u.pathname === "/v1/presence") return Response.json({ sessions: [], more: false });
    await full;
    return Response.json({ tasks: u.searchParams.get("after") ? [] : Array.from({ length: 500 }, (_, i) => task(i + 1)) });
  }) as typeof globalThis.fetch;
  const pane = new AbortController();
  const read = team({ fetch }, node, pane.signal);
  await Bun.sleep(0);
  pane.abort();
  release();
  expect("error" in (await read)).toBe(true);
  expect(seen.sort()).toEqual(["/v1/presence", "/v1/tasks?held=1"]);
});

test("a failed presence read stops paging claims", async () => {
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, "t\n");
  const seen: string[] = [];
  let release = () => {};
  const full = new Promise<void>((ok) => (release = ok));
  const task = (n: number) => ({ id: `T-${n}`, state: "working", repo: "acme/web", holder: null, holder_owner: null, title: `t${n}` });
  const fetch = (async (r: Request) => {
    const u = new URL(r.url);
    seen.push(u.pathname + u.search);
    if (u.pathname === "/v1/presence") return Response.json({ error: "unauthorized", message: "no" }, { status: 401 });
    await full;
    return Response.json({ tasks: u.searchParams.get("after") ? [] : Array.from({ length: 500 }, (_, i) => task(i + 1)) });
  }) as typeof globalThis.fetch;
  expect("error" in (await team({ fetch }, node))).toBe(true);
  release();
  await Bun.sleep(5);
  expect(seen.sort()).toEqual(["/v1/presence", "/v1/tasks?held=1"]);
});

test("a runner's auth report shows per agent in status; a broken agent and a known expiry within 14 days alert its owner once each, also across a restart; an unknown expiry never alerts", async () => {
  const h = hubWithWork();
  const DAY = 86_400_000;
  let clock = T0;
  const renew = (api: ReturnType<typeof hub>, auth: object) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ holds: [], auth }) }));
  const alerts = () => h.db.query<{ kind: string; data: string }, []>("SELECT kind, data FROM events WHERE kind LIKE 'alert.auth_%' ORDER BY id").all().map((e) => ({ kind: e.kind, ...JSON.parse(e.data) }));
  const far: Record<string, AuthState> = { claude: { source: "token", status: "expiry", expires_at: T0 + 16 * DAY }, codex: { source: "login", status: "ok" } };
  const api = hub(h.db, () => clock);
  for (const day of [0, 0.9, 1.8]) {
    clock = T0 + day * DAY;
    expect((await renew(api, far)).status).toBe(200);
  }
  expect(alerts()).toEqual([]);
  const broken: Record<string, AuthState> = { claude: { source: "token", status: "broken", reason: "/home/r/.claude-tender/oauth-token expired" }, codex: { source: "login", status: "ok" } };
  clock = T0 + 2 * DAY;
  await renew(api, far);
  await renew(api, broken);
  await renew(api, broken);
  // A restarted hub on the same store, and the runner's first report after its own restart.
  const again = hub(h.db, () => (clock += MIN));
  await renew(again, broken);
  await renew(again, far);
  expect(alerts()).toEqual([
    { kind: "alert.auth_expiry", runner: "claude", agent: "claude", source: "token", expires_at: T0 + 16 * DAY },
    { kind: "alert.auth_broken", runner: "claude", agent: "claude", source: "token", reason: "/home/r/.claude-tender/oauth-token expired" },
  ]);
  await renew(again, broken);
  expect(alerts()).toHaveLength(3);
  expect(notifyOwners(h.db, clock)).toBe(0);
  const all = { repos: ["*"], actions: ["*"] };
  const mine = status(h.db, clock, { identityId: h.ownerId, scopes: all }, new Set());
  expect(mine.nodes[0]!.auth).toEqual(broken);
  const theirs = status(h.db, clock, { identityId: authenticate(h.db, T0, ownerToken(h.db, T0, "third")).identityId, scopes: all }, new Set());
  expect(theirs.nodes.find((n) => n.name === "claude")!.auth).toEqual({ claude: { source: "token", status: "broken" }, codex: { source: "login", status: "ok" } });
  expect(mine.nodes.find((n) => n.name === "spare")!.auth).toBeUndefined();
  expect(hubLines("http://tender.local", { ...mine, nodes: [{ ...mine.nodes[0]!, auth: far }] }, clock)[1]).toEndWith("  auth claude expires 2026-11-17, codex ok");
  expect(hubLines("http://tender.local", mine, clock)[1]).toEndWith("  auth claude broken (/home/r/.claude-tender/oauth-token expired), codex ok");
  for (const bad of [{ claude: { source: "token", status: "expiry" } }, { claude: { source: "token", status: "gone" } }, { Claude: { source: "token", status: "ok" } }, []])
    expect((await renew(again, bad)).status).toBe(400);
});

test("a known expiry alerts again from 3 days before it; a first report inside 3 days alerts once", async () => {
  const h = hubWithWork();
  const DAY = 86_400_000;
  let clock = T0;
  const api = hub(h.db, () => clock);
  const renew = (expires_at: number) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ holds: [], auth: { claude: { source: "token", status: "expiry", expires_at } } }) }));
  const alerts = () => h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'alert.auth_expiry' ORDER BY id").all().map((e) => JSON.parse(e.data).expires_at);
  for (const day of [0, 0.9, 1.5, 1.8]) {
    clock = T0 + day * DAY;
    expect((await renew(T0 + 4 * DAY)).status).toBe(200);
  }
  expect(alerts()).toEqual([T0 + 4 * DAY, T0 + 4 * DAY]);
  await renew(clock + 2 * DAY);
  await renew(clock + 2 * DAY);
  expect(alerts()).toEqual([T0 + 4 * DAY, T0 + 4 * DAY, clock + 2 * DAY]);
});

test("a runner's partial auth report after its restart keeps the agents it leaves out, so a broken agent alerts once", async () => {
  const h = hubWithWork();
  let clock = T0;
  const api = hub(h.db, () => (clock += MIN));
  const renew = (auth: object) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ holds: [], auth }) }));
  const broken: Record<string, AuthState> = { claude: { source: "token", status: "broken", reason: "no token" } };
  for (const auth of [broken, {}, broken, {}, broken]) expect((await renew(auth)).status).toBe(200);
  expect(h.db.query("SELECT 1 FROM events WHERE kind = 'alert.auth_broken'").all()).toHaveLength(1);
  expect(status(h.db, clock, { identityId: h.ownerId, scopes: { repos: ["*"], actions: ["*"] } }, new Set()).nodes[0]!.auth).toEqual(broken);
});

test("a runner's merged auth report holds at most 8 agents: one past that replaces the last, and its leases still renew", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0);
  const renew = (auth: object) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ holds: [], auth }) }));
  const agents = (from: number, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${from + i}`, { source: "token", status: "ok" }]));
  expect((await renew(agents(0, 6))).status).toBe(200);
  expect((await renew(agents(6, 2))).status).toBe(200);
  expect(Object.keys(JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE auth IS NOT NULL").get()!.auth))).toHaveLength(8);
  expect((await renew(agents(8, 1))).status).toBe(200);
  expect(Object.keys(JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE auth IS NOT NULL").get()!.auth))).toEqual(["a8"]);
  expect((await renew(agents(0, 9))).status).toBe(400);
});

test("a paused agent shows its end in status, and a pause stored with no end, which the hub drops once past, still reads paused", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0);
  const renew = (auth: object) => api.fetch(new Request("http://hub.test/v1/renew", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ holds: [], auth }) }));
  const mine = () => status(h.db, T0, { identityId: h.ownerId, scopes: { repos: ["*"], actions: ["*"] } }, new Set());
  expect((await renew({ claude: { source: "token", status: "paused", reason: "usage limit", until: Date.UTC(2026, 10, 1, 2, 30) } })).status).toBe(200);
  expect(hubLines("http://tender.local", mine(), T0)[1]).toEndWith("  auth claude paused until 2026-11-01 02:30 UTC (usage limit)");
  expect((await renew({ claude: { source: "token", status: "paused", reason: "usage limit", until: T0 } })).status).toBe(200);
  expect(mine().nodes[0]!.auth).toEqual({ claude: { source: "token", status: "paused", reason: "usage limit" } });
  expect(hubLines("http://tender.local", mine(), T0)[1]).toEndWith("  auth claude paused (usage limit)");
  expect(authLines({ agents: { claude: { source: "token", status: "paused", reason: "usage limit" } }, forge: { name: "github", ok: true } })[0]).toBe("auth claude token  paused (usage limit)");

  const secret = `ghp_${"a".repeat(36)}`;
  expect((await renew({ claude: { source: "token", status: "broken", reason: `rejected ${secret}` }, codex: { source: "login", status: "paused", reason: `limit ${secret}`, until: T0 + 60_000 } })).status).toBe(200);
  expect(JSON.stringify(mine().nodes[0]!.auth)).not.toContain(secret);
});

test("a node shows when it last asked for work, from its first claim-next this hub run", async () => {
  const h = hubWithWork();
  const api = hub(h.db, () => T0 + MIN);
  const get = async (path: string) => (await api.fetch(new Request(`http://hub${path}`, { headers: { authorization: `Bearer ${h.owner}` } }))).json();
  const pull = async (body: object) => (await api.fetch(new Request("http://hub/v1/claim-next", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": JSON.stringify(body) }, body: JSON.stringify(body) }))).status;
  expect(await pull({ max: 0 })).toBe(400);
  const before = await get("/v1/status");
  expect(before.nodes[0]).not.toHaveProperty("last_pull_at");
  expect(await pull({})).toBe(204);
  const after = await get("/v1/status");
  expect(after.nodes[0]).toMatchObject({ name: "claude", last_pull_at: T0 + MIN });
  const { last_pull_at: _, ...claude } = after.nodes[0];
  expect({ ...after, nodes: [claude, ...after.nodes.slice(1)] }).toEqual(before);
});

test("tender status asks for the queue and prints a line per repo with waiting work", async () => {
  const h = hubWithWork();
  propose(h.db, T0, h.agentId, { repo: "acme/web", title: "Waits" });
  propose(h.db, T0 + MIN, h.agentId, { repo: "acme/web", title: "Waits too" });
  const api = hub(h.db, () => T0 + 3 * MIN);
  const node = { hub: "http://hub.test", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, `${h.owner}\n`);
  const urls: string[] = [];
  const io = { fetch: ((r: Request) => (urls.push(r.url), api.fetch(r))) as typeof fetch };
  const lines = hubLines(node.hub, await hubStatus(io, node, false, true), T0 + 3 * MIN);
  expect(lines.filter((l) => l.startsWith("queue"))).toEqual(["queue acme/web  2 ready  oldest 3m"]);
  await hubStatus(io, node);
  expect(urls).toEqual(["http://hub.test/v1/status?queue=1", "http://hub.test/v1/status"]);
});
