import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { append, tx } from "../db";
import { ALL, createIdentity, type Grant, hash, HubError, issue, NAME, narrowed, ownerNamed, runnerNameFree } from "./auth";
import { scoped } from "./presence";
import { fence, LEASE, ORPHAN_GRACE } from "./tasks";

const DAY = 24 * 3_600_000;
/** An instance token: each runner call (a minute apart at most) restarts its idle day; enrolling again replaces it. */
const INSTANCE_LIFE = { idle: DAY, ttl: 365 * DAY };
/** An instance silent this long has stopped its sessions and lost its claims, so a full pool gives its slot to a new one. */
export const GONE = LEASE + ORPHAN_GRACE;
type PoolGrant = Pick<Grant, "repos" | "kinds" | "labels"> & { max: number };

/** SQL: identity `i` is a live instance as of parameter `at`: enabled, with a token not revoked or expired. */
export const alive = (at: string) => `i.disabled_at IS NULL AND EXISTS (SELECT 1 FROM tokens t WHERE t.identity_id = i.id AND t.attempt_id IS NULL AND t.revoked_at IS NULL AND t.idle_expires_at > ${at} AND t.expires_at > ${at})`;

/** SQL: `alive`, and heard from within `GONE`, so a pod scaled down is not listed for its token's idle day. */
export const listed = (at: string) => `${alive(at)} AND i.last_seen_at > ${at} - ${GONE}`;

const revokeTokens = (db: Database, at: number, id: number) => db.query<{ id: number }, [number, number]>("UPDATE tokens SET revoked_at = ?2 WHERE identity_id = ?1 AND attempt_id IS NULL AND revoked_at IS NULL AND idle_expires_at > ?2 AND expires_at > ?2 RETURNING id").all(id, at).map((r) => r.id);

/** Local bootstrap on the hub host: a secret for a new pool `name` of `owner` (default: the only human) that enrolls up to `max` live runner instances, their tokens scoped by `g`. */
export function newPool(db: Database, at: number, name: string, owner: string | undefined, { max, ...g }: PoolGrant) {
  if (!NAME.test(name)) throw new HubError("bad_name", 400, `${JSON.stringify(name)}: a name is 1-64 letters, digits, '_', '.' or '-'`);
  if (!Number.isSafeInteger(max) || max < 1) throw new HubError("bad_request", 400, "max must be 1 or more");
  return tx(db, () => {
    const ownerId = ownerNamed(db, owner);
    if (db.query("SELECT 1 FROM pools WHERE lower(name) = lower(?) AND revoked_at IS NULL").get(name)) throw new HubError("pool_exists", 409, `pool ${name} exists; revoke it first`);
    runnerNameFree(db, name);
    const secret = `tdp_${randomBytes(24).toString("base64url")}`;
    const id = Number(db.run("INSERT INTO pools (name, owner_id, secret_hash, scopes, max_instances, created_at) VALUES (?, ?, ?, ?, ?, ?)", [name, ownerId, hash(secret), JSON.stringify(narrowed(g) ?? ALL), max, at]).lastInsertRowid);
    append(db, { at, actorId: ownerId, kind: "pool.created", subjectType: "pool", subjectId: id, payload: { name, max, ...g } });
    return secret;
  });
}

/** Trades a pool secret for a token of the pool's instance `name`, an agent of the pool's owner keyed by pool and name, created if missing; enrolling an instance again replaces its token. A full pool frees the slot of its longest-silent instance only once it is `GONE`, else refuses. */
export function enroll(db: Database, at: number, secret: string, name: string) {
  if (!NAME.test(name)) throw new HubError("bad_name", 400, `${JSON.stringify(name)}: an instance name is 1-64 letters, digits, '_', '.' or '-'`);
  return tx(db, () => {
    const pool = db.query<{ id: number; name: string; owner_id: number; scopes: string; max_instances: number }, [string]>("SELECT id, name, owner_id, scopes, max_instances FROM pools WHERE secret_hash = ? AND revoked_at IS NULL").get(hash(secret));
    if (!pool) throw new HubError("pool_secret_invalid", 401, "pool secret unknown or revoked");
    const found = db.query<{ id: number; disabled_at: number | null }, [number, string]>("SELECT id, disabled_at FROM identities WHERE pool_id = ? AND name = ?").get(pool.id, name);
    if (found && found.disabled_at !== null) throw new HubError("instance_revoked", 403, `instance ${name} of pool ${pool.name} is revoked`);
    const id = found?.id ?? createIdentity(db, at, "agent", name, pool.owner_id, pool.id);
    db.run("UPDATE identities SET last_seen_at = ? WHERE id = ?", [at, id]);
    const replaced = revokeTokens(db, at, id);
    const live = db.query<{ id: number; name: string; last_seen_at: number | null }, [number, number, number]>(`SELECT i.id, i.name, i.last_seen_at FROM identities i WHERE i.pool_id = ?1 AND i.id <> ?3 AND ${alive("?2")} ORDER BY ifnull(i.last_seen_at, 0), i.id`).all(pool.id, at, id);
    const over = live.length - pool.max_instances + 1;
    const gone = live.filter((i) => (i.last_seen_at ?? 0) <= at - GONE).slice(0, Math.max(0, over));
    if (gone.length < over) throw new HubError("pool_full", 409, `pool ${pool.name} has its ${pool.max_instances} live instances; one frees its slot once silent for ${GONE / 60_000} minutes`);
    for (const g of gone) append(db, { at, actorId: id, kind: "pool.evicted", subjectType: "identity", subjectId: g.id, payload: { pool: pool.name, name: g.name, token_ids: revokeTokens(db, at, g.id), orphaned: fence(db, at, g.id) } });
    const t = issue(db, at, id, INSTANCE_LIFE, crypto.randomUUID(), JSON.parse(pool.scopes));
    append(db, { at, actorId: id, kind: "agent.joined", subjectType: "identity", subjectId: id, payload: { token_id: t.id, replaced, pool: pool.name } });
    return { token: t.token, agentId: id };
  });
}

/** Local bootstrap on the hub host: revokes instance `instance` of pool `name`, or with none the pool's secret and every instance, and orphans their claims (see `fence`). */
export function revokePool(db: Database, at: number, name: string, instance?: string) {
  tx(db, () => {
    const pool = db.query<{ id: number; owner_id: number }, [string]>("SELECT id, owner_id FROM pools WHERE name = ? AND revoked_at IS NULL").get(name);
    if (!pool) throw new HubError("not_found", 404, `no pool ${name}`);
    const ids = db.query<{ id: number }, [number, string | null, number]>("UPDATE identities SET disabled_at = ifnull(disabled_at, ?3) WHERE pool_id = ?1 AND (?2 IS NULL OR name = ?2) RETURNING id").all(pool.id, instance ?? null, at);
    if (instance !== undefined && !ids.length) throw new HubError("not_found", 404, `no instance ${instance} in pool ${name}`);
    if (instance === undefined) db.run("UPDATE pools SET revoked_at = ? WHERE id = ?", [at, pool.id]);
    const orphaned = ids.flatMap((r) => fence(db, at, r.id));
    append(db, { at, actorId: pool.owner_id, kind: "pool.revoked", subjectType: "pool", subjectId: pool.id, payload: { name, ...(instance !== undefined && { instance }), identity_ids: ids.map((r) => r.id), orphaned } });
  });
}

/** Each pool not revoked, with its live instances. */
export function pools(db: Database, at: number) {
  return db
    .query<{ id: number; name: string; owner: string; scopes: string; max: number }, []>("SELECT p.id, p.name, o.name AS owner, p.scopes, p.max_instances AS max FROM pools p JOIN identities o ON o.id = p.owner_id WHERE p.revoked_at IS NULL ORDER BY p.name")
    .all()
    .map(({ id, scopes, ...p }) => ({ ...p, scopes: JSON.parse(scopes) as typeof ALL, instances: db.query<{ name: string; last_seen_at: number | null }, [number, number]>(`SELECT i.name, i.last_seen_at FROM identities i WHERE i.pool_id = ?1 AND ${listed("?2")} ORDER BY i.name`).all(id, at) }));
}

/** The live instances of pools that human `me` owns or whose repos meet `repos`, most recently seen first; at most 500. */
export const instances = (db: Database, at: number, me: number | null, repos: string[]) =>
  db
    .query<{ name: string; owner: string; pool: string; last_seen_at: number | null }, [number, string, number, number]>(
      `SELECT i.name, o.name AS owner, p.name AS pool, i.last_seen_at FROM identities i JOIN pools p ON p.id = i.pool_id JOIN identities o ON o.id = p.owner_id
       WHERE ${listed("?4")} AND (p.owner_id = ?3 OR ?1 OR EXISTS (SELECT 1 FROM json_each(p.scopes, '$.repos') r WHERE r.value = '*' OR r.value IN (SELECT value FROM json_each(?2))))
       ORDER BY i.last_seen_at DESC, i.name LIMIT 500`,
    )
    .all(...scoped(repos), me ?? 0, at);
