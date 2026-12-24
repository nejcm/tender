import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { append, tx } from "../db";
import { userKey } from "../trackers";

export type Kind = "human" | "agent" | "node" | "adapter";
export type Trust = "owner" | "allowlisted" | "other";
/** `claim: "reserved"`: the token claims only tasks reserved for its owner (an interactive node); `kinds` and `labels`: only tasks of one of those kinds, carrying one of those labels. */
export type Scopes = { repos: string[]; actions: string[]; claim?: "reserved"; kinds?: string[]; labels?: string[] };
/** How a join code's token is scoped: `force` replaces a live session, `interactive` claims only reserved tasks, the rest narrow `Scopes`. */
export type Grant = { force?: boolean; interactive?: boolean; repos?: string[]; kinds?: string[]; labels?: string[] };
/** A session token's claim: the one (task, attempt, fence) it acts for. */
export type Bound = { taskId: number; attemptId: number; fence: number };
export type Caller = { tokenId: number; identityId: number; kind: Kind; ownerId: number | null; scopes: Scopes; sessionKey: string | null; bound: Bound | null };

/** A refused hub request: `code` for clients, `status` for the HTTP answer. */
export class HubError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly extra?: object,
  ) {
    super(message);
  }
}

/** A refusal for going over a limit: `429` with `Retry-After` in seconds, never stored for an idempotent replay. */
export class Limited extends HubError {
  constructor(
    readonly retryAfter: number,
    message: string,
  ) {
    super("rate_limited", 429, message);
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const OWNER_LIFE = { idle: 90 * DAY, ttl: 365 * DAY };
export const SESSION_LIFE = { idle: 30 * DAY, ttl: 365 * DAY };
export const JOIN_TTL = HOUR;
export const ALL: Scopes = { repos: ["*"], actions: ["*"] };
export const NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;
const LIVE = "identity_id = ?1 AND session_key IS NOT NULL AND revoked_at IS NULL AND idle_expires_at > ?2 AND expires_at > ?2";

// Secrets are 120+ random bits, so a plain sha256 is enough to keep them out of the db.
export const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const identity = (db: Database, id: number) => db.query<{ kind: Kind; owner_id: number | null; pool_id: number | null }, [number]>("SELECT kind, owner_id, pool_id FROM identities WHERE id = ?").get(id);
// Agents match in any case, as runner names are unique that way; humans match exactly, as `ownerNamed` does.
const named = (db: Database, kind: Kind, name: string, ownerId: number | null) =>
  db.query<{ id: number }, [string, number, string]>("SELECT id FROM identities WHERE kind = ?1 AND ifnull(owner_id, 0) = ?2 AND (name = ?3 OR (kind = 'agent' AND lower(name) = lower(?3))) AND pool_id IS NULL").get(kind, ownerId ?? 0, name)?.id;
/** SQL: an agent outside a pool or a live pool is named `?1` in any case, so a `runner:` label of that name routes to it. */
export const RUNNER_NAMED = "SELECT 1 FROM identities WHERE kind = 'agent' AND pool_id IS NULL AND lower(name) = lower(?1) UNION ALL SELECT 1 FROM pools WHERE revoked_at IS NULL AND lower(name) = lower(?1)";
/** Refuses `name` as a new runner name when `RUNNER_NAMED` finds it. */
export function runnerNameFree(db: Database, name: string) {
  if (db.query(RUNNER_NAMED).get(name)) throw new HubError("name_taken", 409, `runner name ${name} is taken by another agent or pool on this hub; runner names are unique in any case`);
}

export function issue(db: Database, at: number, identityId: number, life: { idle: number; ttl: number }, sessionKey: string | null = null, scopes: Scopes = ALL, attemptId: number | null = null) {
  // Attempt-bound session tokens stay tdr_ so a runner holding a tdo_ owner token keeps its sessions writing.
  const token = `${attemptId === null && identity(db, identityId)?.kind === "human" ? "tdo" : "tdr"}_${randomBytes(32).toString("base64url")}`;
  const row = db.run("INSERT INTO tokens (identity_id, hash, scopes, session_key, attempt_id, created_at, last_used_at, idle_expires_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [identityId, hash(token), JSON.stringify(scopes), sessionKey, attemptId, at, at, at + life.idle, at + life.ttl]);
  return { id: Number(row.lastInsertRowid), token };
}

/** Adds an identity; an agent's `ownerId` must be a human. */
export function createIdentity(db: Database, at: number, kind: Kind, name: string, ownerId: number | null = null, poolId: number | null = null) {
  if (!NAME.test(name)) throw new HubError("bad_name", 400, `${JSON.stringify(name)}: a name is 1-64 letters, digits, '_', '.' or '-'`);
  return tx(db, () => {
    if (ownerId !== null && identity(db, ownerId)?.kind !== "human") throw new HubError("bad_owner", 400, `owner ${ownerId} is not a human`);
    if (kind === "agent" && poolId === null) runnerNameFree(db, name);
    const id = Number(db.run("INSERT INTO identities (kind, name, owner_id, pool_id, created_at) VALUES (?, ?, ?, ?, ?)", [kind, name, ownerId, poolId, at]).lastInsertRowid);
    append(db, { at, actorId: ownerId, kind: "identity.created", subjectType: "identity", subjectId: id, payload: { kind, name, owner_id: ownerId, ...(poolId !== null && { pool_id: poolId }) } });
    return id;
  });
}

/** Local bootstrap on the hub host: a new token for the human `name`, created if missing. */
export function ownerToken(db: Database, at: number, name: string) {
  return tx(db, () => {
    const id = named(db, "human", name, null) ?? createIdentity(db, at, "human", name);
    const t = issue(db, at, id, OWNER_LIFE);
    append(db, { at, actorId: id, kind: "token.issued", subjectType: "identity", subjectId: id, payload: { token_id: t.id } });
    return t.token;
  });
}

/** `ALL` narrowed by `g`; null when `g` narrows nothing. */
export const narrowed = ({ interactive, repos, kinds, labels }: Grant): Scopes | null =>
  repos || interactive || kinds || labels ? { ...ALL, ...(repos && { repos }), ...(interactive && { claim: "reserved" as const }), ...(kinds && { kinds }), ...(labels && { labels }) } : null;

/** A single-use join code for agent `agentId`, minted by its owner, its token scoped by `g`. */
export function mintJoinCode(db: Database, at: number, by: number, agentId: number, g: Grant = {}) {
  const { force = false, interactive = false, repos, kinds, labels } = g;
  const scopes = narrowed(g);
  return tx(db, () => {
    const agent = identity(db, agentId);
    if (agent?.kind !== "agent" || agent.owner_id !== by) throw new HubError("forbidden", 403, `only the owner of agent ${agentId} can mint its join code`);
    if (agent.pool_id !== null) throw new HubError("forbidden", 403, `agent ${agentId} is a pool instance; it enrolls with its pool's secret`);
    const code = `tdj_${randomBytes(15).toString("base64url")}`;
    db.run("INSERT INTO join_codes (code_hash, agent_id, created_by, force, expires_at, scopes) VALUES (?, ?, ?, ?, ?, ?)", [hash(code), agentId, by, force ? 1 : 0, at + JOIN_TTL, scopes && JSON.stringify(scopes)]);
    append(db, { at, actorId: by, kind: "join_code.created", subjectType: "identity", subjectId: agentId, payload: { force, interactive, ...(repos && { repos }), ...(kinds && { kinds }), ...(labels && { labels }), expires_at: at + JOIN_TTL } });
    return code;
  });
}

/** The human `owner`, or the only human when `owner` is undefined. */
export function ownerNamed(db: Database, owner?: string) {
  const humans = db.query<{ id: number; name: string }, []>("SELECT id, name FROM identities WHERE kind = 'human'").all();
  const match = owner === undefined ? humans : humans.filter((h) => h.name === owner);
  if (match.length !== 1) throw new HubError("bad_owner", 400, owner !== undefined ? `no owner named ${owner}` : humans.length ? "more than one owner; pass --owner <name>" : "no owner yet; run `tender hub owner-token <name>` first");
  return match[0]!.id;
}

/** Local bootstrap on the hub host: a join code for agent `name` of `owner` (default: the only human), created if missing. */
export function newAgent(db: Database, at: number, name: string, owner?: string, g: Grant = {}) {
  return tx(db, () => {
    const ownerId = ownerNamed(db, owner);
    return mintJoinCode(db, at, ownerId, named(db, "agent", name, ownerId) ?? createIdentity(db, at, "agent", name, ownerId), g);
  });
}

// The agent outside a pool, or the human, called `name`; an agent's name is unique hub-wide in any case, so it needs no owner.
const holderOf = (db: Database, kind: "human" | "agent", name: string) =>
  db.query<{ id: number; owner_id: number | null }, [string, string]>("SELECT id, owner_id FROM identities WHERE kind = ?1 AND pool_id IS NULL AND (name = ?2 OR (kind = 'agent' AND lower(name) = lower(?2)))").get(kind, name);

/** Local bootstrap on the hub host: revokes every token of the agent or human `name`, and an agent's unused join codes; returns how many live tokens that ended, not counting its claims' session tokens. The identity stays, so it can be given a new token. */
export function revokeTokensOf(db: Database, at: number, kind: "human" | "agent", name: string) {
  return tx(db, () => {
    const holder = holderOf(db, kind, name);
    if (!holder) throw new HubError("not_found", 404, `no ${kind === "human" ? "owner" : "agent"} ${name}`);
    const live = db.query<{ id: number }, [number, number]>("SELECT id FROM tokens WHERE identity_id = ?1 AND attempt_id IS NULL AND revoked_at IS NULL AND idle_expires_at > ?2 AND expires_at > ?2").all(holder.id, at);
    for (const t of live) revokeToken(db, at, holder.owner_id ?? holder.id, t.id);
    // Left unrevoked, a claim's session token would work again once a new token of the identity renews the claim.
    db.run("UPDATE tokens SET revoked_at = ?2 WHERE identity_id = ?1 AND attempt_id IS NOT NULL AND revoked_at IS NULL", [holder.id, at]);
    // 0, not `at`: a join may have read its clock before this commits.
    db.run("UPDATE join_codes SET expires_at = 0 WHERE agent_id = ? AND used_at IS NULL", [holder.id]);
    return live.length;
  });
}

/** Trades a join code for a session token of its agent; refused while the agent has a live session, unless the code was minted with `force`. */
export function join(db: Database, at: number, code: string) {
  return tx(db, () => {
    const row = db
      .query<{ agent_id: number; force: number; scopes: string | null }, [string, number]>("SELECT j.agent_id, j.force, j.scopes FROM join_codes j JOIN identities i ON i.id = j.agent_id WHERE j.code_hash = ? AND j.used_at IS NULL AND j.expires_at > ? AND i.disabled_at IS NULL AND i.pool_id IS NULL")
      .get(hash(code), at);
    if (!row) throw new HubError("join_code_invalid", 401, "join code unknown, used or expired");
    const replaced = db.query<{ id: number }, [number, number]>(`SELECT id FROM tokens WHERE ${LIVE}`).all(row.agent_id, at).map((r) => r.id);
    if (replaced.length && !row.force) throw new HubError("session_live", 409, `agent ${row.agent_id} already has a live session; its owner can mint a code with --force`);
    db.run(`UPDATE tokens SET revoked_at = ?2 WHERE ${LIVE}`, [row.agent_id, at]);
    db.run("UPDATE join_codes SET used_at = ? WHERE code_hash = ?", [at, hash(code)]);
    const t = issue(db, at, row.agent_id, SESSION_LIFE, crypto.randomUUID(), row.scopes ? JSON.parse(row.scopes) : ALL);
    append(db, { at, actorId: row.agent_id, kind: "agent.joined", subjectType: "identity", subjectId: row.agent_id, payload: { token_id: t.id, replaced } });
    return { token: t.token, agentId: row.agent_id };
  });
}

/** SQL: whether a forced join of identity `?1` replaced its token `?2`. */
export const REPLACED = "SELECT 1 FROM events e, json_each(e.data, '$.replaced') r WHERE e.kind = 'agent.joined' AND e.subject_type = 'identity' AND e.subject_id = ? AND r.value = ?";

// Lets a client tell a session replaced by a forced join (`token_replaced`) from a revoked token or identity and from an unknown or expired one.
function refusal(db: Database, tokenHash: string) {
  const t = db.query<{ id: number; identity_id: number; revoked_at: number | null; disabled_at: number | null }, [string]>("SELECT t.id, t.identity_id, ifnull(t.revoked_at, p.revoked_at) AS revoked_at, i.disabled_at FROM tokens t JOIN identities i ON i.id = t.identity_id LEFT JOIN attempts a ON a.id = t.attempt_id LEFT JOIN tokens p ON p.id = a.token_id WHERE t.hash = ?").get(tokenHash);
  const replaced = () => db.query(REPLACED).get(t!.identity_id, t!.id);
  if (t?.revoked_at != null && replaced()) return new HubError("token_replaced", 401, "token replaced by a newer session of its agent");
  if (t && (t.revoked_at !== null || t.disabled_at !== null)) return new HubError("token_revoked", 401, "token or its identity revoked");
  return new HubError("token_invalid", 401, "token unknown or expired");
}

/** The caller behind bearer `token` at `clock`'s time, refused once it is unknown, revoked, replaced, idle too long, past its absolute expiry or its identity disabled; each use restarts the idle window, except a `touch` of false. */
export function authenticate(db: Database, clock: number | (() => number), token: string, touch?: ((c: Caller, at: number) => void) | false): Caller {
  const time = typeof clock === "number" ? () => clock : clock;
  let at = time();
  const live = () =>
    db
      .query<{ id: number; identity_id: number; kind: Kind; owner_id: number | null; scopes: string; session_key: string | null; attempt_id: number | null; task_id: number; fence: number }, [string, number]>(
        "SELECT t.id, t.identity_id, i.kind, i.owner_id, t.scopes, t.session_key, t.attempt_id, a.task_id, a.fence FROM tokens t JOIN identities i ON i.id = t.identity_id LEFT JOIN attempts a ON a.id = t.attempt_id LEFT JOIN tokens p ON p.id = a.token_id WHERE t.hash = ?1 AND t.revoked_at IS NULL AND t.idle_expires_at > ?2 AND t.expires_at > ?2 AND i.disabled_at IS NULL AND (t.attempt_id IS NULL OR (a.id IS NOT NULL AND a.ended_at IS NULL AND p.revoked_at IS NULL AND p.idle_expires_at > ?2 AND p.expires_at > ?2))",
      )
      .get(hash(token), at);
  const row = live();
  if (!row) throw refusal(db, hash(token));
  const caller: Caller = { tokenId: row.id, identityId: row.identity_id, kind: row.kind, ownerId: row.owner_id, scopes: JSON.parse(row.scopes), sessionKey: row.session_key, bound: row.attempt_id === null ? null : { taskId: row.task_id, attemptId: row.attempt_id, fence: row.fence } };
  // Only a known token takes the write lock, and its writes commit as one; a slow request never moves the idle window back.
  if (touch !== false)
    tx(db, () => {
      // Read again under the write lock: the wait for it may outlast the token's idle window, and another process (a `pool revoke`) may have revoked it.
      at = Math.max(at, time());
      if (!live()) throw refusal(db, hash(token));
      db.run("UPDATE tokens SET idle_expires_at = ?1 + idle_expires_at - last_used_at, last_used_at = ?1 WHERE id = ?2 AND last_used_at < ?1", [at, row.id]);
      touch?.(caller, at);
    });
  return caller;
}

/** Revokes token `tokenId`; allowed for its own identity and that identity's owner. */
export function revokeToken(db: Database, at: number, by: number, tokenId: number) {
  tx(db, () => {
    const t = db.query<{ identity_id: number; owner_id: number | null }, [number]>("SELECT t.identity_id, i.owner_id FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ?").get(tokenId);
    if (!t || (by !== t.identity_id && by !== t.owner_id)) throw new HubError("forbidden", 403, `identity ${by} cannot revoke token ${tokenId}`);
    if (db.run("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [at, tokenId]).changes === 0) return;
    append(db, { at, actorId: by, kind: "token.revoked", subjectType: "identity", subjectId: t.identity_id, payload: { token_id: tokenId } });
  });
}

/** Maps a tracker user (compared as that tracker's adapter normalizes it) to an identity with the trust its comments carry. */
export function linkExternal(db: Database, at: number, by: number, identityId: number, tracker: string, user: string, trust: Trust) {
  const externalUserId = userKey(tracker, user);
  tx(db, () => {
    if (!identity(db, identityId)) throw new HubError("not_found", 404, `no identity ${identityId}`);
    db.run("INSERT OR REPLACE INTO external_identities (identity_id, tracker, external_user_id, trust) VALUES (?, ?, ?, ?)", [identityId, tracker, externalUserId, trust]);
    append(db, { at, actorId: by, kind: "external_identity.linked", subjectType: "identity", subjectId: identityId, payload: { tracker, external_user_id: externalUserId, trust } });
  });
}

/** The trust of a tracker user's comments: `other` unless mapped. */
export const trustOf = (db: Database, tracker: string, externalUserId: string): Trust =>
  db.query<{ trust: Trust }, [string, string]>("SELECT trust FROM external_identities WHERE tracker = ? AND external_user_id = ?").get(tracker, userKey(tracker, externalUserId))?.trust ?? "other";

export type Link = { name: string; tracker: string; user: string; trust: Trust };

/** The tracker users whose comments count as a human's, `owner` or `allowlisted`. */
export const links = (db: Database) =>
  db.query<Link, []>("SELECT i.name, e.tracker, e.external_user_id AS user, e.trust FROM external_identities e JOIN identities i ON i.id = e.identity_id WHERE e.trust != 'other' ORDER BY e.rowid").all();

/** The command that ends `l`. */
export const unlink = (l: Link) => `to end it: tender hub link ${l.name} ${l.tracker} ${l.user} other`;

/** Local bootstrap on the hub host: maps tracker user `user` to the human `name`, created if missing. */
export const linkHuman = (db: Database, at: number, name: string, tracker: string, user: string, trust: Trust) =>
  tx(db, () => {
    const id = named(db, "human", name, null) ?? createIdentity(db, at, "human", name);
    linkExternal(db, at, id, id, tracker, user, trust);
  });
