import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { memoryDb, openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, issue, join as redeem, newAgent, ownerToken, OWNER_LIFE, used } from "../src/hub/auth";
import { enroll, GONE, newPool } from "../src/hub/pools";
import { claim, heartbeat, propose } from "../src/hub/tasks";
import { refusal, root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);

test("a request that finishes after a later one moves neither its token's idle window nor its heartbeat back", () => {
  const db = memoryDb();
  const token = ownerToken(db, T0, "nejc");
  const me = authenticate(db, T0 + 20_000, token);
  heartbeat(db, T0 + 20_000, me.identityId);
  const seen = () => db.query("SELECT t.last_used_at, t.idle_expires_at, i.last_seen_at FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ?").get(me.tokenId);
  const after = seen();
  authenticate(db, T0 + 10_000, token);
  used(db, T0 + 10_000, me.tokenId);
  heartbeat(db, T0 + 10_000, me.identityId);
  expect(seen()).toEqual(after);
  expect(after).toMatchObject({ last_used_at: T0 + 20_000, last_seen_at: T0 + 20_000 });
});

test("a refused token never waits for another writer's lock", async () => {
  const file = join(root, "hub.db");
  const db = openHubDb(file);
  const other = new Database(file);
  other.run("BEGIN IMMEDIATE");
  const start = performance.now();
  const res = await hub(db, () => T0).fetch(new Request("http://hub/v1/tasks", { headers: { authorization: "Bearer nope" } }));
  expect(res.status).toBe(401);
  expect(performance.now() - start).toBeLessThan(1000);
  other.run("COMMIT");
  other.close();
  db.close();
});

const rig = (version?: string) => {
  const file = join(root, "hub.db");
  const db = openHubDb(file);
  const other = new Database(file);
  const clock = { at: T0 };
  ownerToken(db, T0, "nejc");
  const { token: agent, agentId } = redeem(db, T0, newAgent(db, T0, "runner"));
  const api = hub(db, () => clock.at, [], undefined, { version });
  let n = 0;
  const call = async (token: string, method: string, path: string, body?: object, headers: Record<string, string> = {}) =>
    (await api.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}`, ...headers }, body: body && JSON.stringify(body) }))).status;
  const times = (token: string) => db.query<{ used: number; seen: number | null; idle: number }, [number]>("SELECT t.last_used_at AS used, i.last_seen_at AS seen, t.idle_expires_at - t.last_used_at AS idle FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ?").get(authenticate(db, clock.at, token, false).tokenId)!;
  // Another connection sees `data_version` move only when this one commits a change.
  const changes = () => other.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  const commits = async (f: () => Promise<number>) => {
    const before = changes();
    return [await f(), changes() !== before];
  };
  return { db, clock, agentId, agent, call, times, commits };
};

test("a request commits its last use only once the saved one is 10 s old; a write that stores its answer saves it exactly", async () => {
  const h = rig();
  const { idle } = h.times(h.agent);
  const read = () => h.commits(() => h.call(h.agent, "GET", "/v1/tasks"));
  const pull = () => h.commits(() => h.call(h.agent, "POST", "/v1/claim-next", {}));
  // The token is new, its identity never heard from.
  expect([await read(), h.times(h.agent)]).toEqual([[200, true], { used: T0, seen: T0, idle }]);
  h.clock.at = T0 + 9_999;
  expect([await read(), await pull(), h.times(h.agent)]).toEqual([[200, false], [204, false], { used: T0, seen: T0, idle }]);
  h.clock.at = T0 + 10_000;
  expect([await read(), h.times(h.agent)]).toEqual([[200, true], { used: T0 + 10_000, seen: T0 + 10_000, idle }]);
  h.clock.at = T0 + 10_001;
  expect(await h.call(h.agent, "POST", "/v1/renew", { holds: [] })).toBe(200);
  expect(h.times(h.agent)).toEqual({ used: T0 + 10_001, seen: T0 + 10_001, idle });
});

test("a token and its identity are each saved when their own time is old", async () => {
  const h = rig();
  h.clock.at = T0 + 60_000;
  const second = issue(h.db, h.clock.at, h.agentId, OWNER_LIFE).token;
  heartbeat(h.db, T0, h.agentId);
  await h.call(second, "GET", "/v1/tasks");
  expect(h.times(second)).toMatchObject({ used: T0 + 60_000, seen: T0 + 60_000 });
  h.clock.at = T0 + 61_000;
  await h.call(h.agent, "GET", "/v1/tasks");
  expect(h.times(h.agent)).toMatchObject({ used: T0 + 61_000, seen: T0 + 61_000 });
});

test("a session token's write saves its own last use, never its runner's heartbeat, and neither from a skewed call", async () => {
  const h = rig("0.30.2");
  const { task, attemptId } = claim(h.db, T0, h.agentId, propose(h.db, T0, 1, { repo: "acme/web", title: "t" }).task.id, { tokenId: authenticate(h.db, T0, h.agent, false).tokenId });
  const session = issue(h.db, T0, h.agentId, OWNER_LIFE, null, undefined, attemptId).token;
  const say = (version: string) => h.call(session, "POST", `/v1/tasks/T-${task.id}/messages`, { kind: "status", body: "on it" }, { "tender-version": version });
  h.clock.at = T0 + 20_000;
  expect([await say("0.29.0"), h.times(session)]).toMatchObject([200, { used: T0, seen: null }]);
  expect([await say("0.30.2"), h.times(session)]).toMatchObject([200, { used: T0 + 20_000, seen: null }]);
});

test("a full pool never evicts an instance whose last request, a renew just after another, still holds a claim", async () => {
  const h = rig();
  const secret = newPool(h.db, T0, "pods", undefined, { max: 1 });
  const pod = enroll(h.db, T0, secret, "pod-a");
  const { task, attemptId, fence } = claim(h.db, T0, pod.agentId, propose(h.db, T0, 1, { repo: "acme/web", title: "t" }).task.id, { tokenId: authenticate(h.db, T0, pod.token, false).tokenId });
  h.clock.at = T0 + 60_000;
  await h.call(pod.token, "GET", "/v1/tasks");
  h.clock.at = T0 + 65_000;
  expect(await h.call(pod.token, "POST", "/v1/renew", { holds: [{ task: `T-${task.id}`, attempt_id: attemptId, fence }] })).toBe(200);
  expect(refusal(() => enroll(h.db, T0 + 65_000 + GONE - 1, secret, "pod-b"))).toBe("409 pool_full");
  expect(refusal(() => enroll(h.db, T0 + 65_000 + GONE, secret, "pod-b"))).toBe("accepted");
});
