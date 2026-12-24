import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import type { Forge, Pr } from "../forges/forge";
import { authorAttr, byOperator, fromOperator } from "../session/question";
import type { Io, Repo, TicketComment } from "../types";
import { attr, INVISIBLE, once } from "../util";
import { enqueue, readyHead, ticketRef } from "./outbox";
import { pause } from "./tasks";

const DEBOUNCE_MS = 2 * 60_000;
const MAX_RUNS = 3;
const LOG_LINES = 80;
const MAX_ITEM_CHARS = 8000;

// seenAt: code-host time of the newest comment taken; the SHA lists keep the last 10 heads taken.
// ticketSeq: hub event id of the newest ticket comment a round took.
// head: the PR head the gate first saw after `attempt` reported; foreign: a later head no tender session pushed, parked for a human; held: a human held the task since.
type Cursor = { seenAt: number; ticketSeq?: number; ciShas?: string[]; dirtyShas?: string[]; rounds: number; capped?: boolean; head?: string; attempt?: number; foreign?: string; held?: boolean };

const cursorOf = (db: Database, id: number): Cursor => JSON.parse(db.query<{ c: string | null }, [number]>("SELECT feedback_cursor AS c FROM tasks WHERE id = ?").get(id)?.c ?? '{"seenAt":0,"rounds":0}');

/** Hub event id past which a ticket comment is not yet given to task `id`'s feedback round. */
export const roundAfter = (db: Database, id: number) => cursorOf(db, id).ticketSeq;

/** Operator ticket comments no session of in-review task `id` was given: taken in after the newest one attempt `attempt` reported as delivered (after its report, when it named none) and after the last round's. */
export function ticketFeedback(db: Database, id: number, attempt: number) {
  const after = Math.max(
    roundAfter(db, id) ?? 0,
    db.query<{ seq: number | null }, [number, number]>("SELECT ifnull(max(json_extract(data, '$.comments')), min(id)) AS seq FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind = 'task.in_review' AND json_extract(data, '$.attempt_id') = ?").get(id, attempt)?.seq ?? 0,
  );
  const items = db
    .query<{ id: number; data: string }, [number, number]>("SELECT id, data FROM events e WHERE subject_type = 'task' AND subject_id = ?1 AND kind = 'task.tracker_comment' AND id > ?2 AND NOT EXISTS (SELECT 1 FROM asks WHERE task_id = ?1 AND answer_ref = json_extract(e.data, '$.comment_id')) ORDER BY id")
    .all(id, after)
    .map((e) => {
      const p = JSON.parse(e.data);
      return { seq: e.id, id: p.comment_id, author: p.author, trust: p.trust, body: p.body, createdAt: p.created_at, on: "ticket" } satisfies Item;
    })
    .filter(fromOperator);
  return { after: items.at(-1)?.seq ?? after, items };
}

/** Records that a human holds task `id` (its park label or pause is set), so the next feedback read takes the PR head they leave as tender's own. */
export function humanHeld(db: Database, id: number) {
  const cur = cursorOf(db, id);
  if (cur.head && !cur.held) db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...cur, held: true } satisfies Cursor), id]);
}

type Item = TicketComment & { on?: string; cursorAt?: string; edited?: string; changes?: boolean };

const CHANGES = "(changes requested)";

// A line comment's created_at is its draft time; updated_at moves on review submission (and edit), so the cursor keys on it.
export function prItems(pr: Pick<Pr, "talk">, lines: any[]): Item[] {
  return [
    ...(pr.talk ?? []).map((c) => ({ id: c.id, body: c.body || (c.changes ? CHANGES : ""), createdAt: c.createdAt, author: c.author, ...(c.edited && { edited: c.id, changes: c.changes }) })),
    ...lines.map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", cursorAt: c.updated_at, author: c.user?.login, on: `${c.path}:${c.line ?? c.original_line}`, edited: c.updated_at !== c.created_at ? c.node_id : undefined })),
  ];
}

/** `items` of PR `url` without those someone other than their author last edited, each logged; a review requesting changes stays without its text, as only its author can request them. */
export async function unaltered(io: Io, forge: Forge, url: string, items: Item[]) {
  const ids = items.flatMap((c) => c.edited ?? []);
  const altered = ids.length ? await forge.editedByOther(io, ids) : undefined;
  return items.flatMap((c) => {
    if (!c.edited || !altered?.has(c.edited)) return c;
    once(io, `${url}: comment ${c.id} ${c.changes ? "given without its text" : "left out"}: someone other than its author last edited it`);
    return c.changes ? { ...c, body: CHANGES } : [];
  });
}

/** What the gate's PR view fetches for `prFeedback`. */
export const feedbackExtra = (r: Repo): "talk"[] => (r.feedbackAuthors.length ? ["talk"] : []);

const esc = (s: string) => (s.length > MAX_ITEM_CHARS ? `${s.slice(0, MAX_ITEM_CHARS)}\n[truncated]` : s).replace(new RegExp(`[${INVISIBLE}]`, "gu"), "").replace(/<(\s*\/?\s*)(feedback|comment|failed-check|log|conflict)\b/gi, "&lt;$1$2");

async function runLog(io: Io, repo: string, run: string) {
  try {
    const out = (await forgeOf(repo).failedLog(io, repo, run, LOG_LINES)).trimEnd();
    return out || "(log unavailable)";
  } catch (e) {
    return `(log unavailable: ${(e as Error).message})`;
  }
}

/** What `prFeedback` asks of its caller: the round limit, read only once feedback is found, and whether a human holds the task now; `delivered` gets the PR comment ids a round it opens carries. */
export type FeedbackHold = { rounds: () => Promise<number>; held?: () => boolean; parked?: () => Promise<boolean>; delivered?: (ids: string[]) => void };

/** Reopens in-review task `t` as a feedback round on its unparked PR's new author comments, its ticket's new operator comments, failed checks or conflict; parks it past `rounds`, or when someone else moved its PR head since tender's last report. */
export async function prFeedback(db: Database, at: () => number, io: Io, t: { id: number; slug: string; attempt: number }, r: Repo, pr: Pr, h: FeedbackHold): Promise<"clear" | "pending" | "round" | "capped" | "foreign"> {
  const forge = forgeOf(t.slug);
  const n = String(pr.number);
  const saved = cursorOf(db, t.id);
  const was = JSON.stringify(saved);
  // Called only for an unparked task, so a capped cursor here means a human removed the park or a new attempt is in review, unless this attempt's park never went out.
  const park = (kind: string) => db.query<{ outcome: string | null }, [number, number, string]>("SELECT outcome FROM outbox WHERE task_id = ? AND attempt_id = ? AND op = 'park' AND idempotency_key LIKE ? ORDER BY id DESC LIMIT 1").get(t.id, t.attempt, `${kind}:%`);
  if (saved.capped && park("feedback-cap")?.outcome === "superseded") return "pending";
  // No session pushes while its attempt is in review, so the head seen after its report is tender's own; a lifted hold takes the head the human left.
  // A foreign-head park that never went out holds nothing: the head is judged again.
  const lost = !!saved.foreign && park("feedback-foreign")?.outcome === "superseded";
  if (saved.attempt !== t.attempt || saved.held || saved.capped || (saved.foreign && !lost)) Object.assign(saved, { head: pr.headSha, attempt: t.attempt, foreign: undefined, held: undefined, ...(saved.capped && { rounds: 0, capped: undefined }) });
  else if (lost) saved.foreign = undefined;
  if (JSON.stringify(saved) !== was) db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify(saved), t.id]);
  const cur = saved;
  const lines = r.feedbackAuthors.length ? await forge.lineComments(io, t.slug, n) : [];
  const ok = byOperator(r.feedbackAuthors);
  const when = (c: Item) => Date.parse(c.cursorAt ?? c.createdAt) || 0;
  const onPr = await unaltered(io, forge, pr.url, prItems(pr, lines).filter((c) => when(c) > cur.seenAt && ok(c)));
  const ticket = ticketFeedback(db, t.id, t.attempt);
  const items = [...onPr, ...ticket.items].sort((a, b) => when(a) - when(b));
  const newest = items.length ? when(items.at(-1)!) : undefined;
  if (newest !== undefined && at() - newest < DEBOUNCE_MS) return "pending";
  const checks = pr.checks ?? [];
  const failed = !cur.ciShas?.includes(pr.headSha) && !checks.some((c) => c.state === "pending") ? checks.filter((c) => c.state === "failed") : [];
  const dirty = pr.mergeState === "dirty" && !cur.dirtyShas?.includes(pr.headSha);
  if (!items.length && !failed.length && !dirty) return "clear";
  const hold = db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review'").get(t.id, t.attempt);
  if (!hold) return "pending";
  // A hand-off, park, pause or cancel may have landed while the feedback was read.
  const still = () => !h.held?.() && db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review' AND NOT paused").get(t.id, t.attempt) !== null;
  if (cur.head && pr.headSha !== cur.head) {
    if (await h.parked?.()) return "pending";
    return tx(db, () => {
      if (!still()) return "pending";
      db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...cur, foreign: pr.headSha } satisfies Cursor), t.id]);
      const why = `PR feedback waiting: ${pr.head ?? "its branch"} changed by someone else since tender's last push (now at ${pr.headSha.slice(0, 12)}) on ${pr.url}; no feedback round starts until a human removes the park`;
      if (!ticketRef(db, t.id)) return pause(db, at(), null, t.id, true, { by: "hub", cause: "feedback foreign head", reason: why }), "foreign";
      const by = { taskId: t.id, attemptId: t.attempt, fence: hold.fence };
      // Unique: the branch can come back to a head parked before.
      const key = `feedback-foreign:${t.id}:${t.attempt}:${crypto.randomUUID()}`;
      enqueue(db, at(), null, t.id, { op: "park" }, `${key}:park`, by);
      enqueue(db, at(), null, t.id, { op: "comment", body: why }, `${key}:comment`, by);
      return "foreign";
    });
  }
  const rounds = await h.rounds();
  if (cur.rounds >= rounds) {
    if (await h.parked?.()) return "pending";
    return tx(db, () => {
      if (!still()) return "pending";
      db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...cur, capped: true } satisfies Cursor), t.id]);
      const why = `PR feedback stopped after ${rounds} rounds on ${pr.url}: a human is needed`;
      if (!ticketRef(db, t.id)) return pause(db, at(), null, t.id, true, { by: "hub", cause: "feedback rounds", reason: why }), "capped";
      const by = { taskId: t.id, attemptId: t.attempt, fence: hold.fence };
      enqueue(db, at(), null, t.id, { op: "park" }, `feedback-cap:${t.id}:${t.attempt}:park`, by);
      enqueue(db, at(), null, t.id, { op: "comment", body: why }, `feedback-cap:${t.id}:${t.attempt}:comment`, by);
      return "capped";
    });
  }
  const runs = [...new Set(failed.map((c) => c.run).filter((x): x is string => !!x))].slice(0, MAX_RUNS);
  const logs = await Promise.all(runs.map((id) => runLog(io, t.slug, id)));
  // A hand-off or park may have landed while the feedback was read.
  if (await h.parked?.()) return "pending";
  const text = [
    `<feedback task="T-${t.id}" pr="${attr(pr.url)}">`,
    ...items.map((c) => `<comment from="${authorAttr(c)}"${c.on ? ` on="${attr(c.on)}"` : ""}>\n${esc(c.body)}\n</comment>`),
    ...failed.map((c) => `<failed-check name="${attr(String(c.name ?? "?"))}" url="${attr(String(c.url ?? ""))}"/>`),
    ...logs.map((l, i) => `<log run="${runs[i]}" lines="${forge.failedLogNote(LOG_LINES)}">\n${esc(l)}\n</log>`),
    ...(dirty ? [`<conflict>The PR conflicts with origin/${attr(pr.base)}: rebase on it, resolve the conflicts, run the tests and push with --force-with-lease.</conflict>`] : []),
    "</feedback>\n",
  ].join("\n");
  const next: Cursor = { seenAt: Math.max(cur.seenAt, ...onPr.map(when)), ticketSeq: ticket.after, ciShas: failed.length ? [...(cur.ciShas ?? []), pr.headSha].slice(-10) : cur.ciShas, dirtyShas: dirty ? [...(cur.dirtyShas ?? []), pr.headSha].slice(-10) : cur.dirtyShas, rounds: cur.rounds + 1, head: cur.head, attempt: cur.attempt };
  return tx(db, () => {
    const now = at();
    if (!still()) return "pending";
    const opened = db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = ?2, feedback_cursor = ?3, updated_at = ?4 WHERE id = ?5 AND attempt_id = ?1 AND state = 'in_review' AND NOT paused", [t.attempt, text, JSON.stringify(next), now, t.id]).changes;
    if (!opened) return "pending";
    append(db, { at: now, actorId: null, kind: "task.feedback", subjectType: "task", subjectId: t.id, payload: { attempt_id: t.attempt, pr: pr.url, round: next.rounds, comments: items.length, failed_checks: failed.length, conflict: dirty } });
    if (readyHead(db, t.id) !== null) enqueue(db, now, null, t.id, { op: "to_review", note: `back in review, new feedback: ${pr.url}`, ready: true }, `feedback:${t.id}:${t.attempt}:${next.rounds}`);
    h.delivered?.(items.filter((c) => onPr.includes(c)).map((c) => c.id));
    return "round";
  });
}
