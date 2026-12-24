import type { Database } from "bun:sqlite";
import { type Caller, HubError } from "./auth";
import type { FeedEvent } from "../protocol";

export const PAGE = 100;

export type Page = { events: FeedEvent[]; next: number };

const head = (db: Database) => db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;
const known = (db: Database, id: number) => Number.isSafeInteger(id) && (id === 0 || db.query("SELECT 1 FROM events WHERE id = ?").get(id) !== null);

// Task events need the task's repo in the caller's scopes; identity events go to that identity and its owner, and one naming a repo needs it in scope too; a session token sees only its task's events.
export const VISIBLE = `SELECT e.id, e.at, e.kind, e.actor_id, e.subject_type, e.subject_id, e.data FROM events e
  LEFT JOIN tasks t ON e.subject_type = 'task' AND t.id = e.subject_id
  LEFT JOIN repos r ON r.id = t.repo_id
  LEFT JOIN identities i ON e.subject_type = 'identity' AND i.id = e.subject_id
  WHERE e.id > ?1 AND e.id <= ?2 AND (?6 IS NULL OR (e.subject_type = 'task' AND e.subject_id = ?6)) AND ((e.subject_type = 'task' AND (?3 OR r.slug IN (SELECT value FROM json_each(?4)))) OR (e.subject_type = 'identity' AND ?5 IN (i.id, i.owner_id) AND (e.repo = '' OR ?3 OR e.repo IN (SELECT value FROM json_each(?4)))))
  ORDER BY e.id LIMIT ${PAGE}`;

// A message's trust was set against its task's owner at the post, so for another human's reader it is lowered to what it is on a task they do not own.
const LOWERED: Record<string, string> = { owner: "allowlisted-human", "local-agent": "cloud-agent" };
const parsed = (reader: number | null) => ({ data, ...e }: Omit<FeedEvent, "payload"> & { data: string | null }): FeedEvent => {
  const p = data === null ? null : JSON.parse(data);
  if (e.kind !== "task.message") return { ...e, payload: p };
  const { owner_id, ...payload } = p as Record<string, unknown>;
  return { ...e, payload: owner_id === reader ? payload : { ...payload, trust: LOWERED[payload.trust as string] ?? payload.trust } };
};

/** Up to `PAGE` events after cursor `after` that `caller` may see; `next` is the cursor for the following call. Refuses a cursor this db never gave out. */
export function feed(db: Database, caller: Caller, after: number): Page {
  const own = caller.bound?.taskId;
  if (!known(db, after) || (own !== undefined && after && !db.query("SELECT 1 FROM events WHERE id = ? AND subject_type = 'task' AND subject_id = ?").get(after, own))) throw new HubError("cursor_unknown", 400, `no event ${after}: resume from a cursor this hub gave out, or 0`);
  const top = head(db);
  const rows = db
    .query<Omit<FeedEvent, "payload"> & { data: string | null }, [number, number, number, string, number, number | null]>(VISIBLE)
    .all(after, top, caller.scopes.repos.includes("*") ? 1 : 0, JSON.stringify(caller.scopes.repos), caller.identityId, caller.bound?.taskId ?? null);
  const events = rows.map(parsed(caller.kind === "human" ? caller.identityId : caller.ownerId));
  // A session token learns nothing past its own task: not other tasks' ids nor how far the hub's events run.
  if (own !== undefined) return { events: events.map((e) => (Array.isArray((e.payload as { to?: unknown } | null)?.to) ? { ...e, payload: { ...(e.payload as object), to: [`T-${own}`] } } : e)), next: rows.at(-1)?.id ?? after };
  return { events, next: rows.length === PAGE ? rows.at(-1)!.id : top };
}

const BACKLOG = `SELECT * FROM (SELECT e.id, e.at, e.kind, e.actor_id, e.subject_type, e.subject_id, e.data FROM events e
  JOIN tasks t ON t.id = e.subject_id JOIN repos r ON r.id = t.repo_id
  WHERE e.subject_type = 'task' AND e.kind IN ('task.message', 'task.bounced') AND e.id > (SELECT ifnull(max(id), 0) FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND kind = 'task.in_review')
  AND (e.subject_id = ?1 OR (e.kind = 'task.message' AND EXISTS (SELECT 1 FROM json_each(e.data, '$.to') WHERE value = 'T-' || ?1)))
  AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) ORDER BY e.id DESC LIMIT ${PAGE}) ORDER BY id`;

/** The newest `PAGE` task messages and gate bounces for task `id` since its PR last went to review that `caller` may see, oldest first: what its feedback round's claim delivers. */
export const backlog = (db: Database, id: number, caller: Caller): FeedEvent[] =>
  db
    .query<Omit<FeedEvent, "payload"> & { data: string | null }, [number, number, string]>(BACKLOG)
    .all(id, caller.scopes.repos.includes("*") ? 1 : 0, JSON.stringify(caller.scopes.repos))
    .map(parsed(caller.kind === "human" ? caller.identityId : caller.ownerId));

/** Moves the caller's read position forward to `eventId`; it never moves back. */
export function ack(db: Database, caller: Caller, eventId: number) {
  if (eventId === 0 || !known(db, eventId)) throw new HubError("cursor_unknown", 400, `no event ${eventId}`);
  db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (?, 'feed', ?) ON CONFLICT DO UPDATE SET event_id = max(event_id, excluded.event_id)", [caller.identityId, eventId]);
}

/** The caller's read position, 0 before its first ack. */
export const position = (db: Database, identityId: number) => db.query<{ event_id: number }, [number]>("SELECT event_id FROM read_positions WHERE identity_id = ? AND scope = 'feed'").get(identityId)?.event_id ?? 0;
