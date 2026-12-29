import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { userKey } from "../trackers";
import { unmention } from "../review/findings";
import type { TicketComment } from "../types";
import { HubError } from "./auth";
import { enqueue, ticketRef } from "./outbox";
import { STALE_MS } from "./presence";
import { held, type Hold, repoOf } from "./tasks";
import { type State } from "../protocol";
import { truncate } from "../util";

export const MAX_ASK = 16_000;
export const MAX_ANSWER = 8000;

type Ask = { id: number; task_id: number; kind: "question" | "hold"; from_id: number; to_owner_id: number; attempt_id: number | null; session: string | null; question: string; state: string; from_state: State | null };

function ownerOf(db: Database, id: number) {
  const owner = db.query<{ id: number }, [number]>("SELECT ifnull(owner_id, id) AS id FROM identities WHERE id = ? AND (owner_id IS NOT NULL OR kind = 'human')").get(id)?.id;
  if (owner === undefined) throw new HubError("forbidden", 403, `identity ${id} has no human owner to ask`);
  return owner;
}
const insert = (db: Database, at: number, a: Omit<Ask, "id" | "state">) =>
  Number(db.run("INSERT INTO asks (task_id, kind, from_id, to_owner_id, attempt_id, session, question, state, from_state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)", [a.task_id, a.kind, a.from_id, a.to_owner_id, a.attempt_id, a.session, a.question, a.from_state, at]).lastInsertRowid);

function post(db: Database, at: number, actor: number, taskId: number, id: number, question: string) {
  const ref = ticketRef(db, taskId);
  if (ref) enqueue(db, at, actor, taskId, { op: "comment", body: `question from agent:\n\n${unmention(question, ref.system)}` }, `ask:${id}`);
}

const noteAnswered = (db: Database, at: number, actor: number, taskId: number, askId: number) =>
  enqueue(db, at, actor, taskId, { op: "comment", body: "the agent's question was answered outside this ticket; no reply is needed here." }, `ask:${askId}:answered`);

/** The ask whose question this outbox key posts. */
export const asked = (key: string) => Number(/^ask:(\d+)$/.exec(key)?.[1]) || undefined;

/** Once a question's row is done: takes a reply that waited for it, or tells the ticket that it was answered on the hub meanwhile. */
export function settledAsk(db: Database, at: number, r: { idempotency_key: string; task_id: number }) {
  const id = asked(r.idempotency_key);
  if (!id) return;
  const by = db.query<{ by: number }, [number]>("SELECT a.answered_by AS by FROM asks a JOIN outbox o ON o.idempotency_key = 'ask:' || a.id WHERE a.id = ? AND a.state = 'answered' AND a.answer_ref IS NULL AND o.outcome IN ('sent', 'unconfirmed')").get(id)?.by;
  if (by !== undefined) noteAnswered(db, at, by, r.task_id, id);
  takeAnswer(db, at, r.task_id);
}

/** An answer puts the task back to `working`, as a question shows its session started. */
export function ask(db: Database, at: number, actor: number, h: Hold & { question: string }) {
  return tx(db, () => {
    const t = held(db, at, actor, h);
    const prior = db.query<{ from_state: State }, [number]>("SELECT from_state FROM asks WHERE task_id = ? AND kind = 'question' AND state = 'open'").get(t.id);
    db.run("UPDATE asks SET state = 'dismissed' WHERE task_id = ? AND kind = 'question' AND state = 'open'", [t.id]);
    const id = insert(db, at, { task_id: t.id, kind: "question", from_id: actor, to_owner_id: ownerOf(db, actor), attempt_id: h.attemptId, session: null, question: h.question, from_state: t.state === "blocked" ? prior!.from_state : t.state === "claimed" ? "working" : t.state });
    db.run("UPDATE tasks SET state = 'blocked', block_cause = 'awaiting_human', updated_at = ? WHERE id = ?", [at, t.id]);
    append(db, { at, actorId: actor, kind: "task.blocked", subjectType: "task", subjectId: t.id, payload: { by: "hub", cause: "awaiting_human", ask_id: id, attempt_id: h.attemptId, fence: h.fence } });
    post(db, at, actor, t.id, id, h.question);
    return { ask_id: id };
  });
}

export const hold = (db: Database, at: number, actor: number, taskId: number, session: string, text: string) =>
  tx(db, () => ({ ask_id: insert(db, at, { task_id: taskId, kind: "hold", from_id: actor, to_owner_id: ownerOf(db, actor), attempt_id: null, session, question: text, from_state: null }) }));

function openAsk(db: Database, actor: number, askId: number) {
  const a = db.query<Ask, [number]>("SELECT * FROM asks WHERE id = ?").get(askId);
  if (!a) throw new HubError("not_found", 404, `no ask ${askId}`);
  if (a.to_owner_id !== actor) throw new HubError("forbidden", 403, `only the owner it is for can answer ask ${askId}`);
  if (a.state !== "open") throw new HubError("ask_closed", 409, `ask ${askId} is ${a.state}`);
  return a;
}

/** Drops a held message for good. */
export const refuse = (db: Database, at: number, actor: number, askId: number) =>
  tx(db, () => {
    if (openAsk(db, actor, askId).kind !== "hold") throw new HubError("bad_request", 400, `ask ${askId} is a question: only a held message can be refused`);
    db.run("UPDATE asks SET state = 'dismissed', answered_by = ?, answered_at = ? WHERE id = ?", [actor, at, askId]);
  });

/** Drops what is held for the sessions `node` no longer reports; a new message may be for one its report just missed. */
export const dropGone = (db: Database, at: number, node: number, sessions: string[]) =>
  db.run("UPDATE asks SET state = 'dismissed', answered_at = ?1 WHERE kind = 'hold' AND state = 'open' AND to_owner_id = (SELECT ifnull(owner_id, id) FROM identities WHERE id = ?2) AND from_id = ?2 AND created_at <= ?3 AND session NOT IN (SELECT value FROM json_each(?4))", [at, node, at - STALE_MS, JSON.stringify(sessions)]);

export function answer(db: Database, at: number, actor: number, askId: number, text?: string, via = "hub", ref?: string) {
  return tx(db, () => {
    const a = openAsk(db, actor, askId);
    if (a.kind === "question" && !text?.trim()) throw new HubError("bad_request", 400, "a question needs an answer");
    if (a.kind === "hold" && text !== undefined) throw new HubError("bad_request", 400, `ask ${askId} is a held message, which takes no answer: \`tender asks release ${askId}\` delivers it, \`tender asks refuse ${askId}\` drops it`);
    db.run("UPDATE asks SET state = 'answered', answer = ?, answered_by = ?, answered_at = ?, answer_ref = ? WHERE id = ?", [text ?? null, actor, at, ref ?? null, askId]);
    if (a.kind === "hold") {
      // With its task's repo, so the feed shows the released message only to a token that still covers it.
      const repo = repoOf(db, a.task_id)!;
      return void append(db, { at, actorId: actor, kind: "hold.released", subjectType: "identity", subjectId: a.from_id, payload: { ask_id: askId, task: `T-${a.task_id}`, session: a.session, text: a.question }, repo });
    }
    if (via === "hub" && db.query("SELECT 1 FROM outbox WHERE idempotency_key = ? AND outcome IN ('sent', 'unconfirmed')").get(`ask:${askId}`)) noteAnswered(db, at, actor, a.task_id, askId);
    append(db, { at, actorId: actor, kind: "ask.answered", subjectType: "task", subjectId: a.task_id, payload: { ask_id: askId, answer: text, via } });
    // A lease that ran out while it waited orphans the task, as the sweep would have.
    const t = db.query<{ state: string; fence: number }, [string | null, number, number, number | null]>("UPDATE tasks SET state = iif(lease_expires_at > ?2, ?1, 'orphaned'), block_cause = NULL, updated_at = ?2 WHERE id = ?3 AND state = 'blocked' AND attempt_id = ?4 RETURNING state, fence").get(a.from_state, at, a.task_id, a.attempt_id);
    if (t) append(db, { at, actorId: actor, kind: "task.unblocked", subjectType: "task", subjectId: a.task_id, payload: { by: "owner", ask_id: askId, state: t.state } });
    if (t?.state === "orphaned") append(db, { at, actorId: null, kind: "task.orphaned", subjectType: "task", subjectId: a.task_id, payload: { attempt_id: a.attempt_id, fence: t.fence } });
  });
}

/** The task's open question, when this comment's author may answer it. */
export function mayAnswer(db: Database, system: string, taskId: number, c: Pick<TicketComment, "body" | "author" | "authorId">, listed: boolean) {
  if (!c.body.trim() || /^\s*tender:/i.test(c.body)) return;
  const a = db.query<{ id: number; owner: number }, [number]>("SELECT id, to_owner_id AS owner FROM asks WHERE task_id = ? AND kind = 'question' AND state = 'open'").get(taskId);
  const mapped = a && !!c.authorId && !!db.query("SELECT 1 FROM external_identities WHERE identity_id = ? AND tracker = ? AND external_user_id = ? AND trust IN ('owner', 'allowlisted')").get(a.owner, system, userKey(system, c.authorId));
  return (listed && !!c.author) || mapped ? a?.id : undefined;
}

/** Answers the task's open question with the first comment written after the question was on the ticket; until it is there, comments wait. */
export function takeAnswer(db: Database, at: number, taskId: number) {
  const a = db
    .query<{ id: number; owner: number; from_id: number; question: string; row: number | null; result: string | null; sent_at: number | null; done_at: number | null }, [number]>(
      "SELECT a.id, a.to_owner_id AS owner, a.from_id, a.question, o.id AS row, o.result, json_extract(o.payload, '$.sent_at') AS sent_at, o.done_at FROM asks a LEFT JOIN outbox o ON o.idempotency_key = 'ask:' || a.id WHERE a.task_id = ? AND a.kind = 'question' AND a.state = 'open'",
    )
    .get(taskId);
  if (!a) return;
  // Asked before the task had a ticket.
  if (a.row === null) return post(db, at, a.from_id, taskId, a.id, a.question);
  if (a.done_at === null) return;
  const posted = Date.parse(a.result ?? "");
  const sent = a.sent_at ?? a.done_at;
  const said = db.query<{ at: string; data: string }, [number, number]>("SELECT at, data FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind = 'task.tracker_comment' AND json_extract(data, '$.ask_id') = ? ORDER BY id").all(taskId, a.id).map((e) => { const x = JSON.parse(e.data); return { ...x, read: Date.parse(e.at), made: Date.parse(x.created_at) }; }).filter((x) => !Number.isNaN(x.made));
  // The tracker's time for the question compares two readings of one clock. Without it only a comment both made and read after the send counts, so an older "approved" never answers.
  const c = said.find((x) => (posted ? x.made > posted && x.read >= sent : x.read > sent && x.made > sent));
  if (c) answer(db, at, a.owner, a.id, truncate(c.body.trim(), MAX_ANSWER), "tracker", c.comment_id);
  else if (said.length) enqueue(db, at, a.from_id, taskId, { op: "comment", body: "a comment here was written before the agent's question was posted, so it was not taken as the answer. To answer the question, comment again." }, `ask:${a.id}:early`);
}

/** The first comment past `after` that may yet answer a question the hub has sent but not read back; one read before the last send never does (`takeAnswer`). */
export function undecided(db: Database, taskId: number, after: number) {
  const q = db.query<{ id: number; sent_at: number | null }, [number]>("SELECT a.id, json_extract(o.payload, '$.sent_at') AS sent_at FROM asks a JOIN outbox o ON o.idempotency_key = 'ask:' || a.id WHERE a.task_id = ? AND a.kind = 'question' AND a.state = 'open' AND o.done_at IS NULL").get(taskId);
  if (!q || q.sent_at === null) return;
  return db.query<{ id: number | null }, [number, number, number, string]>("SELECT min(id) AS id FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind = 'task.tracker_comment' AND id > ? AND json_extract(data, '$.ask_id') = ? AND at >= ?").get(taskId, after, q.id, new Date(q.sent_at).toISOString())?.id ?? undefined;
}

export const asks = (db: Database, identityId: number, repos: string[], taskId?: number, state?: string) =>
  db
    .query(
      "SELECT a.id, 'T-' || a.task_id AS task, a.kind, f.name AS 'from', a.question, a.session, a.state, a.answer, o.name AS answered_by, a.answered_at, a.answer_ref, a.created_at FROM asks a JOIN identities f ON f.id = a.from_id LEFT JOIN identities o ON o.id = a.answered_by JOIN tasks t ON t.id = a.task_id JOIN repos r ON r.id = t.repo_id WHERE ?1 IN (a.to_owner_id, a.from_id) AND (?2 IS NULL OR a.task_id = ?2) AND (?3 IS NULL OR a.state = ?3) AND (?4 OR r.slug IN (SELECT value FROM json_each(?5))) ORDER BY a.id LIMIT 500",
    )
    .all(identityId, taskId ?? null, state ?? null, repos.includes("*") ? 1 : 0, JSON.stringify(repos));
