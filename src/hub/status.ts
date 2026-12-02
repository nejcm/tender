import type { Database } from "bun:sqlite";
import { asks } from "./asks";
import type { Caller } from "./auth";
import { overlapsOf } from "./overlap";
import { STALE_MS } from "./presence";

/** What `tender status` adds from the hub: the caller's and its owned agents' nodes (`following`: a feed long poll open now), active areas, open asks, the unsent outbox and, when any, their sessions' current overlaps with other tasks (by changes or interactive claim), in the caller's repos. */
export function status(db: Database, at: number, c: Pick<Caller, "identityId" | "scopes">, following: Set<number>) {
  const scope = [c.scopes.repos.includes("*") ? 1 : 0, JSON.stringify(c.scopes.repos)] as const;
  const nodes = db
    .query<{ id: number; name: string; last_seen_at: number | null; sessions: number }, [number, number]>(
      "SELECT i.id, i.name, (SELECT max(last_used_at) FROM tokens WHERE identity_id = i.id) AS last_seen_at, (SELECT count(*) FROM presence WHERE identity_id = i.id AND last_seen_at > ?2) AS sessions FROM identities i WHERE i.kind IN ('agent', 'node') AND i.disabled_at IS NULL AND ?1 IN (i.id, i.owner_id) ORDER BY i.name",
    )
    .all(c.identityId, at - STALE_MS)
    .map((n) => ({ ...n, following: following.has(n.id) }));
  const areas = db
    .query<{ repo: string; task: string | null; holder: string | null; paths: string; mode: string; source: string; expires_at: number | null }, [number, number, string]>(
      "SELECT r.slug AS repo, 'T-' || a.task_id AS task, i.name AS holder, a.paths, a.mode, a.source, a.expires_at FROM areas a JOIN repos r ON r.id = a.repo_id LEFT JOIN attempts t ON a.holder_type = 'attempt' AND t.id = a.holder_id LEFT JOIN identities i ON i.id = iif(a.holder_type = 'attempt', t.agent_id, a.holder_id) WHERE a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?1) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) ORDER BY a.id LIMIT 500",
    )
    .all(at, ...scope)
    .map((a) => ({ ...a, paths: JSON.parse(a.paths) as string[] }));
  const open = (asks(db, c.identityId, c.scopes.repos, undefined, "open") as { id: number; task: string; kind: string; from: string; question: string; created_at: number }[]).map((a) => ({ id: a.id, task: a.task, kind: a.kind, from: a.from, question: a.question.slice(0, 200), created_at: a.created_at }));
  const outbox = db.query<{ n: number }, [number, string]>("SELECT count(*) AS n FROM outbox o JOIN tasks t ON t.id = o.task_id JOIN repos r ON r.id = t.repo_id WHERE o.done_at IS NULL AND (?1 OR r.slug IN (SELECT value FROM json_each(?2)))").get(...scope)!.n;
  const holders = nodes.map((n) => n.id);
  const repoIds = db
    .query<{ id: number }, [number, string, string, number]>(
      `SELECT r.id FROM areas a JOIN repos r ON r.id = a.repo_id WHERE a.source = 'observed' AND a.session_ref IS NOT NULL AND a.released_at IS NULL AND a.holder_id IN (SELECT value FROM json_each(?3)) AND (?1 OR r.slug IN (SELECT value FROM json_each(?2)))
       UNION SELECT r.id FROM areas a JOIN repos r ON r.id = a.repo_id JOIN attempts x ON x.id = a.holder_id JOIN presence p ON p.identity_id = x.agent_id AND p.attempt_id = x.id WHERE a.source = 'declared' AND a.holder_type = 'attempt' AND x.session AND a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?4) AND p.last_seen_at > ?4 - ${STALE_MS} AND x.agent_id IN (SELECT value FROM json_each(?3)) AND (?1 OR r.slug IN (SELECT value FROM json_each(?2))) ORDER BY 1`,
    )
    .all(...scope, JSON.stringify(holders), at)
    .map((r) => r.id);
  const overlaps = overlapsOf(db, at, holders, repoIds);
  return { nodes: nodes.map(({ id, ...n }) => n), areas, asks: open, outbox, ...(overlaps.length && { overlaps }) };
}

export type HubStatus = ReturnType<typeof status>;
