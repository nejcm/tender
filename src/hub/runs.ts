import type { Database } from "bun:sqlite";
import { releaseOnce } from "../db";
import { INTAKE_KIND } from "../protocol";
import type { EventKind, Io } from "../types";
import { fault } from "../warnings";

export type RunEvent = { kind: EventKind; repo: string; ticket: string; data?: object; once?: string; taskId?: number };

type Attempt = {
  id: number;
  task_id: number;
  n: number;
  cli: string | null;
  model: string | null;
  started_at: number;
  ended_at: number;
  end_reason: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  kind: string;
  repo: string;
  ref: string | null;
};
type Ev = { kind: string; at: number; op: string | null; by: string | null; attempt: number | null };

const RUN_KINDS = ["task.done", "task.canceled", "task.tracker_queued", "task.parked", "task.feedback", "handoff", "park"];
/** A task's run-log events, its own and its attempts', each found by subject. */
export const RUN_EVENTS =
  "SELECT kind, at, json_extract(data, '$.op') AS op, json_extract(data, '$.by') AS by, json_extract(data, '$.attempt_id') AS attempt FROM (SELECT * FROM events WHERE subject_type IN ('task', 'run') AND subject_id = ?1 UNION ALL SELECT e.* FROM attempts a JOIN events e ON e.subject_type = 'attempt' AND e.subject_id = a.id WHERE a.task_id = ?1) e WHERE kind IN (SELECT value FROM json_each(?2)) AND NOT (kind = 'task.tracker_queued' AND EXISTS (SELECT 1 FROM outbox o WHERE o.id = json_extract(e.data, '$.outbox_id') AND o.op = 'park' AND o.outcome = 'superseded')) ORDER BY id";
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const text = (v: unknown) => (typeof v === "string" ? v : null);

/** Stores a runner event in the `events` columns `tender stats` reads; with `taskId` it also counts in that task's run log, and a `start` names the attempt's CLI and model. */
export function record(db: Database, at: number, host: string, actor: number | null, e: RunEvent) {
  db.transaction(() => insert(db, at, host, actor, e))();
}

function insert(db: Database, at: number, host: string, actor: number | null, e: RunEvent) {
  if (e.once !== undefined && actor === null) releaseOnce(db, e.kind, e.repo, e.ticket, e.once);
  db.run("INSERT OR IGNORE INTO events (at, host, repo, ticket, kind, data, once, actor_id, subject_type, subject_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    new Date(at).toISOString(),
    host,
    e.repo,
    e.ticket,
    e.kind,
    e.data ? JSON.stringify(e.data) : null,
    e.once ?? null,
    actor,
    e.taskId !== undefined ? "run" : null,
    e.taskId ?? null,
  ]);
  const d = e.data as Record<string, unknown> | undefined;
  if (e.kind === "start" && e.taskId !== undefined) db.run("UPDATE attempts SET cli = ?, model = ? WHERE id = (SELECT attempt_id FROM tasks WHERE id = ?) AND agent_id = ?", [text(d?.agent), text(d?.model), e.taskId, actor]);
}

/** The hub process's own `Io.event`, into its store. */
export const hubEvents = (db: Database, host: string, log: (m: string) => void) => {
  const event: NonNullable<Io["event"]> = (kind, repo, ticket, data, once) => {
    try {
      record(db, Date.now(), host, null, { kind, repo, ticket, data, once });
    } catch (e) {
      log(`event ${kind} ${repo}/${ticket} not recorded: ${(e as Error).message}`);
      if (kind !== "warning") fault({ event, log }, "event_record", repo, ticket, e);
    }
  };
  return event;
};

/** One line per attempt finished at or after `since` in `repos`, intake runs aside: ended, and for one that reached review, its task `done` or `canceled` since, or the feedback that opened the next round. */
export function runs(db: Database, since: number, repos: string[]) {
  const rows = db
    .query<Attempt, [number, number, string, string]>(
      `SELECT a.*, t.kind, r.slug AS repo, (SELECT count(*) FROM attempts p WHERE p.task_id = a.task_id AND p.id <= a.id AND p.end_reason IS NOT 'given_back') AS n,
        (SELECT system || ':' || external_id FROM external_refs WHERE task_id = a.task_id AND kind <> 'pr' ORDER BY role <> 'origin', rowid LIMIT 1) AS ref
      FROM attempts a JOIN tasks t ON t.id = a.task_id JOIN repos r ON r.id = t.repo_id
      WHERE a.ended_at IS NOT NULL AND a.end_reason <> 'given_back' AND (a.ended_at >= ?1 OR (a.end_reason = 'completed' AND t.updated_at >= ?1)) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) AND t.kind <> ?4
      ORDER BY a.id`,
    )
    .all(since, repos.includes("*") ? 1 : 0, JSON.stringify(repos), INTAKE_KIND);
  const byTask = new Map<number, Ev[]>();
  const events = (task: number) =>
    byTask.get(task) ??
    byTask
      .set(
        task,
        db
          .query<{ kind: string; at: string; op: string | null; by: string | null; attempt: number | null }, [number, string]>(
            RUN_EVENTS,
          )
          .all(task, JSON.stringify(RUN_KINDS))
          .map((e) => ({ ...e, at: Date.parse(e.at) })),
      )
      .get(task)!;
  return rows
    .flatMap((a) => {
      const evs = events(a.task_id);
      // A later completed attempt was a feedback round, so this one's run ended at the feedback that opened it.
      const next = a.end_reason === "completed" ? db.query<{ s: number | null }, [number, number]>("SELECT min(started_at) AS s FROM attempts WHERE task_id = ? AND id > ? AND end_reason = 'completed'").get(a.task_id, a.id)!.s : null;
      const end =
        a.end_reason !== "completed" ? { kind: "", at: a.ended_at }
        : next !== null ? (evs.findLast((e) => e.kind === "task.feedback" && e.at >= a.ended_at && e.at <= next) ?? { kind: "", at: a.ended_at })
        : evs.find((e) => (e.kind === "task.done" || e.kind === "task.canceled") && e.at >= a.ended_at);
      if (!end || end.at < since) return [];
      const during = evs.filter((e) => e.at >= a.started_at && e.at <= end.at);
      return [
        {
          task: `T-${a.task_id}`,
          attempt_id: a.id,
          external_ref: a.ref,
          repo: a.repo,
          kind: a.kind,
          attempts: a.n,
          cli: a.cli,
          model: a.model,
          tokens_in: a.tokens_in,
          tokens_out: a.tokens_out,
          cost_usd: a.cost_usd,
          rounds: during.filter((e) => e.kind === "task.feedback" && e.at >= a.ended_at).length,
          end_reason: a.end_reason,
          handoff: during.some((e) => e.kind === "handoff"),
          parked: during.some((e) => e.kind === "park" || (e.kind === "task.tracker_queued" && e.op === "park") || (e.kind === "task.parked" && e.by === "holder" && e.attempt === a.id)),
          merged: end.kind === "task.done",
          started_at: iso(a.started_at),
          finished_at: iso(end.at),
        },
      ];
    })
    .sort((x, y) => x.finished_at.localeCompare(y.finished_at) || x.attempt_id - y.attempt_id);
}
