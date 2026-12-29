import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { memoryDb, openHubDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, newAgent, ownerToken, revokeToken } from "../src/hub/auth";
import { enroll, newPool } from "../src/hub/pools";
import { GONE } from "../src/protocol";
import { claim, heartbeat, propose } from "../src/hub/tasks";
import { refusal, root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);

test("a request that finishes after a later one moves neither its token's idle window nor its heartbeat back", () => {
  const db = memoryDb();
  const token = ownerToken(db, T0, "nejc");
  const me = authenticate(db, T0 + 10, token);
  heartbeat(db, T0 + 10, me.identityId);
  const seen = () => db.query("SELECT t.last_used_at, t.idle_expires_at, i.last_seen_at FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ?").get(me.tokenId);
  const after = seen();
  authenticate(db, T0 + 5, token);
  heartbeat(db, T0 + 5, me.identityId);
  expect(seen()).toEqual(after);
  expect(after).toMatchObject({ last_used_at: T0 + 10, last_seen_at: T0 + 10 });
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

const [NORMAL, FULL] = [1, 2];
const mode = (db: Database) => db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous;
const send = async (api: ReturnType<typeof hub>, token: string, method: string, path: string, body?: object) =>
  (await api.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }))).status;

test("only a request's last use and an ack commit without waiting for the disk, and the store syncs again after each, refused or not", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { token } = redeem(db, T0, newAgent(db, T0, "runner"));
  propose(db, T0, 1, { repo: "acme/web", title: "t" });
  // SQLite keeps one mode for a whole transaction, so a write's mode is its commit's.
  const written = new Map<string, number[]>();
  const run = db.run.bind(db);
  db.run = ((sql: string, ...a: never[]) => {
    const table = /^(?:UPDATE|INSERT INTO|DELETE FROM) (\w+)/.exec(sql)?.[1];
    if (table) written.set(table, [...new Set([...(written.get(table) ?? []), mode(db)])]);
    return run(sql, ...a);
  }) as typeof db.run;
  const api = hub(db, () => T0);
  const modes = async (method: string, path: string, body?: object, by = api) => {
    written.clear();
    return [await send(by, token, method, path, body), Object.fromEntries(written), mode(db)];
  };
  const touch = { tokens: [NORMAL], identities: [NORMAL] };
  expect(await modes("GET", "/v1/tasks")).toEqual([200, touch, FULL]);
  expect(await modes("POST", "/v1/ack", { event_id: 1 })).toEqual([200, { ...touch, read_positions: [NORMAL], idempotency: [NORMAL] }, FULL]);
  expect(await modes("POST", "/v1/ack", { event_id: 999 })).toEqual([400, { ...touch, idempotency: [NORMAL] }, FULL]);
  expect(await modes("POST", "/v1/renew", { holds: [] })).toEqual([200, { tokens: [NORMAL], identities: [NORMAL, FULL], idempotency: [FULL] }, FULL]);
  expect(await modes("POST", "/v1/claim-next", {})).toMatchObject([200, { tokens: [NORMAL], attempts: [FULL], idempotency: [FULL] }, FULL]);
  // The third clock read is the last use's own, under the write lock: a concurrent revoke lands just before it.
  const { identityId, tokenId } = authenticate(db, T0, token, false);
  let reads = 0;
  const revoking = hub(db, () => (++reads === 3 && revokeToken(db, T0, identityId, tokenId), T0));
  expect(await modes("GET", "/v1/tasks", undefined, revoking)).toMatchObject([401, {}, FULL]);
  expect(reads).toBe(3);
});

test("a last use saved inside another transaction leaves its commit synced", () => {
  const db = memoryDb();
  const token = ownerToken(db, T0, "nejc");
  expect(tx(db, () => (authenticate(db, T0 + 10, token), mode(db)))).toBe(FULL);
  expect(db.query("SELECT last_used_at FROM tokens").get()).toEqual({ last_used_at: T0 + 10 });
});

test("a full pool keeps the slot of an instance until the claim its last request renewed has lapsed", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const secret = newPool(db, T0, "pods", undefined, { max: 1 });
  const pod = enroll(db, T0, secret, "pod-a");
  const { task, attemptId, fence } = claim(db, T0, pod.agentId, propose(db, T0, 1, { repo: "acme/web", title: "t" }).task.id, { tokenId: authenticate(db, T0, pod.token, false).tokenId });
  const at = T0 + 60_000;
  expect(await send(hub(db, () => at), pod.token, "POST", "/v1/renew", { holds: [{ task: `T-${task.id}`, attempt_id: attemptId, fence }] })).toBe(200);
  expect(refusal(() => enroll(db, at + GONE - 1, secret, "pod-b"))).toBe("409 pool_full");
  expect(refusal(() => enroll(db, at + GONE, secret, "pod-b"))).toBe("accepted");
});
