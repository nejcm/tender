import type { Database } from "bun:sqlite";

/** A session not reported for this long is `stale`; three missed one-minute reports. */
export const STALE_MS = 3 * 60_000;
export const OFFLINE_MS = 15 * 60_000;

export type Reported = { ref: string; state: "working" | "idle"; taskId?: number };
export type Presence = { identity: string; session_ref: string; state: "working" | "idle" | "stale" | "offline"; task: string | null; last_seen_at: number };

/** Replaces the caller's reported sessions: one it leaves out has ended. */
export function report(db: Database, at: number, identityId: number, sessions: Reported[]) {
  db.run("DELETE FROM presence WHERE identity_id = ?", [identityId]);
  for (const s of sessions) db.run("INSERT OR REPLACE INTO presence (identity_id, session_ref, state, last_seen_at, task_id) VALUES (?, ?, ?, ?, ?)", [identityId, s.ref, s.state, at, s.taskId ?? null]);
}

/** The sessions of `identityId` and of the identities it owns, as of `at`: the reported state while fresh, then stale, then offline. */
export const presence = (db: Database, at: number, identityId: number) =>
  db
    .query<Presence, [number]>("SELECT i.name AS identity, p.session_ref, p.state, 'T-' || p.task_id AS task, p.last_seen_at FROM presence p JOIN identities i ON i.id = p.identity_id WHERE ?1 IN (i.id, i.owner_id) ORDER BY i.name, p.session_ref")
    .all(identityId)
    .map((p) => ({ ...p, state: at - p.last_seen_at < STALE_MS ? p.state : at - p.last_seen_at < OFFLINE_MS ? "stale" : "offline" }) as Presence);
