import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { unmention } from "../review/findings";
import type { Ticket, Tracker } from "../types";
import { clean, hasMarker } from "../util";
import { HubError } from "./auth";
import { alert, held, type Hold, type Task } from "./tasks";

export const ALERT_AFTER = 5;
export const BACKOFF = 30_000;
const MAX_BACKOFF = 3_600_000;
// Linear filters comments by creation time; this covers clock skew between the hub and the tracker.
const SKEW = 10 * 60_000;

export type Op = { op: "comment"; body: string } | { op: "park"; handoff?: number } | { op: "unpark"; handoff?: number } | { op: "to_review"; note: string } | { op: "link_pr"; url: string };
export type Route = (system: string, externalId: string) => { tracker: Tracker; ticket: Ticket } | undefined;
type Row = { id: number; adapter_id: string; task_id: number; op: Op["op"]; payload: string; idempotency_key: string; requested_by: number | null; attempts: number; created_at: number; attempt_id: number | null; fence: number | null };
const LABEL = "op IN ('park', 'unpark')";
// A hand-off's order: its park, then its resume's unpark.
const SEQ = "ifnull(json_extract(payload, '$.handoff'), 0) * 2 + (op = 'unpark')";

/** The line that marks a tracker comment as the hub's own write for `key`. */
export const hubMarker = (taskId: number, key: string) => `tender-hub: T-${taskId} ${key}`;
/** Whether a tracker comment is one the hub wrote, so intake never reads it as a human's. */
export const fromHub = (body: string) => body.split("\n").some((l) => /^tender-hub: T-\d+ \S+$/.test(l.trim()));
const defang = (s: string) => s.replace(/tender-hub/gi, "tender_hub");
const backoff = (attempt: number) => Math.min(BACKOFF * 2 ** (attempt - 1), MAX_BACKOFF);

/** The task's tracker ticket: its origin ref, else the first linked ticket. */
export const ticketRef = (db: Database, taskId: number) =>
  db.query<{ system: string; external_id: string }, [number]>("SELECT system, external_id FROM external_refs WHERE task_id = ? AND kind = 'ticket' ORDER BY role <> 'origin', rowid LIMIT 1").get(taskId);

/** Queues `op` for the task's tracker ticket inside the caller's transaction, as attempt `by`'s when set; a key queued before is a no-op. Returns the row id. */
export function enqueue(db: Database, at: number, actor: number | null, taskId: number, op: Op, key: string, by?: Hold) {
  const ref = ticketRef(db, taskId);
  if (!ref) throw new HubError("no_tracker", 409, `T-${taskId} has no tracker ticket`);
  const { op: name, ...args } = op;
  const row = db
    .query<{ id: number }, [string, number, string, string, string, number | null, number, number, number | null, number | null]>(
      "INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at, attempt_id, fence) VALUES (?, ?, ?, ?, ?, ?, ?, ?8, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id",
    )
    .get(ref.system, taskId, name, JSON.stringify({ external_id: ref.external_id, ...args }), key, actor, at, at, by?.attemptId ?? null, by?.fence ?? null);
  if (!row) return db.query<{ id: number }, [string]>("SELECT id FROM outbox WHERE idempotency_key = ?").get(key)!.id;
  append(db, { at, actorId: actor, kind: "task.tracker_queued", subjectType: "task", subjectId: taskId, payload: { outbox_id: row.id, op: name } });
  return row.id;
}

/** `POST /v1/tasks/:id/tracker`: the holder queues a write to its task's tracker ticket; `park` and `unpark` (a hand-off and its `resume`) also come from the attempt that reported it, and the later one by `handoff` supersedes the other. */
export const trackerWrite = (db: Database, at: number, actor: number, h: Hold & Op) =>
  tx(db, () => {
    const { taskId, attemptId, fence, ...op } = h;
    const label = op.op === "park" || op.op === "unpark";
    const t = db.query<Task, [number]>("SELECT * FROM tasks WHERE id = ?").get(taskId);
    const reported = !!t && ["in_review", "verifying"].includes(t.state) && t.attempt_id === attemptId && t.fence === fence && t.claimed_by === actor;
    if (!(label && reported)) held(db, at, actor, { taskId, attemptId, fence });
    const id = enqueue(db, at, actor, taskId, op as Op, crypto.randomUUID(), { taskId, attemptId, fence });
    if (!label) return id;
    const mine = `(SELECT ${SEQ} FROM outbox WHERE id = ?3)`;
    const stamped = "json_extract(payload, '$.handoff') IS NOT NULL";
    // Hand-offs go by their stamp, so a resume that arrives after the next hand-off is dropped; other label writes go by arrival.
    const later = "handoff" in op && op.handoff !== undefined && db.query(`SELECT 1 FROM outbox WHERE task_id = ?1 AND attempt_id = ?2 AND ${LABEL} AND id <> ?3 AND ${stamped} AND ${SEQ} > ${mine}`).get(taskId, attemptId, id);
    if (later) db.run("UPDATE outbox SET done_at = ?, outcome = 'superseded' WHERE id = ? AND done_at IS NULL", [at, id]);
    else db.run(`UPDATE outbox SET done_at = ?4, outcome = 'superseded' WHERE task_id = ?1 AND ${LABEL} AND id <> ?3 AND done_at IS NULL`, [taskId, attemptId, id, at]);
    return id;
  });

// The last delivered label write was a park that added the label.
const owned = (db: Database, taskId: number) =>
  db.query<{ op: string; outcome: string | null }, [number]>(`SELECT op, outcome FROM outbox WHERE task_id = ? AND ${LABEL} AND done_at IS NOT NULL AND ifnull(outcome, '') NOT IN ('superseded', 'present', 'kept') ORDER BY done_at DESC, id DESC LIMIT 1`).get(taskId)?.op === "park";

/** Whether a `park` for the task is queued and not yet delivered: the gate holds it as if the label were already on. */
export const parking = (db: Database, taskId: number) => db.query("SELECT 1 FROM outbox WHERE task_id = ? AND op = 'park' AND done_at IS NULL").get(taskId) !== null;

async function send(db: Database, r: Row, route: Route): Promise<string | undefined> {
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
  if (r.op === "unpark" && !tr.unpark) throw new Error(`${r.adapter_id} cannot remove the needs-human label`);
  // Whether the label on the ticket is a hand-off's: one already there before it (a stall, a human) is left on.
  const ours = r.op === "park" || r.op === "unpark" ? owned(db, r.task_id) : false;
  const present = r.op === "park" && !ours && (await tr.parked(t));
  // Checked again after the reads; what is left is the tracker call itself.
  if (superseded(db, r)) return "superseded";
  if (r.op === "park") return present ? "present" : (await tr.park(t), "added");
  if (r.op === "unpark") return ours ? (await tr.unpark!(t), "removed") : "kept";
  if (r.op === "to_review") await tr.toReview(t, text);
  else if (r.op === "link_pr" && tr.linkPr) await tr.linkPr(t, p.url);
  else await tr.comment(t, text);
}

function failed(db: Database, at: number, r: Row, error: string) {
  tx(db, () => {
    db.run("UPDATE outbox SET error = ? WHERE id = ?", [error, r.id]);
    if (r.attempts + 1 !== ALERT_AFTER) return;
    const info = { outbox_id: r.id, op: r.op, attempts: ALERT_AFTER, error };
    append(db, { at, actorId: null, kind: "task.sync_failed", subjectType: "task", subjectId: r.task_id, payload: info });
    alert(db, at, r.requested_by, r.task_id, "sync_failed", info, `outbox:${r.id}`);
  });
}

type Alert = { task: string; [k: string]: unknown };
const ALERTS: Record<string, (p: Alert) => string> = {
  stall: (p) => `its session had no activity for ${p.quiet_minutes ?? "some"} minutes and was parked`,
  gate_failed: (p) => `the gate refused ${p.pr}: ${p.reason}`,
  orphaned_twice: (p) => `its session was lost a second time (${p.orphaned_by}), so it stays blocked until \`tender task reopen ${p.task}\``,
  session_dead: () => "its session ended without a PR or a report; it was requeued for one more try",
  need_closed: (p) => `it was claimed though ${(p.needs as { task: string; state: string }[]).map((n) => `${n.task} (${n.state})`).join(", ")}, which it needs, will not be done`,
  sync_failed: (p) => `a tracker write (${p.op}) failed ${p.attempts} times and is still retried: ${p.error}`,
};
// Identity 0 is the hub itself: its read position is the last event `notifyOwners` looked at.
const NOTIFIER = 0;

/** Queues one comment on its task's ticket for each owner alert (`alert.*`) appended since the last call, starting with `mention[tracker]` when set; returns how many. */
export function notifyOwners(db: Database, at: number, mention: Record<string, string> = {}) {
  return tx(db, () => {
    const from = db.query<{ event_id: number }, [number]>("SELECT event_id FROM read_positions WHERE identity_id = ? AND scope = 'alerts'").get(NOTIFIER)?.event_id ?? 0;
    const alerts = db.query<{ id: number; kind: string; data: string }, [number]>("SELECT id, kind, data FROM events WHERE id > ? AND kind LIKE 'alert.%' ORDER BY id").all(from);
    let queued = 0;
    for (const e of alerts) {
      const p = JSON.parse(e.data) as Alert;
      const taskId = Number(/^T-(\d+)$/.exec(p.task)?.[1]);
      const ref = ticketRef(db, taskId);
      if (!ref) continue;
      const say = clean(ALERTS[e.kind.slice("alert.".length)]?.(p) ?? e.kind, 600);
      enqueue(db, at, null, taskId, { op: "comment", body: `${mention[ref.system] ? `${mention[ref.system]} ` : ""}${p.task}: ${unmention(say)}` }, `alert:${e.id}`);
      queued++;
    }
    const head = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;
    db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (?, 'alerts', ?) ON CONFLICT DO UPDATE SET event_id = excluded.event_id", [NOTIFIER, head]);
    return queued;
  });
}

// A holder's label or status write whose attempt no longer holds the task (another claim, or ended other than by its report), which would act on a later claim; its comments stay a true record and still go.
// A row queued before attempts were recorded on it is read as its requester's attempt at the time.
const superseded = (db: Database, r: Row) =>
  ["park", "unpark", "to_review"].includes(r.op) &&
  (r.attempt_id !== null || r.requested_by !== null) &&
  db
    .query(
      "SELECT 1 FROM tasks t JOIN attempts a ON a.id = t.attempt_id WHERE t.id = ?1 AND (a.end_reason IS NULL OR a.end_reason = 'completed') AND (?2 IS NOT NULL AND t.attempt_id = ?2 AND t.fence = ?3 OR ?2 IS NULL AND a.agent_id = ?4 AND a.started_at <= ?5)",
    )
    .get(r.task_id, r.attempt_id, r.fence, r.requested_by, r.created_at) === null;

/** Sends every due outbox row once, after dropping (`outcome` superseded) a holder's park, unpark or to_review whose attempt is no longer the task's, backing off after each try; the 5th failure posts `sync_failed` to the task and alerts the owner, and retries go on. Returns the rows tried. */
export async function drain(db: Database, now: () => number, route: Route, log: (m: string) => void) {
  for (let tried = 0; ; tried++) {
    const at = now();
    // The try is recorded before the send, so a hub that dies mid-send retries after the backoff, never at once.
    const r = tx(db, () => {
      for (;;) {
        const due = db.query<Row, [number]>("SELECT * FROM outbox WHERE done_at IS NULL AND next_try_at <= ? ORDER BY next_try_at, id LIMIT 1").get(at);
        if (!due || !superseded(db, due)) {
          if (due) db.run("UPDATE outbox SET attempts = attempts + 1, next_try_at = ? WHERE id = ?", [at + backoff(due.attempts + 1), due.id]);
          return due;
        }
        db.run("UPDATE outbox SET done_at = ?, outcome = 'superseded' WHERE id = ?", [at, due.id]);
      }
    });
    if (!r) return tried;
    let outcome: string | undefined;
    try {
      outcome = await send(db, r, route);
    } catch (e) {
      log(`outbox ${r.id} (T-${r.task_id} ${r.op}) failed, try ${r.attempts + 1}: ${(e as Error).message}`);
      failed(db, now(), r, (e as Error).message);
      continue;
    }
    tx(db, () => {
      db.run("UPDATE outbox SET done_at = ?, error = NULL, outcome = ? WHERE id = ?", [now(), outcome ?? null, r.id]);
      if (outcome === "superseded") return;
      append(db, { at: now(), actorId: null, kind: "task.tracker_sent", subjectType: "task", subjectId: r.task_id, payload: { outbox_id: r.id, op: r.op } });
    });
  }
}
