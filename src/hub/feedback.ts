import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import type { Pr } from "../forges/forge";
import { byOperator } from "../session/question";
import type { Io, Repo, TicketComment } from "../types";
import { attr } from "../util";
import { enqueue, readyHead, ticketRef } from "./outbox";
import { pause } from "./tasks";

const DEBOUNCE_MS = 2 * 60_000;
const MAX_RUNS = 3;
const LOG_LINES = 80;
const MAX_ITEM_CHARS = 8000;

// seenAt: code-host time of the newest comment taken; the SHA lists keep the last 10 heads taken.
// head: the PR head the gate first saw after `task.in_review` event `report`; foreign: a later head no tender session pushed, held for a human.
type Cursor = { seenAt: number; ciShas?: string[]; dirtyShas?: string[]; rounds: number; capped?: boolean; head?: string; report?: number; foreign?: string };

type Item = TicketComment & { on?: string; cursorAt?: string };

// A line comment's created_at is its draft time; updated_at moves on review submission (and edit), so the cursor keys on it.
export function prItems(pr: Pick<Pr, "talk">, lines: any[]): Item[] {
  return [
    ...(pr.talk ?? []).map((c) => ({ id: c.id, body: c.body || (c.changes ? "(changes requested)" : ""), createdAt: c.createdAt, author: c.author })),
    ...lines.map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", cursorAt: c.updated_at, author: c.user?.login, on: `${c.path}:${c.line ?? c.original_line}` })),
  ];
}

/** What the gate's PR view fetches for `prFeedback`. */
export const feedbackExtra = (r: Repo): "talk"[] => (r.feedbackAuthors.length ? ["talk"] : []);

const esc = (s: string) => (s.length > MAX_ITEM_CHARS ? `${s.slice(0, MAX_ITEM_CHARS)}\n[truncated]` : s).replace(/<\/(feedback|comment|log)/gi, "&lt;/$1");

async function runLog(io: Io, repo: string, run: string) {
  try {
    const out = (await forgeOf(repo).failedLog(io, repo, run, LOG_LINES)).trimEnd();
    return out || "(log unavailable)";
  } catch (e) {
    return `(log unavailable: ${(e as Error).message})`;
  }
}

/** What `prFeedback` asks of its caller: the round limit, read only once feedback is found, and whether a human holds the task now; `delivered` gets the comment ids a round it opens carries. */
export type FeedbackHold = { rounds: () => Promise<number>; held?: () => boolean; parked?: () => Promise<boolean>; delivered?: (ids: string[]) => void };

/** Reopens in-review task `t` as a feedback round on its unparked PR's new author comments, failed checks or conflict; parks it past `rounds`, or when someone else moved its PR head since tender's last report. */
export async function prFeedback(db: Database, at: () => number, io: Io, t: { id: number; slug: string; attempt: number }, r: Repo, pr: Pr, h: FeedbackHold): Promise<"clear" | "pending" | "round" | "capped" | "foreign"> {
  const forge = forgeOf(t.slug);
  const n = String(pr.number);
  const saved: Cursor = JSON.parse(db.query<{ c: string | null }, [number]>("SELECT feedback_cursor AS c FROM tasks WHERE id = ?").get(t.id)?.c ?? '{"seenAt":0,"rounds":0}');
  // Called only for an unparked task, so a capped cursor here means a human removed the park, unless the park never went out.
  const park = (kind: string) => db.query<{ outcome: string | null }, [number, string]>("SELECT outcome FROM outbox WHERE task_id = ? AND op = 'park' AND idempotency_key LIKE ? ORDER BY id DESC LIMIT 1").get(t.id, `${kind}:%`);
  if ((saved.capped && park("feedback-cap")?.outcome === "superseded") || (saved.foreign && park("feedback-foreign")?.outcome === "superseded")) return "pending";
  // No session pushes while the task is in review, so the head seen after a report is tender's own; a lifted foreign hold takes the head the human left.
  const report = db.query<{ id: number | null }, [number]>("SELECT max(id) AS id FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind = 'task.in_review'").get(t.id)?.id ?? undefined;
  if (report !== undefined && (saved.report !== report || saved.foreign)) {
    Object.assign(saved, { head: pr.headSha, report, foreign: undefined });
    db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify(saved), t.id]);
  }
  const cur: Cursor = saved.capped ? { ...saved, rounds: 0, capped: undefined } : saved;
  const lines = r.feedbackAuthors.length ? await forge.lineComments(io, t.slug, n) : [];
  const ok = byOperator(r.feedbackAuthors);
  const when = (c: Item) => Date.parse(c.cursorAt ?? c.createdAt);
  const items = prItems(pr, lines)
    .filter((c) => when(c) > cur.seenAt && ok(c))
    .sort((a, b) => when(a) - when(b));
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
      db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = ?", [JSON.stringify({ ...saved, foreign: pr.headSha } satisfies Cursor), t.id]);
      const why = `PR feedback waiting: ${pr.head ?? "its branch"} changed by someone else since tender's last push (now at ${pr.headSha.slice(0, 12)}) on ${pr.url}; no feedback round starts until a human removes the park`;
      if (!ticketRef(db, t.id)) return pause(db, at(), null, t.id, true, { by: "hub", cause: "feedback foreign head", reason: why }), "foreign";
      const by = { taskId: t.id, attemptId: t.attempt, fence: hold.fence };
      enqueue(db, at(), null, t.id, { op: "park" }, `feedback-foreign:${t.id}:${t.attempt}:${pr.headSha}:park`, by);
      enqueue(db, at(), null, t.id, { op: "comment", body: why }, `feedback-foreign:${t.id}:${t.attempt}:${pr.headSha}:comment`, by);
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
    ...items.map((c) => `<comment from="${attr(c.author!)}"${c.on ? ` on="${attr(c.on)}"` : ""}>\n${esc(c.body)}\n</comment>`),
    ...failed.map((c) => `<failed-check name="${attr(String(c.name ?? "?"))}" url="${attr(String(c.url ?? ""))}"/>`),
    ...logs.map((l, i) => `<log run="${runs[i]}" lines="${forge.failedLogNote(LOG_LINES)}">\n${esc(l)}\n</log>`),
    ...(dirty ? [`<conflict>The PR conflicts with origin/${attr(pr.base)}: rebase on it, resolve the conflicts, run the tests and push with --force-with-lease.</conflict>`] : []),
    "</feedback>\n",
  ].join("\n");
  const next: Cursor = { seenAt: newest ?? cur.seenAt, ciShas: failed.length ? [...(cur.ciShas ?? []), pr.headSha].slice(-10) : cur.ciShas, dirtyShas: dirty ? [...(cur.dirtyShas ?? []), pr.headSha].slice(-10) : cur.dirtyShas, rounds: cur.rounds + 1 };
  return tx(db, () => {
    const now = at();
    if (!still()) return "pending";
    const opened = db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, feedback = ?2, feedback_cursor = ?3, updated_at = ?4 WHERE id = ?5 AND attempt_id = ?1 AND state = 'in_review' AND NOT paused", [t.attempt, text, JSON.stringify(next), now, t.id]).changes;
    if (!opened) return "pending";
    append(db, { at: now, actorId: null, kind: "task.feedback", subjectType: "task", subjectId: t.id, payload: { attempt_id: t.attempt, pr: pr.url, round: next.rounds, comments: items.length, failed_checks: failed.length, conflict: dirty } });
    if (readyHead(db, t.id) !== null) enqueue(db, now, null, t.id, { op: "to_review", note: `back in review, new feedback: ${pr.url}`, ready: true }, `feedback:${t.id}:${t.attempt}:${next.rounds}`);
    h.delivered?.(items.map((c) => c.id));
    return "round";
  });
}
