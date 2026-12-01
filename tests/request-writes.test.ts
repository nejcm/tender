import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { memoryDb, openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, ownerToken } from "../src/hub/auth";
import { heartbeat } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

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
