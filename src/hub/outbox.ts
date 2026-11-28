import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import type { Ticket, Tracker } from "../types";
import { hasMarker } from "../util";
import { HubError } from "./auth";
import { held, type Hold } from "./tasks";

export const ALERT_AFTER = 5;
export const BACKOFF = 30_000;
const MAX_BACKOFF = 3_600_000;
// Linear filters comments by creation time; this covers clock skew between the hub and the tracker.
const SKEW = 10 * 60_000;

export type Op = { op: "comment"; body: string } | { op: "park" } | { op: "to_review"; note: string } | { op: "link_pr"; url: string };
export type Route = (system: string, externalId: string) => { tracker: Tracker; ticket: Ticket } | undefined;
type Row = { id: number; adapter_id: string; task_id: number; op: Op["op"]; payload: string; idempotency_key: string; requested_by: number | null; attempts: number; created_at: number };

/** The line that marks a tracker comment as the hub's own write for `key`. */
export const hubMarker = (taskId: number, key: string) => `tender-hub: T-${taskId} ${key}`;
/** Whether a tracker comment is one the hub wrote, so intake never reads it as a human's. */
export const fromHub = (body: string) => body.split("\n").some((l) => /^tender-hub: T-\d+ \S+$/.test(l.trim()));
const defang = (s: string) => s.replace(/tender-hub/gi, "tender_hub");
const backoff = (attempt: number) => Math.min(BACKOFF * 2 ** (attempt - 1), MAX_BACKOFF);

/** The task's tracker ticket: its origin ref, else the first linked ticket. */
export const ticketRef = (db: Database, taskId: number) =>
  db.query<{ system: string; external_id: string }, [number]>("SELECT system, external_id FROM external_refs WHERE task_id = ? AND kind = 'ticket' ORDER BY role <> 'origin', rowid LIMIT 1").get(taskId);

/** Queues `op` for the task's tracker ticket inside the caller's transaction; a key queued before is a no-op. Returns the row id. */
export function enqueue(db: Database, at: number, actor: number | null, taskId: number, op: Op, key: string) {
  const ref = ticketRef(db, taskId);
  if (!ref) throw new HubError("no_tracker", 409, `T-${taskId} has no tracker ticket`);
  const { op: name, ...args } = op;
  const row = db
    .query<{ id: number }, [string, number, string, string, string, number | null, number, number]>(
      "INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?8) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id",
    )
    .get(ref.system, taskId, name, JSON.stringify({ external_id: ref.external_id, ...args }), key, actor, at, at);
  if (!row) return db.query<{ id: number }, [string]>("SELECT id FROM outbox WHERE idempotency_key = ?").get(key)!.id;
  append(db, { at, actorId: actor, kind: "task.tracker_queued", subjectType: "task", subjectId: taskId, payload: { outbox_id: row.id, op: name } });
  return row.id;
}

/** `POST /v1/tasks/:id/tracker`: the holder queues a write to its task's tracker ticket. */
export const trackerWrite = (db: Database, at: number, actor: number, h: Hold & Op) =>
  tx(db, () => {
    const { taskId, attemptId, fence, ...op } = h;
    held(db, at, actor, { taskId, attemptId, fence });
    return enqueue(db, at, actor, taskId, op as Op, crypto.randomUUID());
  });

async function send(db: Database, r: Row, route: Route) {
  const p = JSON.parse(r.payload);
  const hit = route(r.adapter_id, p.external_id);
  if (!hit) throw new Error(`no configured tracker for ${r.adapter_id}:${p.external_id}`);
  const { tracker: tr, ticket: t } = hit;
  const repo = db.query<{ slug: string }, [number]>("SELECT r.slug FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = ?").get(r.task_id)?.slug;
  if (t.repo !== undefined && t.repo !== repo) throw new Error(`${r.adapter_id}:${p.external_id} is not in T-${r.task_id}'s repo ${repo}`);
  const marker = hubMarker(r.task_id, r.idempotency_key);
  const note: string | undefined = r.op === "comment" ? p.body : r.op === "to_review" ? p.note : r.op === "link_pr" && !tr.linkPr ? `PR: ${p.url}` : undefined;
  // A try that may have landed (the hub died or the answer was lost) left its marker, which stops a second comment.
  if (note !== undefined && r.attempts > 0 && (await tr.comments(t, r.created_at - SKEW)).some((c) => hasMarker(c.body, marker))) return;
  const text = `${defang(note ?? "")}\n\n${marker}`;
  if (r.op === "park") await tr.park(t);
  else if (r.op === "to_review") await tr.toReview(t, text);
  else if (r.op === "link_pr" && tr.linkPr) await tr.linkPr(t, p.url);
  else await tr.comment(t, text);
}

function failed(db: Database, at: number, r: Row, error: string) {
  tx(db, () => {
    db.run("UPDATE outbox SET error = ? WHERE id = ?", [error, r.id]);
    if (r.attempts + 1 !== ALERT_AFTER) return;
    const info = { outbox_id: r.id, op: r.op, attempts: ALERT_AFTER, error };
    append(db, { at, actorId: null, kind: "task.sync_failed", subjectType: "task", subjectId: r.task_id, payload: info });
    const owner = db.query<{ id: number }, [number | null]>("SELECT ifnull(owner_id, id) AS id FROM identities WHERE id = ?").get(r.requested_by)?.id;
    if (owner !== undefined) append(db, { at, actorId: null, kind: "alert.sync_failed", subjectType: "identity", subjectId: owner, payload: { task: `T-${r.task_id}`, ...info } });
  });
}

/** Sends every due outbox row once, backing off after each try; the 5th failure posts `sync_failed` to the task and alerts the owner, and retries go on. Returns the rows tried. */
export async function drain(db: Database, now: () => number, route: Route, log: (m: string) => void) {
  for (let tried = 0; ; tried++) {
    const at = now();
    // The try is recorded before the send, so a hub that dies mid-send retries after the backoff, never at once.
    const r = tx(db, () => {
      const due = db.query<Row, [number]>("SELECT * FROM outbox WHERE done_at IS NULL AND next_try_at <= ? ORDER BY next_try_at, id LIMIT 1").get(at);
      if (due) db.run("UPDATE outbox SET attempts = attempts + 1, next_try_at = ? WHERE id = ?", [at + backoff(due.attempts + 1), due.id]);
      return due;
    });
    if (!r) return tried;
    try {
      await send(db, r, route);
    } catch (e) {
      log(`outbox ${r.id} (T-${r.task_id} ${r.op}) failed, try ${r.attempts + 1}: ${(e as Error).message}`);
      failed(db, now(), r, (e as Error).message);
      continue;
    }
    tx(db, () => {
      db.run("UPDATE outbox SET done_at = ?, error = NULL WHERE id = ?", [now(), r.id]);
      append(db, { at: now(), actorId: null, kind: "task.tracker_sent", subjectType: "task", subjectId: r.task_id, payload: { outbox_id: r.id, op: r.op } });
    });
  }
}
