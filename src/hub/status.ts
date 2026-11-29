import type { Database } from "bun:sqlite";
import { asks } from "./asks";
import type { Caller } from "./auth";
import { STALE_MS } from "./presence";

/** What `tender status` adds from the hub: the caller's and its owned agents' nodes (`following`: a feed long poll open now), active areas, open asks and the unsent outbox, in the caller's repos. */
export function status(db: Database, at: number, c: Pick<Caller, "identityId" | "scopes">, following: Set<number>) {
  const scope = [c.scopes.repos.includes("*") ? 1 : 0, JSON.stringify(c.scopes.repos)] as const;
  const nodes = db
    .query<{ id: number; name: string; last_seen_at: number | null; sessions: number }, [number, number]>(
      "SELECT i.id, i.name, (SELECT max(last_used_at) FROM tokens WHERE identity_id = i.id) AS last_seen_at, (SELECT count(*) FROM presence WHERE identity_id = i.id AND last_seen_at > ?2) AS sessions FROM identities i WHERE i.kind IN ('agent', 'node') AND i.disabled_at IS NULL AND ?1 IN (i.id, i.owner_id) ORDER BY i.name",
    )
    .all(c.identityId, at - STALE_MS)
    .map(({ id, ...n }) => ({ ...n, following: following.has(id) }));
  const areas = db
    .query<{ repo: string; task: string | null; holder: string | null; paths: string; mode: string; source: string; expires_at: number | null }, [number, number, string]>(
      "SELECT r.slug AS repo, 'T-' || a.task_id AS task, i.name AS holder, a.paths, a.mode, a.source, a.expires_at FROM areas a JOIN repos r ON r.id = a.repo_id LEFT JOIN attempts t ON a.holder_type = 'attempt' AND t.id = a.holder_id LEFT JOIN identities i ON i.id = iif(a.holder_type = 'attempt', t.agent_id, a.holder_id) WHERE a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?1) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) ORDER BY a.id LIMIT 500",
    )
    .all(at, ...scope)
    .map((a) => ({ ...a, paths: JSON.parse(a.paths) as string[] }));
  const open = (asks(db, c.identityId, c.scopes.repos, undefined, "open") as { id: number; task: string; kind: string; from: string; question: string; created_at: number }[]).map((a) => ({ id: a.id, task: a.task, kind: a.kind, from: a.from, question: a.question.slice(0, 200), created_at: a.created_at }));
  const outbox = db.query<{ n: number }, [number, string]>("SELECT count(*) AS n FROM outbox o JOIN tasks t ON t.id = o.task_id JOIN repos r ON r.id = t.repo_id WHERE o.done_at IS NULL AND (?1 OR r.slug IN (SELECT value FROM json_each(?2)))").get(...scope)!.n;
  return { nodes, areas, asks: open, outbox };
}

export type HubStatus = ReturnType<typeof status>;
