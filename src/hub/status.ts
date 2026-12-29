import type { Database } from "bun:sqlite";
import { asks } from "./asks";
import type { Caller } from "./auth";
import { QUEUED } from "./outbox";
import { overlapsOf } from "./overlap";
import { listed } from "./pools";
import { IN_SCOPE, STALE_MS, scoped, VISIBLE } from "./presence";
import { type AuthState, GONE, type HubStatus } from "../protocol";
import { redact } from "../redact";
import { truncate } from "../util";

type Scope = ReturnType<typeof scoped>;
// A broken credential's reason names files on its runner, so only that runner's owner reads it.
export const shown = (auth: Record<string, AuthState>, mine: boolean) => (mine ? auth : Object.fromEntries(Object.entries(auth).map(([a, { reason: _, ...s }]) => [a, s])));

function current(db: Database, at: number, scope: Scope, holders: number[]) {
  const repoIds = db
    .query<{ id: number }, [number, string, string, number]>(
      `SELECT r.id FROM areas a JOIN repos r ON r.id = a.repo_id WHERE a.source = 'observed' AND a.session_ref IS NOT NULL AND a.released_at IS NULL AND a.holder_id IN (SELECT value FROM json_each(?3)) AND ${IN_SCOPE}
       UNION SELECT r.id FROM areas a JOIN repos r ON r.id = a.repo_id JOIN attempts x ON x.id = a.holder_id JOIN presence p ON p.identity_id = x.agent_id AND p.attempt_id = x.id WHERE a.source = 'declared' AND a.holder_type = 'attempt' AND x.session AND a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?4) AND p.last_seen_at > ?4 - ${STALE_MS} AND x.agent_id IN (SELECT value FROM json_each(?3)) AND ${IN_SCOPE} ORDER BY 1`,
    )
    .all(...scope, JSON.stringify(holders), at)
    .map((r) => r.id);
  return overlapsOf(db, at, holders, repoIds);
}

export function status(db: Database, at: number, c: Pick<Caller, "identityId" | "scopes">, following: Set<number>, pulled = new Map<number, number>(), started = 0): HubStatus {
  const scope = scoped(c.scopes.repos);
  const nodes = db
    .query<{ id: number; name: string; owner: string | null; pool: string | null; last_seen_at: number | null; sessions: number; mine: number; auth: string | null; accept: string | null; token_expires_at: number | null }, [number, string, number, number, number]>(
      `SELECT i.id, i.name, o.name AS owner, p.name AS pool, i.auth, i.accept, (SELECT max(last_used_at) FROM tokens WHERE identity_id = i.id AND attempt_id IS NULL) AS last_seen_at, (SELECT count(*) FROM presence p LEFT JOIN tasks t ON t.id = p.task_id WHERE p.identity_id = i.id AND p.last_seen_at > ?4 AND ${VISIBLE}) AS sessions, ?3 IN (i.id, i.owner_id) AS mine, iif(?3 IN (i.id, i.owner_id) AND i.pool_id IS NULL, (SELECT max(min(idle_expires_at, expires_at)) FROM tokens WHERE identity_id = i.id AND attempt_id IS NULL AND revoked_at IS NULL AND idle_expires_at > ?5 AND expires_at > ?5), NULL) AS token_expires_at FROM identities i LEFT JOIN identities o ON o.id = i.owner_id LEFT JOIN pools p ON p.id = i.pool_id
       WHERE i.kind IN ('agent', 'node') AND i.disabled_at IS NULL AND (i.pool_id IS NULL OR ${listed("?5")}) AND (?3 IN (i.id, i.owner_id) OR EXISTS (SELECT 1 FROM tokens t, json_each(t.scopes, '$.repos') r WHERE t.identity_id = i.id AND t.attempt_id IS NULL AND t.revoked_at IS NULL AND t.idle_expires_at > ?5 AND t.expires_at > ?5 AND (?1 OR r.value = '*' OR r.value IN (SELECT value FROM json_each(?2))))) ORDER BY i.name, o.name`,
    )
    .all(...scope, c.identityId, at - STALE_MS, at)
    .map(({ auth, accept, token_expires_at, ...n }) => ({ ...n, ...(auth && n.last_seen_at !== null && at - Math.max(n.last_seen_at, started) > GONE && { silent: true as const }), following: following.has(n.id), ...(pulled.has(n.id) && { last_pull_at: pulled.get(n.id) }), ...(auth && { auth: shown(JSON.parse(auth), !!n.mine) }), ...(accept && { accept: JSON.parse(accept) }), ...(token_expires_at !== null && { token_expires_at }) }));
  const areas = db
    .query<{ repo: string; task: string | null; holder: string | null; paths: string; mode: string; source: string; expires_at: number | null }, [number, number, string]>(
      "SELECT r.slug AS repo, 'T-' || a.task_id AS task, i.name AS holder, a.paths, a.mode, a.source, a.expires_at FROM areas a JOIN repos r ON r.id = a.repo_id LEFT JOIN attempts t ON a.holder_type = 'attempt' AND t.id = a.holder_id LEFT JOIN identities i ON i.id = iif(a.holder_type = 'attempt', t.agent_id, a.holder_id) WHERE a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?1) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) ORDER BY a.id LIMIT 500",
    )
    .all(at, ...scope)
    .map((a) => ({ ...a, paths: JSON.parse(a.paths) as string[] }));
  const open = (asks(db, c.identityId, c.scopes.repos, undefined, "open") as { id: number; task: string; kind: string; from: string; question: string; created_at: number }[]).map((a) => ({ id: a.id, task: a.task, kind: a.kind, from: a.from, question: truncate(a.question, 200), created_at: a.created_at }));
  const outbox = db.query<{ n: number; failing: number; at: number | null; error: string | null }, [number, string]>(`SELECT count(*) AS n, count(o.error) AS failing, max(iif(o.error IS NULL, NULL, o.id)) AS at, o.error FROM outbox o JOIN tasks t ON t.id = o.task_id JOIN repos r ON r.id = t.repo_id WHERE ${QUEUED} AND (?1 OR r.slug IN (SELECT value FROM json_each(?2)))`).get(...scope)!;
  const overlaps = current(db, at, scope, nodes.filter((n) => n.mine).map((n) => n.id));
  return { at, nodes: nodes.map(({ id, mine, ...n }) => n), areas, asks: open, outbox: outbox.n, ...(outbox.failing && { outbox_failing: { count: outbox.failing, error: redact(outbox.error!) } }), ...(overlaps.length && { overlaps }) };
}

/** Undefined for a pool instance's or a claim's session token, which are replaced without a human. */
export const tokenEnd = (db: Database, c: Pick<Caller, "tokenId">) =>
  db.query<{ at: number }, [number]>("SELECT min(t.idle_expires_at, t.expires_at) AS at FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ? AND t.attempt_id IS NULL AND i.pool_id IS NULL").get(c.tokenId)?.at;

export const INBOX_PAGE = 50;
export const MENTION_DAYS = 7;

export function inbox(db: Database, at: number, me: number, repos: string[], after: number) {
  const scope = scoped(repos);
  const mine = JSON.stringify(db.query<{ id: number }, [number]>("SELECT id FROM identities WHERE ?1 IN (id, owner_id)").all(me).map((r) => r.id));
  const asks = db
    .query<object, [number, string, number]>(
      `SELECT 'ask' AS kind, a.id, r.slug AS repo, 'T-' || a.task_id AS task, a.kind AS ask, f.name AS 'from', a.session, substr(a.question, 1, 200) AS text, a.created_at AS at FROM asks a JOIN identities f ON f.id = a.from_id JOIN tasks t ON t.id = a.task_id JOIN repos r ON r.id = t.repo_id WHERE a.to_owner_id = ?3 AND a.state = 'open' AND ${IN_SCOPE} ORDER BY a.id LIMIT 500`,
    )
    .all(...scope, me);
  const tasks = db
    .query<{ kind: string; repo: string; task: string; title: string; prs: string; at: number }, [number, string, number, string]>(
      `SELECT iif(t.state = 'blocked', 'blocked', 'in_review') AS kind, r.slug AS repo, 'T-' || t.id AS task, t.title, (SELECT json_group_array(ifnull(x.url, x.external_id)) FROM external_refs x WHERE x.task_id = t.id AND x.system = 'pr') AS prs, t.updated_at AS at FROM tasks t JOIN repos r ON r.id = t.repo_id
       WHERE ${IN_SCOPE} AND ((t.state = 'blocked' AND t.reserved_for = ?3) OR (t.state = 'in_review' AND (t.reserved_for = ?3 OR t.claimed_by IN (SELECT value FROM json_each(?4))) AND EXISTS (SELECT 1 FROM external_refs x WHERE x.task_id = t.id AND x.system = 'pr'))) ORDER BY t.state = 'in_review', t.id LIMIT 500`,
    )
    .all(...scope, me, mine)
    .map(({ prs, ...t }) => (t.kind === "blocked" ? t : { ...t, prs: JSON.parse(prs) as string[] }));
  const overlaps = current(db, at, scope, JSON.parse(mine)).map((o) => ({ kind: "overlap", ...o }));
  // The latest mention's columns come from the max(m.id) row (SQLite's bare columns with max()).
  const mentions = db
    .query<object, [number, string, string, number]>(
      `SELECT 'mention' AS kind, r.slug AS repo, 'T-' || m.task_id AS task, count(DISTINCT m.id) AS count, max(m.id) AS message_id, iif(o.name IS NULL, f.name, f.name || ' via ' || o.name) AS 'from', substr(m.body, 1, 200) AS text, m.created_at AS at
       FROM mentions n JOIN messages m ON m.id = n.message_id JOIN identities f ON f.id = m.author_id LEFT JOIN identities o ON o.id = f.owner_id JOIN tasks t ON t.id = m.task_id JOIN repos r ON r.id = t.repo_id
       WHERE n.identity_id IN (SELECT value FROM json_each(?3)) AND m.created_at > ?4 AND ${IN_SCOPE} GROUP BY m.task_id ORDER BY message_id DESC LIMIT 500`,
    )
    .all(...scope, mine, at - MENTION_DAYS * 86_400_000);
  const all = [...asks, ...tasks, ...overlaps, ...mentions];
  return { items: all.slice(after, after + INBOX_PAGE), next: after + INBOX_PAGE < all.length ? after + INBOX_PAGE : null };
}
