import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { userKey } from "../trackers";
import { unmention } from "../review/findings";
import { pickAnswer } from "../session/question";
import type { TicketComment } from "../types";
import { HubError } from "./auth";
import { MAX_MESSAGE } from "./messages";
import { enqueue, ticketRef } from "./outbox";
import { held, type Hold, type State } from "./tasks";

export const MAX_ASK = 16_000;
export const MAX_ANSWER = 8000;
// A held envelope escapes each character of its message to at most five.
export const MAX_HOLD = 5 * MAX_MESSAGE + 1000;

type Ask = { id: number; task_id: number; kind: "question" | "hold"; from_id: number; to_owner_id: number; attempt_id: number | null; session: string | null; question: string; state: string; from_state: State | null };

function ownerOf(db: Database, id: number) {
  const owner = db.query<{ id: number }, [number]>("SELECT ifnull(owner_id, id) AS id FROM identities WHERE id = ? AND (owner_id IS NOT NULL OR kind = 'human')").get(id)?.id;
  if (owner === undefined) throw new HubError("forbidden", 403, `identity ${id} has no human owner to ask`);
  return owner;
}
const insert = (db: Database, at: number, a: Omit<Ask, "id" | "state">) =>
  Number(db.run("INSERT INTO asks (task_id, kind, from_id, to_owner_id, attempt_id, session, question, state, from_state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)", [a.task_id, a.kind, a.from_id, a.to_owner_id, a.attempt_id, a.session, a.question, a.from_state, at]).lastInsertRowid);

/** The holder's question to its human owner: the task is `blocked: awaiting_human`, its claim kept, until the owner answers; it replaces the task's open question. */
export function ask(db: Database, at: number, actor: number, h: Hold & { question: string }) {
  return tx(db, () => {
    const t = held(db, at, actor, h);
    const prior = db.query<{ from_state: State }, [number]>("SELECT from_state FROM asks WHERE task_id = ? AND kind = 'question' AND state = 'open'").get(t.id);
    db.run("UPDATE asks SET state = 'dismissed' WHERE task_id = ? AND kind = 'question' AND state = 'open'", [t.id]);
    const id = insert(db, at, { task_id: t.id, kind: "question", from_id: actor, to_owner_id: ownerOf(db, actor), attempt_id: h.attemptId, session: null, question: h.question, from_state: t.state === "blocked" ? prior!.from_state : t.state });
    db.run("UPDATE tasks SET state = 'blocked', updated_at = ? WHERE id = ?", [at, t.id]);
    append(db, { at, actorId: actor, kind: "task.blocked", subjectType: "task", subjectId: t.id, payload: { by: "hub", cause: "awaiting_human", ask_id: id, attempt_id: h.attemptId, fence: h.fence } });
    const ref = ticketRef(db, t.id);
    if (ref) enqueue(db, at, actor, t.id, { op: "comment", body: `question from agent:\n\n${unmention(h.question, ref.system)}` }, `ask:${id}`);
    return { ask_id: id };
  });
}

/** A node keeps a message from its `session` for the owner of its identity to release. */
export const hold = (db: Database, at: number, actor: number, taskId: number, session: string, text: string) =>
  tx(db, () => ({ ask_id: insert(db, at, { task_id: taskId, kind: "hold", from_id: actor, to_owner_id: ownerOf(db, actor), attempt_id: null, session, question: text, from_state: null }) }));

/** The owner's answer: a question's unblocks its task while the asking attempt still holds it, and a hold's releases the message to its node. Any other identity is refused. */
export function answer(db: Database, at: number, actor: number, askId: number, text?: string, via = "hub", ref?: string) {
  return tx(db, () => {
    const a = db.query<Ask, [number]>("SELECT * FROM asks WHERE id = ?").get(askId);
    if (!a) throw new HubError("not_found", 404, `no ask ${askId}`);
    if (a.to_owner_id !== actor) throw new HubError("forbidden", 403, `only the owner it is for can answer ask ${askId}`);
    if (a.state !== "open") throw new HubError("ask_closed", 409, `ask ${askId} is ${a.state}`);
    if (a.kind === "question" && !text?.trim()) throw new HubError("bad_request", 400, "a question needs an answer");
    db.run("UPDATE asks SET state = 'answered', answer = ?, answered_by = ?, answered_at = ?, answer_ref = ? WHERE id = ?", [text ?? null, actor, at, ref ?? null, askId]);
    if (a.kind === "hold") {
      // With its task's repo, so the feed shows the released message only to a token that still covers it.
      const repo = db.query<{ slug: string }, [number]>("SELECT r.slug FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = ?").get(a.task_id)!.slug;
      return void append(db, { at, actorId: actor, kind: "hold.released", subjectType: "identity", subjectId: a.from_id, payload: { ask_id: askId, task: `T-${a.task_id}`, session: a.session, text: a.question }, repo });
    }
    append(db, { at, actorId: actor, kind: "ask.answered", subjectType: "task", subjectId: a.task_id, payload: { ask_id: askId, answer: text, via } });
    // A lease that ran out while it waited orphans the task, as the sweep would have.
    const t = db.query<{ state: string; fence: number }, [string | null, number, number, number | null]>("UPDATE tasks SET state = iif(lease_expires_at > ?2, ?1, 'orphaned'), updated_at = ?2 WHERE id = ?3 AND state = 'blocked' AND attempt_id = ?4 RETURNING state, fence").get(a.from_state, at, a.task_id, a.attempt_id);
    if (t) append(db, { at, actorId: actor, kind: "task.unblocked", subjectType: "task", subjectId: a.task_id, payload: { by: "owner", ask_id: askId, state: t.state } });
    if (t?.state === "orphaned") append(db, { at, actorId: null, kind: "task.orphaned", subjectType: "task", subjectId: a.task_id, payload: { attempt_id: a.attempt_id, fence: t.fence } });
  });
}

/** A tracker comment answers its task's open question when its author is mapped, as `owner` or `allowlisted`, to the human the question is for, or is one of `authors(repo)` (the repo's `feedbackAuthors`). */
export function trackerAnswer(db: Database, at: number, system: string, taskId: number, c: TicketComment, authors?: (repo: string) => string[]) {
  if (!c.body.trim()) return;
  const a = db
    .query<{ id: number; owner: number; created_at: number; repo: string }, [number]>(
      "SELECT a.id, a.to_owner_id AS owner, a.created_at, r.slug AS repo FROM asks a JOIN tasks t ON t.id = a.task_id JOIN repos r ON r.id = t.repo_id WHERE a.task_id = ? AND a.kind = 'question' AND a.state = 'open' ORDER BY a.id DESC LIMIT 1",
    )
    .get(taskId);
  if (!a) return;
  const mapped = c.authorId && db.query("SELECT 1 FROM external_identities WHERE identity_id = ? AND tracker = ? AND external_user_id = ? AND trust IN ('owner', 'allowlisted')").get(a.owner, system, userKey(system, c.authorId));
  const who = mapped ? (c.author ?? c.authorId!) : c.author;
  if (pickAnswer([{ ...c, author: who }], a.created_at, mapped ? [who!] : (authors?.(a.repo) ?? []))) answer(db, at, a.owner, a.id, c.body.trim().slice(0, MAX_ANSWER), "tracker", c.id);
}

/** The asks for or from `identityId` on tasks in `repos`, oldest first. */
export const asks = (db: Database, identityId: number, repos: string[], taskId?: number, state?: string) =>
  db
    .query(
      "SELECT a.id, 'T-' || a.task_id AS task, a.kind, f.name AS 'from', a.question, a.session, a.state, a.answer, o.name AS answered_by, a.answered_at, a.answer_ref, a.created_at FROM asks a JOIN identities f ON f.id = a.from_id LEFT JOIN identities o ON o.id = a.answered_by JOIN tasks t ON t.id = a.task_id JOIN repos r ON r.id = t.repo_id WHERE ?1 IN (a.to_owner_id, a.from_id) AND (?2 IS NULL OR a.task_id = ?2) AND (?3 IS NULL OR a.state = ?3) AND (?4 OR r.slug IN (SELECT value FROM json_each(?5))) ORDER BY a.id LIMIT 500",
    )
    .all(identityId, taskId ?? null, state ?? null, repos.includes("*") ? 1 : 0, JSON.stringify(repos));
