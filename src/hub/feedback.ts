import type { Database } from "bun:sqlite";
import { append, tx, txUnsynced } from "../db";
import { forgeOf } from "../forges";
import type { Forge, Pr } from "../forges/forge";
import { CI_GRACE_MS } from "../review/merge";
import { authorAttr, byOperator, fromOperator } from "../session/question";
import type { Io, Repo, TicketComment } from "../types";
import { attr, INVISIBLE, once, truncate } from "../util";
import { enqueue, readyHead, ticketRef } from "./outbox";
import { pause } from "./tasks";

const DEBOUNCE_MS = 2 * 60_000;
const MAX_RUNS = 3;
const LOG_LINES = 80;
const MAX_ITEM_CHARS = 8000;

// seenAt: code-host time of the newest comment taken; the SHA lists keep the last 10 heads taken.
// ticketSeq: hub event id of the newest ticket comment a round took.
// head: the only PR head that is tender's: the commit a report named (else the first head seen after it), or what a human left when lifting a park, whichever came last.
// wait: until when another head counts as a stale GitHub answer; 0 from a report that named `head` until the gate next reads the PR. hold: why rounds wait for a human, with the later head no tender session pushed for `foreign`.
// gate: what the gate last found for `attempt`, when and on which PR head, and what held it; for `why` only, it steers nothing.
export type Cursor = { seenAt: number; ticketSeq?: number; ciShas?: string[]; dirtyShas?: string[]; rounds: number; head?: string; wait?: number; attempt?: number; hold?: { by: "cap" | "human" | "red" } | { by: "foreign"; head: string }; gate?: { attempt: number; at: number; text: string; head?: string; held?: "pause" | "label" } };

const cursorOf = (db: Database, id: number): Cursor => JSON.parse(db.query<{ c: string | null }, [number]>("SELECT feedback_cursor AS c FROM tasks WHERE id = ?").get(id)?.c ?? '{"seenAt":0,"rounds":0}');

export const roundAfter = (db: Database, id: number) => cursorOf(db, id).ticketSeq;

/** Counts from the newest comment the attempt reported as delivered, or from its report when it named none. */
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

/** So the next feedback read takes the PR head the human leaves as tender's own. */
export function humanHeld(db: Database, id: number, attempt: number) {
  const cur = cursorOf(db, id);
  if (!cur.hold || cur.attempt !== attempt) db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...cur, attempt, hold: cur.hold ?? { by: "human" } } satisfies Cursor), id]);
}

export const gateSaid = (db: Database, id: number, gate: NonNullable<Cursor["gate"]>) =>
  txUnsynced(db, () => void db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ? AND attempt_id = ?", [JSON.stringify({ ...cursorOf(db, id), gate } satisfies Cursor), id, gate.attempt]));

type Item = TicketComment & { on?: string; cursorAt?: string; edited?: string; changes?: boolean };

const CHANGES = "(changes requested)";

// A line comment's created_at is its draft time; updated_at moves on review submission (and edit), so the cursor keys on it.
export function prItems(pr: Pick<Pr, "talk">, lines: any[]): Item[] {
  return [
    ...(pr.talk ?? []).map((c) => ({ id: c.id, body: c.body || (c.changes ? CHANGES : ""), createdAt: c.createdAt, author: c.author, ...(c.edited && { edited: c.id, changes: c.changes }) })),
    ...lines.map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", cursorAt: c.updated_at, author: c.user?.login, on: `${c.path}:${c.line ?? c.original_line}`, edited: c.updated_at !== c.created_at ? c.node_id : undefined })),
  ];
}

/** A review requesting changes stays without its text, as only its author can request them. */
export async function unaltered(io: Io, forge: Forge, url: string, items: Item[]) {
  const ids = items.flatMap((c) => c.edited ?? []);
  const altered = ids.length ? await forge.editedByOther(io, ids) : undefined;
  return items.flatMap((c) => {
    if (!c.edited || !altered?.has(c.edited)) return c;
    once(io, `${url}: comment ${c.id} ${c.changes ? "given without its text" : "left out"}: someone other than its author last edited it`);
    return c.changes ? { ...c, body: CHANGES } : [];
  });
}

export const feedbackExtra = (r: Repo): "talk"[] => (r.feedbackAuthors.length ? ["talk"] : []);

const esc = (s: string) => (s.length > MAX_ITEM_CHARS ? `${truncate(s, MAX_ITEM_CHARS)}\n[truncated]` : s).replace(new RegExp(`[${INVISIBLE}]`, "gu"), "").replace(/<(\s*\/?\s*)(feedback|comment|failed-check|log|conflict)\b/gi, "&lt;$1$2");

async function runLog(io: Io, repo: string, run: string) {
  try {
    const out = (await forgeOf(repo).failedLog(io, repo, run, LOG_LINES)).trimEnd();
    return out || "(log unavailable)";
  } catch (e) {
    return `(log unavailable: ${(e as Error).message})`;
  }
}

export type FeedbackHold = { rounds: () => Promise<number>; held?: () => boolean; parked?: () => Promise<boolean>; delivered?: (ids: string[]) => void };

export async function prFeedback(db: Database, at: () => number, io: Io, t: { id: number; slug: string; attempt: number }, r: Repo, pr: Pr, h: FeedbackHold): Promise<"clear" | "pending" | "round" | "capped" | "foreign" | "red"> {
  const forge = forgeOf(t.slug);
  const n = String(pr.number);
  let cur = cursorOf(db, t.id);
  // Called only for an unparked task, so a hold here was lifted; one from an earlier attempt was lifted before this attempt's claim, so its report came last.
  const first = cur.attempt !== t.attempt || !!cur.hold;
  if (first) {
    const others = (shas?: string[]) => shas?.filter((s) => s !== pr.headSha);
    const again = !!cur.hold && [cur.ciShas, cur.dirtyShas].some((s) => s?.includes(pr.headSha));
    const take = cur.wait === undefined || (!!cur.hold && cur.attempt === t.attempt);
    cur = { ...cur, ...(take && { head: pr.headSha, wait: undefined }), attempt: t.attempt, hold: undefined, ...(again && { ciShas: others(cur.ciShas), dirtyShas: others(cur.dirtyShas) }), ...((again || cur.hold?.by === "cap" || cur.hold?.by === "red") && { rounds: 0 }) };
  }
  const own = pr.headSha === cur.head;
  const seen = () => {
    const heads = db.query<{ head: string; attempt: number }, [number]>("SELECT json_extract(data, '$.head') AS head, json_extract(data, '$.attempt_id') AS attempt FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind = 'task.in_review' AND json_extract(data, '$.head') IS NOT NULL").all(t.id);
    return heads.some((h) => h.attempt === t.attempt) && (heads.some((h) => h.head === pr.headSha) || [cur.ciShas, cur.dirtyShas].some((s) => s?.includes(pr.headSha)));
  };
  // Until GitHub shows the reported head, any other may be an earlier push of that session; after that only a head seen before can be stale.
  const wait = own ? undefined : cur.wait || (cur.wait === 0 || seen() ? at() + CI_GRACE_MS : undefined);
  if (first || wait !== cur.wait) db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify((cur = { ...cur, wait })), t.id]);
  if (wait !== undefined && at() < wait) return "pending";
  const lines = r.feedbackAuthors.length ? await forge.lineComments(io, t.slug, n) : [];
  const ok = byOperator(r.feedbackAuthors);
  const when = (c: Item) => Date.parse(c.cursorAt ?? c.createdAt) || 0;
  const onPr = await unaltered(io, forge, pr.url, prItems(pr, lines).filter((c) => when(c) > cur.seenAt && ok(c)));
  const ticket = ticketFeedback(db, t.id, t.attempt);
  const items = [...onPr, ...ticket.items].sort((a, b) => when(a) - when(b));
  const newest = items.length ? when(items.at(-1)!) : undefined;
  if (newest !== undefined && at() - newest < DEBOUNCE_MS) return "pending";
  const checks = pr.checks ?? [];
  const running = checks.some((c) => c.state === "pending");
  const red = running ? [] : checks.filter((c) => c.state === "failed");
  const failed = cur.ciShas?.includes(pr.headSha) ? [] : red;
  const conflict = pr.mergeState === "dirty";
  const dirty = conflict && !cur.dirtyShas?.includes(pr.headSha);
  const nothing = !items.length && !failed.length && !dirty;
  // On the first view GitHub may still show the head from before the attempt's push.
  const settling = first || running || pr.mergeable === "unknown" || at() - Date.parse(pr.updatedAt ?? "") < CI_GRACE_MS || (!!pr.noiseUnread && !conflict);
  if (nothing && (settling || !(red.length || conflict))) return "clear";
  const hold = db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review'").get(t.id, t.attempt);
  if (!hold) return "pending";
  // A hand-off, park, pause, cancel or report of another head may have landed while the feedback was read.
  const still = () => !h.held?.() && JSON.stringify(cursorOf(db, t.id)) === JSON.stringify(cur) && db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review' AND NOT paused").get(t.id, t.attempt) !== null;
  const parkFor = async (by: NonNullable<Cursor["hold"]>, cause: string, why: string, result: "foreign" | "capped" | "red") => {
    if (await h.parked?.()) return "pending";
    return tx(db, () => {
      if (!still()) return "pending";
      // A ticket comment taken in since the read gets its round first.
      if (by.by === "red" && ticketFeedback(db, t.id, t.attempt).items.length) return "pending";
      db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...cur, hold: by } satisfies Cursor), t.id]);
      if (!ticketRef(db, t.id)) return pause(db, at(), null, t.id, true, { by: "hub", cause, reason: why }), result;
      const holder = { taskId: t.id, attemptId: t.attempt, fence: hold.fence };
      // Unique: one attempt can hit the limit, or see the same foreign head, more than once.
      const key = `feedback-${by.by}:${t.id}:${t.attempt}:${crypto.randomUUID()}`;
      if (readyHead(db, t.id) !== null) enqueue(db, at(), null, t.id, { op: "to_review", note: `back in review, new feedback: ${pr.url}`, ready: true }, `${key}:review`, holder);
      enqueue(db, at(), null, t.id, { op: "park" }, `${key}:park`, holder);
      // No holder: with one, enqueue would reuse an earlier park's same comment that still waits for a retry.
      enqueue(db, at(), null, t.id, { op: "comment", body: why }, `${key}:comment`);
      return result;
    });
  };
  if (nothing) {
    const what = [red.length && "checks fail", conflict && "it conflicts with its base"].filter(Boolean).join(" and ");
    return parkFor({ by: "red" }, "feedback red", `PR needs a human: ${what} at ${pr.headSha.slice(0, 12)} and no further feedback round is scheduled: ${pr.url}. Remove the park to start one`, "red");
  }
  if (!own) {
    const why = `PR feedback waiting: ${pr.head ?? "its branch"} changed by someone else since tender's last push (now at ${pr.headSha.slice(0, 12)}) on ${pr.url}; no feedback round starts until a human removes the park`;
    return parkFor({ by: "foreign", head: pr.headSha }, "feedback foreign head", why, "foreign");
  }
  const rounds = await h.rounds();
  if (cur.rounds >= rounds) return parkFor({ by: "cap" }, "feedback rounds", `PR feedback stopped after ${rounds} round${rounds === 1 ? "" : "s"} on ${pr.url}: a human is needed. Finish it by hand, or remove the park to allow ${rounds} more, starting with the feedback that waits`, "capped");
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
