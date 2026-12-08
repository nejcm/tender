import type { Database } from "bun:sqlite";

/** A session not reported for this long is `stale`; three missed one-minute reports. */
export const STALE_MS = 3 * 60_000;
export const OFFLINE_MS = 15 * 60_000;
export const IN_SCOPE = "(?1 OR r.slug IN (SELECT value FROM json_each(?2)))";
export const scoped = (repos: string[]) => [repos.includes("*") ? 1 : 0, JSON.stringify(repos)] as const;

export type Reported = { ref: string; state: "working" | "idle"; taskId?: number; attemptId?: number; branch?: string; repo?: string; verified?: boolean };
export type Presence = { identity_id: number; identity: string; owner: string | null; session_ref: string; state: "working" | "idle" | "stale" | "offline"; task_repo: string | null; repo: string | null; task: string | null; branch: string | null; last_seen_at: number };

/** SQL: presence row `p` of identity `i` on task `t` is shown to caller ?3 in repos ?1/?2: its own or its agents', else seen after ?4 with its task or verified checkout in scope. */
export const VISIBLE = `(?3 IN (i.id, i.owner_id) OR (p.last_seen_at > ?4 AND EXISTS (SELECT 1 FROM repos r WHERE (r.id = t.repo_id OR (p.verified AND r.slug = p.repo)) AND ${IN_SCOPE})))`;

/** Replaces the caller's reported sessions: one it leaves out has ended. */
export function report(db: Database, at: number, identityId: number, sessions: Reported[]) {
  db.run("DELETE FROM presence WHERE identity_id = ?", [identityId]);
  for (const s of sessions) db.run("INSERT OR REPLACE INTO presence (identity_id, session_ref, state, last_seen_at, task_id, attempt_id, branch, repo, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [identityId, s.ref, s.state, at, s.taskId ?? null, s.taskId === undefined ? null : (s.attemptId ?? null), s.branch ?? null, s.repo ?? null, s.verified ? 1 : 0]);
}

/** As of `at`, the sessions of `identityId` and the identities it owns, plus others' online sessions whose task or known, node-verified checkout repo is in `repos`, with any other checkout `repo` hidden from others; at most 500, then `more`. The state is the reported one while fresh, then stale, then offline. */
export function presence(db: Database, at: number, identityId: number, repos: string[]) {
  const rows = db
    .query<Presence, [number, string, number, number]>(
      `SELECT p.identity_id, i.name AS identity, o.name AS owner, p.session_ref, p.state, tr.slug AS task_repo, iif(?3 IN (i.id, i.owner_id) OR (cr.id IS NOT NULL AND p.verified), p.repo, NULL) AS repo, 'T-' || p.task_id AS task, p.branch, p.last_seen_at FROM presence p JOIN identities i ON i.id = p.identity_id LEFT JOIN identities o ON o.id = i.owner_id LEFT JOIN tasks t ON t.id = p.task_id LEFT JOIN repos tr ON tr.id = t.repo_id LEFT JOIN repos cr ON cr.slug = p.repo
       WHERE i.disabled_at IS NULL AND ${VISIBLE}
       ORDER BY p.last_seen_at > ?4 DESC, i.name, p.session_ref LIMIT 501`,
    )
    .all(...scoped(repos), identityId, at - OFFLINE_MS);
  const sessions = rows.slice(0, 500).map((p) => ({ ...p, state: at - p.last_seen_at < STALE_MS ? p.state : at - p.last_seen_at < OFFLINE_MS ? "stale" : "offline" }) as Presence);
  return { sessions, more: rows.length > 500 };
}
