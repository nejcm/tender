import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { foreignPr, forgeOf, prThread } from "../forges";
import { createHash } from "node:crypto";
import { sanitized, unmention } from "../review/findings";
import { footer, MAX_PHASES, PHASE_MARK, type Phase, RANK, ROUND_KEYS } from "../review/phases";
import { type Io, PHASES, type Source, type Ticket, type Tracker } from "../types";
import { clean, defang, excerpt, has, hasLabel, landed, strip, withId } from "../util";
import { plugins } from "../trackers/plugins";
import { markerLookup, ownLabels } from "../intake";
import { CLOSED, MAX_FINDINGS } from "../protocol";
import { fault } from "../warnings";
import { asked, settledAsk } from "./asks";
import { HubError } from "./auth";
import { accepted, alert, type Hold, LAST_REVIEW, MERGED_OFF, notMerging, inSet, pause, pinBlocked, repoOf, type Standing, standing, ticketWork } from "./tasks";

export const ALERT_AFTER = 5;
export const BACKOFF = 30_000;
const MAX_BACKOFF = 3_600_000;
// Longer than any one write's plugin calls (2 min each) or code-host commands (65 s each) take in all, since such a command outlives a stopped hub.
const SEND_MS = 10 * 60_000;
// How far back a lost write is looked for: room for a tracker whose clock is behind the hub's.
const SKEW = 3_600_000;

export type Op = { op: "comment"; body: string; branch?: string; escape?: true } | { op: "park" } | { op: "claim" } | { op: "to_review"; note: string; ready?: true; closed?: true } | { op: "to_ready"; note: string; head: string } | { op: "link_pr"; url: string } | ({ op: "phase" } & Phase) | { op: "file"; title: string; body: string; label?: string; triage?: true } | { op: "update"; title: string; body: string; batch: number } | { op: "unlabel"; labels: string[] };
// Sent in queue order per attempt: a retried claim must not land after the move to review.
export const MOVES = "('claim', 'to_review', 'to_ready')";
/** Set with `done_at`, and cleared with it when the row is due again. */
export type Outcome = "sent" | "superseded" | "unsupported" | "unconfirmed" | "triaged" | "skipped";
export const QUEUED = "done_at IS NULL";
export const HELD = `op = 'file' AND ${QUEUED} AND attempts = 0 AND json_extract(payload, '$.triage') AND json_extract(payload, '$.batch') IS NULL`;
// A create may have been sent, first by try `maybe_try`, and no ref of it is known.
const MAYBE_SENT = "maybe_try IS NOT NULL AND result IS NULL";
export type Route = ((system: string, externalId: string) => { tracker: Tracker; ticket: Ticket; label?: string; readyLabel?: string; site?: string } | undefined) & { sources?: Source[] };
type Row = { id: number; adapter_id: string; task_id: number; op: Op["op"]; payload: string; idempotency_key: string; requested_by: number | null; attempts: number; created_at: number; attempt_id: number | null; fence: number | null; result: string | null; maybe_try: number | null };

// Not a ref system (those are `[a-z][a-z0-9_-]*`), so no ticket ref ever reaches the PR sender.
export const PR_THREAD = "@pr";

const FILED = "out-of-scope finding from this session, filed as a new ticket (not picked up automatically):";
const TRIAGED = "out-of-scope findings from this session, checked against the repo's open and recently closed issues (none is picked up automatically):";
/** How long a finding the hub triages waits for its verdict before it is filed as new. */
export const HOLD_MS = 6 * 3_600_000;
export const hubMarker = (taskId: number, key: string) => `tender-hub: T-${taskId} ${key}`;
/** So intake never reads the hub's own comment as a human's. */
export const fromHub = (body: string) => body.split("\n").some((l) => /^tender-hub: T-\d+ \S+$/.test(l.trim()));
const backoff = (attempt: number) => Math.min(BACKOFF * 2 ** (attempt - 1), MAX_BACKOFF);

/** SQL: the rowid of the ref that is a task's ticket. */
export const TICKET_ROW = (id: string) => `SELECT rowid FROM external_refs WHERE task_id = ${id} AND kind = 'ticket' ORDER BY role <> 'origin', rowid LIMIT 1`;
export const ticketRef = (db: Database, taskId: number) =>
  db.query<{ system: string; external_id: string; url: string | null; completed: number | null }, [number]>(`SELECT system, external_id, url, completed FROM external_refs WHERE rowid = (${TICKET_ROW("?")})`).get(taskId);

/** Task `id` as a comment on task `on`'s ticket names it: `#4 (T-4)`, `acme/api#4 (T-4)` from another repo, or `T-4` with no ticket. */
export const taskName = (db: Database, id: number, on: number) => {
  const [ref, own] = [ticketRef(db, id), ticketRef(db, on)];
  const [, repo, n] = /^(.+)(#\d+)$/.exec(ref?.external_id ?? "") ?? [];
  const same = n && own?.system === ref!.system && own.external_id.startsWith(`${repo}#`);
  return withId(ref ? clean(same ? n : ref.external_id) : `T-${id}`, `T-${id}`);
};

export const routed = (db: Database, route: Route, taskId: number) => {
  const ref = ticketRef(db, taskId);
  return ref && { ref, hit: route(ref.system, ref.external_id) };
};

export const safeRouted = (db: Database, route: Route, taskId: number) => {
  const ref = ticketRef(db, taskId);
  if (!ref) return undefined;
  try {
    return { ref, hit: route(ref.system, ref.external_id) };
  } catch (error) {
    return { ref, hit: undefined, error };
  }
};

export function enqueue(db: Database, at: number, actor: number | null, taskId: number, op: Op, key: string, by?: Hold, ref: { system: string; external_id: string } | null = ticketRef(db, taskId)) {
  if (!ref) throw new HubError("no_tracker", 409, `T-${taskId} has no tracker ticket`);
  const { op: name, ...args } = op;
  const payload = JSON.stringify({ external_id: ref.external_id, ...args });
  // A Ready to merge flip matches only with no move queued after it, or the repeat would be lost behind that move.
  const flip = op.op === "to_ready" || (op.op === "to_review" && op.ready === true);
  const queued = by && db.query<{ id: number }, [number, number, string, string]>(`SELECT id FROM outbox o WHERE task_id = ?1 AND attempt_id = ?2 AND op = ?3 AND payload = ?4 AND ${QUEUED}${flip ? ` AND NOT EXISTS (SELECT 1 FROM outbox m WHERE m.task_id = ?1 AND m.op IN ${MOVES} AND m.id > o.id)` : ""}`).get(taskId, by.attemptId, name, payload);
  if (queued) return queued.id;
  const row = db
    .query<{ id: number }, [string, number, string, string, string, number | null, number, number, number | null, number | null]>(
      "INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at, attempt_id, fence) VALUES (?, ?, ?, ?, ?, ?, ?, ?8, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id",
    )
    .get(ref.system, taskId, name, payload, key, actor, at, at, by?.attemptId ?? null, by?.fence ?? null);
  if (!row) return db.query<{ id: number }, [string]>("SELECT id FROM outbox WHERE idempotency_key = ?").get(key)!.id;
  append(db, { at, actorId: actor, kind: "task.tracker_queued", subjectType: "task", subjectId: taskId, payload: { outbox_id: row.id, op: name } });
  return row.id;
}

export const readyHead = (db: Database, taskId: number) => {
  const last = db.query<{ op: string; payload: string }, [number]>(`SELECT op, payload FROM outbox WHERE task_id = ? AND op IN ${MOVES} AND outcome IS NOT 'superseded' ORDER BY id DESC LIMIT 1`).get(taskId);
  return last?.op === "to_ready" ? (JSON.parse(last.payload) as { head: string }).head : null;
};

export const trackerWrite = (db: Database, at: number, actor: number, h: Hold & Op) =>
  tx(db, () => {
    const { taskId, attemptId, fence, ...op } = h;
    const s = standing(db, at, actor, { taskId, attemptId, fence });
    accepted(s, actor, h, (s.as === "holder" && s.live) || (s.as === "review" && s.of === "work"));
    if (op.op === "park" && !ticketRef(db, taskId)) {
      notMerging(db, taskId);
      pause(db, at, actor, taskId, true, { by: "holder", attempt_id: attemptId, fence });
      return null;
    }
    // Ready to merge and back flip in turn: a retried move, or a move back from a move never queued, is no write.
    if ((op.op === "to_ready" || (op.op === "to_review" && op.ready)) && (readyHead(db, taskId) !== null) === (op.op === "to_ready")) return null;
    // Only the hub has every plugin loaded, so a runner cannot escape agent text for the ticket's tracker itself.
    const sent: Op = op.op === "comment" ? { op: "comment", body: op.escape ? unmention(op.body, ticketRef(db, taskId)?.system) : op.body } : (op as Op);
    return enqueue(db, at, actor, taskId, sent, crypto.randomUUID(), { taskId, attemptId, fence });
  });

// The standings of its attempt a holder's park or to_review still goes out under; comments always go. An orphan the renew may still revive holds.
const DELIVERS: Partial<Record<Op["op"], (s: Standing) => boolean>> = {
  park: (s) => s.as === "holder" || (s.as === "orphan" && !s.ended) || (s.as === "review" && s.of === "work" && s.pr() !== null),
  claim: (s) => s.as === "holder" || (s.as === "orphan" && !s.ended) || (s.as === "review" && s.of === "work"),
  to_ready: (s) => s.as === "review" && s.of === "work" && s.pr() !== null,
  to_review: (s) => (s.as === "holder" && s.live) || (s.as === "review" && s.of === "work" && s.pr() !== null),
};
const parkedRelease = (db: Database, r: Row) =>
  r.op === "park" &&
  r.idempotency_key.startsWith("release-park:") &&
  db.query("SELECT 1 FROM tasks t JOIN attempts a ON a.id = t.attempt_id WHERE t.id = ?1 AND t.state = 'open' AND t.attempt_id = ?2 AND t.fence = ?3 AND a.end_reason = 'given_back'").get(r.task_id, r.attempt_id, r.fence) !== null;
const superseded = (db: Database, at: number, r: Row) => {
  const delivers = DELIVERS[r.op];
  return r.attempt_id !== null && delivers !== undefined && !delivers(standing(db, at, r.requested_by, { taskId: r.task_id, attemptId: r.attempt_id, fence: r.fence! })) && !pinBlocked(db, r.task_id, r.attempt_id) && !parkedRelease(db, r);
};

/** A round's report, or the gate once a dropped round's PR is open again, sends again the first move to review, never a move back from Ready to merge, if the round cut it off; the same row keeps its marker, so a comment that landed is not posted twice. A row still queued keeps a later date, as a stopped hub's send of it may still land. */
export const resumeReview = (db: Database, at: number, h: Hold) =>
  db.run(`UPDATE outbox SET attempt_id = ?1, fence = ?2, next_try_at = iif(done_at IS NULL, max(next_try_at, ?3), ?3), done_at = NULL, outcome = NULL WHERE id = (SELECT max(id) FROM outbox WHERE task_id = ?4 AND op = 'to_review' AND json_extract(payload, '$.ready') IS NULL) AND (outcome = 'superseded' OR (${QUEUED} AND fence IS NOT ?2))`, [h.attemptId, h.fence, at, h.taskId]);

/** Whether the attempt's own first move to review was dropped. */
export const droppedReview = (db: Database, taskId: number, attemptId: number) =>
  db.query<{ outcome: Outcome | null }, [number, number]>("SELECT outcome FROM outbox WHERE task_id = ? AND attempt_id = ? AND op = 'to_review' AND json_extract(payload, '$.ready') IS NULL ORDER BY id DESC LIMIT 1").get(taskId, attemptId)?.outcome === "superseded";

/** An undelivered park holds the PR as the label would. */
export const parkQueued = (db: Database, taskId: number) =>
  !!db.query(`SELECT 1 FROM outbox o JOIN tasks t ON t.id = o.task_id WHERE o.task_id = ? AND o.op = 'park' AND ${QUEUED} AND o.attempt_id = t.attempt_id AND o.fence = t.fence`).get(taskId);

class Superseded extends Error {
  constructor(message?: string, readonly outcome: "superseded" | "unsupported" = "superseded") {
    super(message);
  }
}
class Unconfirmed extends Error {}
const dropped = (r: Row) => `outbox ${r.id} (T-${r.task_id} ${r.op}) dropped: attempt ${r.attempt_id} no longer holds the task`;

async function onPr(db: Database, r: Row, p: { external_id: string; body: string; branch?: string }, io?: Io) {
  if (!io) throw new Error("no code host to comment on a PR here");
  const repo = repoOf(db, r.task_id)!;
  const forge = forgeOf(repo);
  const n = forge.prNumber(repo, p.external_id);
  if (!n || foreignPr(await forge.prOwner(io, repo, n), p.external_id, `T-${r.task_id}`, p.branch)) throw new Superseded(`outbox ${r.id} (T-${r.task_id} comment) dropped: ${p.external_id} is not T-${r.task_id}'s own PR`);
  const thread = prThread(io, repo, n);
  const marker = hubMarker(r.task_id, r.idempotency_key);
  if (r.attempts > 0 && (await landed(thread, undefined, r.created_at - SKEW, marker))) return;
  await thread.comment(undefined, `${defang(p.body)}\n\n${marker}`);
}

// A PR that cannot be read says nothing, so its move is sent. `closed` marks a move back from Ready to merge queued because the PR closed.
async function shut(db: Database, r: Row, closed: boolean | undefined, io: Io) {
  const repo = repoOf(db, r.task_id)!;
  const url = db.query<{ pr: string | null }, [number, number | null]>(LAST_REVIEW).get(r.task_id, r.attempt_id)?.pr;
  const forge = forgeOf(repo);
  const n = url && forge.prNumber(repo, url);
  const pr = n ? await forge.prState(io, repo, n).catch((e) => void io.log(`outbox ${r.id} (T-${r.task_id} ${r.op}): ${url} unread, so sent unchecked: ${e.message}`)) : undefined;
  return pr?.state === "merged" || (pr?.state === "closed" && !closed) ? `${url} is ${pr.state}` : undefined;
}

async function send(db: Database, now: () => number, r: Row, route: Route, io?: Io, attribution?: (repo: string) => boolean) {
  const p = JSON.parse(r.payload);
  if (r.adapter_id === PR_THREAD) return onPr(db, r, p, io);
  const repo = repoOf(db, r.task_id);
  const hit = route(r.adapter_id, p.external_id);
  // A comment that landed before the route changed counts as sent, so its finding is never filed too.
  if (r.op === "update" && (!repo || hit?.ticket.repo !== repo)) {
    if (hit && r.attempts > 0 && (await landed(hit.tracker, hit.ticket, r.created_at - SKEW, hubMarker(r.task_id, r.idempotency_key)))) return;
    throw new Superseded(`outbox ${r.id} (T-${r.task_id} update) dropped, its finding filed as new: ${r.adapter_id}:${p.external_id} is not an issue of T-${r.task_id}'s repo ${repo}`);
  }
  if (!hit) throw new Error(`no configured tracker for ${r.adapter_id}:${p.external_id}`);
  const { tracker: tr, ticket: t } = hit;
  if (t.repo !== undefined && t.repo !== repo) throw new Error(`${r.adapter_id}:${p.external_id} is not in T-${r.task_id}'s repo ${repo}`);
  const marker = hubMarker(r.task_id, r.idempotency_key);
  const note: string | undefined = r.op === "comment" ? p.body : r.op === "to_review" || r.op === "to_ready" ? p.note : r.op === "link_pr" && !tr.linkPr ? `PR: ${p.url}` : r.op === "update" ? updateNote(db, r, route, p, repo, attribution) : undefined;
  // A try that may have landed (the hub died or the answer was lost) left its marker, which stops a second comment.
  // A question's row keeps the tracker's time of it in `result`, as an answer must be newer by the same clock.
  const asking = asked(r.idempotency_key);
  // The hub stopped after it had read the question back.
  if (asking && r.result !== null) return;
  const lookup = () => landed(tr, t, r.created_at - SKEW, marker);
  const was = note !== undefined && r.attempts > 0 ? await lookup() : undefined;
  if (was) return asking ? keep(db, r, was.createdAt) : undefined;
  const text = `${defang(note ?? "")}\n\n${marker}`;
  // Checked again after every read, the adapter's own lookups too; what is left is the mutation already sent.
  const go = () => {
    if (superseded(db, now(), r)) throw new Superseded();
  };
  go();
  if (r.op === "park") {
    await tr.park(t, go);
    // The runner reads the label from the task, before intake would see it.
    if (hit.label) db.run("UPDATE tasks SET labels = json_insert(labels, '$[#]', ?1) WHERE id = ?2 AND labels IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(labels) WHERE lower(value) = lower(?1))", [hit.label, r.task_id]);
  } else if (r.op === "claim") await tr.claim(t, db.query<{ name: string }, [number | null]>("SELECT name FROM identities WHERE id = ?").get(r.requested_by)?.name);
  else if (r.op === "to_review")
    await tr.toReview({ ...t, readyToMerge: p.ready }, text, async () => {
      const over = io && (await shut(db, r, p.closed, io));
      if (over) throw new Superseded(`outbox ${r.id} (T-${r.task_id} to_review) dropped: ${over}`);
      go();
    });
  else if (r.op === "to_ready") {
    if (!tr.toReadyToMerge) throw new Superseded(skipped(r, `${r.adapter_id} has no Ready to merge status here`), "unsupported");
    await tr.toReadyToMerge(t, text, go);
  }
  else if (r.op === "link_pr" && tr.linkPr) await tr.linkPr(t, p.url);
  else if (r.op === "phase") {
    const mark = PHASE_MARK + p.key;
    const prior = db.query<{ result: string | null }, [number, string]>(`SELECT result FROM outbox WHERE task_id = ? AND op = 'phase' AND json_extract(payload, '$.key') = ? AND (result IS NOT NULL OR ${MAYBE_SENT}) ORDER BY id DESC LIMIT 1`).get(r.task_id, p.key);
    const uncertain = prior?.result === null;
    // The row inherits its phase's uncertain create, so its own failures end it as the first row's do.
    if (uncertain) creating(db, r);
    if (uncertain && !has(tr, ...PHASES)) throw new Unconfirmed(`an earlier try may have created phase ${p.key} and ${r.adapter_id} has no ${PHASES.join(", ")} here`);
    if (!has(tr, ...PHASES)) throw new Superseded(skipped(r, `${r.adapter_id} has no ${PHASES.join(", ")} here`), "unsupported");
    let ref = prior?.result ?? (await tr.listPhases(t)).find((x) => x.ref && footer(x.body) === mark)?.ref;
    if (!ref && uncertain) throw new Unconfirmed(`an earlier try may have created phase ${p.key} and its sub-ticket was not found`);
    ref ||= await created(db, r, "createPhase", (go) => tr.createPhase(t, `${t.id}: ${defang(p.title)}`, p.body ? `${defang(p.body)}\n\n${mark}` : mark, go));
    keep(db, r, ref);
    if (p.status !== "todo") await tr.setPhase(t, ref, p.status);
  } else if (r.op === "file") {
    if (r.result) return;
    // A create that may have landed is never sent again: a finding left to the owner beats a duplicate.
    if (maybeSent(r)) {
      const found = has(tr, "findMarker") && (await markerLookup(tr, { repo: t.repo ?? repo! }, marker)).find((x) => x.url && x.own !== false);
      if (found) return void keep(db, r, found.url);
      // A miss may be the search lagging the create, so it is tried again until `drain` ends it unconfirmed `ALERT_AFTER` tries after the create.
      if (tr.findMarker) throw new Error("an earlier try may have filed it and its marker was not found");
      throw new Unconfirmed(`an earlier try may have filed it and ${r.adapter_id} cannot search for its marker`);
    }
    if (!tr.createTicket) throw new Superseded(skipped(r, `${r.adapter_id} has no createTicket here`), "unsupported");
    const workflow = [hit.readyLabel ?? "", hit.label ?? "", ...(route.sources ?? []).filter((s) => s.tracker === r.adapter_id).flatMap(ownLabels)];
    const label = p.label && !hasLabel(workflow, p.label) ? p.label : undefined;
    await created(db, r, "createTicket", (go) => tr.createTicket!(t, p.title, `${defang(p.body)}\n\n---\n${signed(t, repo, attribution)}\n\n${marker}`.trimStart(), go, label));
  } else if (r.op === "unlabel") {
    if (!tr.removeLabels) throw new Superseded(skipped(r, `${r.adapter_id} has no removeLabels here`), "unsupported");
    const fresh = await tr.view(t);
    if (fresh.open || db.query(`SELECT 1 FROM outbox o JOIN tasks k ON k.id = o.task_id WHERE o.id = ? AND (NOT (${QUEUED}) OR k.state NOT IN ${inSet(CLOSED)})`).get(r.id))
      throw new Superseded(`outbox ${r.id} (T-${r.task_id} unlabel) dropped: the ticket or its task came back`);
    const stale = fresh.labels.filter((l) => hasLabel(p.labels, l));
    if (stale.length) await tr.removeLabels(t, stale);
  } else if (r.op === "update") {
    const gone = (await tr.view(t)).open ? ticketWork(db, r.adapter_id, p.external_id) : "closed";
    if (gone) throw new Superseded(`outbox ${r.id} (T-${r.task_id} update) dropped, its finding filed as new: ${r.adapter_id}:${p.external_id} is ${gone}`);
    await tr.comment(t, text);
  } else {
    const unfound = "the question was sent, but its comment was not found on the ticket";
    if (asking && maybeSent(r)) throw new Error(unfound);
    if (asking) {
      if (!db.query("SELECT 1 FROM asks WHERE id = ? AND state = 'open'").get(asking)) throw new Superseded(`outbox ${r.id} (T-${r.task_id} comment) dropped: its question was answered or replaced before it was posted`);
      db.run("UPDATE outbox SET payload = json_set(payload, '$.sent_at', ?) WHERE id = ?", [now(), r.id]);
    }
    await tr.comment(t, text);
    if (!asking) return;
    creating(db, r);
    const own = await lookup();
    if (!own) throw new Error(unfound);
    keep(db, r, own.createdAt);
  }
}
const signed = (t: Ticket, repo: string | undefined, attribution?: (repo: string) => boolean) =>
  repo && attribution?.(repo) ? `Filed by tender from the agent session on ${t.id}${t.url ? ` (${t.url})` : ""}: agent-written, not reviewed by a human.` : `From ${t.id}${t.url ? ` (${t.url})` : ""}`;
function updateNote(db: Database, r: Row, route: Route, p: { title: string; body: string }, repo: string | undefined, attribution?: (repo: string) => boolean) {
  const ref = ticketRef(db, r.task_id);
  const from = ref && route(ref.system, ref.external_id)?.ticket;
  if (!from) throw new Error(`no configured tracker for T-${r.task_id}'s ticket`);
  return [`Another agent session on ${from.id}${from.url ? ` (${from.url})` : ""} met this problem again:`, p.title, p.body, `---\n${signed(from, repo, attribution)}`].filter(Boolean).join("\n\n");
}
const maybeSent = (r: Row) => r.maybe_try !== null && r.result === null;
// From here on the create may have been sent; its tries count from the first that may have, or anew after a ref.
const creating = (db: Database, r: Row) => db.run(`UPDATE outbox SET maybe_try = iif(${MAYBE_SENT}, maybe_try, attempts), result = NULL WHERE id = ?`, [r.id]);
// A ref settles this try too: a later failure in it (a `setPhase`) is retried, not ended unconfirmed.
const keep = (db: Database, r: Row, ref: string) => {
  db.run("UPDATE outbox SET result = ? WHERE id = ?", [ref, r.id]);
  r.result = ref;
};
/** Whether `system`'s adapter is an operator's plugin, whose own bugs are not tender's. */
export const viaPlugin = (system: string | undefined) => plugins().some((p) => p.system === system);
async function created(db: Database, r: Row, name: string, create: (go: () => void) => Promise<string>) {
  // A plugin may never call `go`, so its create counts as maybe sent from the call on.
  if (viaPlugin(r.adapter_id)) creating(db, r);
  const ref: unknown = await create(() => creating(db, r));
  if (typeof ref !== "string" || !ref) {
    creating(db, r);
    throw new Error(`${name} answered no ref`);
  }
  keep(db, r, ref);
  return ref;
}
const skipped = (r: Row, why: string) => `outbox ${r.id} (T-${r.task_id} ${r.op}) skipped: ${why}`;

/** A phase's status never moves back, and a `done` is held at `in-progress` until `final`. */
export function mirror(db: Database, at: number, actor: number, h: Hold & { kind: string; body: Record<string, unknown> }, triage = false, limit = MAX_FINDINGS) {
  const out = { dropped: [] as string[], sent: 0 };
  const ref = ticketRef(db, h.taskId);
  if (!ref) return out;
  const queued = (key: string) => db.query("SELECT 1 FROM outbox WHERE idempotency_key = ?").get(key) !== null;
  const count = (sql: string) => db.query<{ n: number }, [number]>(sql).get(h.taskId)!.n;
  if (h.kind === "finding") {
    const f = sanitized(h.body.title as string, (h.body.body as string | undefined) ?? "", ref.system);
    const key = `finding:T-${h.taskId}:${createHash("sha256").update(`${f.title}\n${f.body}`).digest("hex")}`;
    if (!f.title || queued(key)) return out;
    if (count("SELECT count(*) AS n FROM outbox WHERE task_id = ? AND op = 'file'") >= limit) throw new HubError("bad_request", 400, `T-${h.taskId} files at most ${limit} finding${limit === 1 ? "" : "s"}`);
    const id = enqueue(db, at, actor, h.taskId, { op: "file", ...f, ...(typeof h.body.label === "string" && { label: h.body.label }), ...(triage && { triage: true as const }) }, key, h, ref);
    if (triage) db.run("UPDATE outbox SET next_try_at = ? WHERE id = ?", [at + HOLD_MS, id]);
    return { ...out, sent: 1 };
  }
  if (h.kind !== "phases") return out;
  const statuses = Object.keys(RANK) as Phase["status"][];
  for (const p of h.body.phases as Phase[]) {
    const status = !h.body.final && p.status === "done" ? "in-progress" : p.status;
    const key = (s: string) => `phase:T-${h.taskId}:${p.key}:${s}`;
    if (statuses.slice(RANK[status]).some((s) => queued(key(s)))) continue;
    const capped = !ROUND_KEYS.includes(p.key) && !statuses.some((s) => queued(key(s)));
    if (capped && count(`SELECT count(DISTINCT json_extract(payload, '$.key')) AS n FROM outbox WHERE task_id = ? AND op = 'phase' AND json_extract(payload, '$.key') NOT IN (${ROUND_KEYS.map((k) => `'${k}'`).join(", ")})`) >= MAX_PHASES) {
      out.dropped.push(p.key);
      continue;
    }
    enqueue(db, at, actor, h.taskId, { op: "phase", ...p, title: unmention(clean(p.title), ref.system), body: unmention(p.body.split("\n").map(strip).join("\n"), ref.system), status }, key(status), h, ref);
    out.sent++;
  }
  return out;
}

export const heldFindings = (db: Database, at: number) =>
  db.query<{ id: number; task_id: number; adapter_id: string; payload: string; repo: string }, [number]>(`SELECT id, task_id, adapter_id, payload, (SELECT r.slug FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = outbox.task_id) AS repo FROM outbox WHERE ${HELD} AND next_try_at > ? ORDER BY id`).all(at);

// GitHub's issue list shows a new ticket only seconds after its create, so one just sent still counts.
const LIST_LAG = 60_000;
export const filing = (db: Database, at: number, repo: string) =>
  db.query(`SELECT 1 FROM outbox o JOIN tasks t ON t.id = o.task_id JOIN repos r ON r.id = t.repo_id WHERE r.slug = ?1 AND o.op = 'file' AND ((${QUEUED} AND o.id NOT IN (SELECT id FROM outbox WHERE ${HELD} AND next_try_at > ?2)) OR (o.outcome = 'sent' AND o.done_at > ?2 - ${LIST_LAG}))`).get(repo, at) !== null;

export const release = (db: Database, at: number, ids: number[]) => {
  for (const id of ids) db.run(`UPDATE outbox SET next_try_at = ?1 WHERE id = ?2 AND ${HELD} AND next_try_at > ?1`, [at, id]);
};

export type Decision = { row: number } & ({ action: "new" } | { action: "update" | "skip"; externalId: string; url: string });
const SETTLED = { new: null, update: "triaged", skip: "skipped" } as const satisfies Record<string, Outcome | null>;

export function settle(db: Database, at: number, batch: number, decisions: Decision[]) {
  const tasks = new Set<number>();
  const settled: number[] = [];
  for (const d of decisions) {
    const r = db.query<Row, [number]>(`SELECT * FROM outbox WHERE id = ? AND ${HELD}`).get(d.row);
    if (!r) continue;
    tasks.add(r.task_id);
    settled.push(r.id);
    const p = JSON.parse(r.payload);
    const done = d.action === "new" ? null : at;
    db.run("UPDATE outbox SET payload = ?, next_try_at = ?, done_at = ?, outcome = ? WHERE id = ?", [JSON.stringify({ ...p, batch, ...(d.action !== "new" && { url: d.url }) }), at, done, SETTLED[d.action], r.id]);
    if (d.action === "update") enqueue(db, at, null, r.task_id, { op: "update", title: p.title, body: p.body, batch }, `${r.idempotency_key}:update`, undefined, { system: r.adapter_id, external_id: d.externalId });
  }
  for (const taskId of tasks) summarize(db, at, taskId, batch);
  return settled;
}

function summarize(db: Database, at: number, taskId: number, batch: number) {
  const rows = db.query<Row & { done_at: number | null; outcome: Outcome | null }, [number, number]>("SELECT * FROM outbox WHERE task_id = ? AND json_extract(payload, '$.batch') = ? ORDER BY id").all(taskId, batch);
  if (rows.some((r) => r.done_at === null)) return;
  const lines = rows.filter((r) => r.op === "file").map((f) => {
    const p = JSON.parse(f.payload);
    const update = rows.find((u) => u.idempotency_key === `${f.idempotency_key}:update`);
    const what = f.outcome === "sent" && f.result ? `filed ${f.result}` : f.outcome === "skipped" ? `already covered by ${p.url}` : f.outcome === "triaged" && update?.outcome === "sent" ? `added to ${p.url}` : unsent(f.outcome);
    return `- ${what}: ${p.title}`;
  });
  if (lines.length) enqueue(db, at, null, taskId, { op: "comment", body: [TRIAGED, ...lines].join("\n") }, `triage:T-${batch}:summary`);
}
// A store from before schema 28 may hold a finding sent with no ref.
const unsent = (outcome: Outcome | null) => (outcome === "unconfirmed" ? "maybe filed (unconfirmed, check the tracker)" : `not filed (${outcome === "sent" ? "error" : outcome})`);
const batchOf = (r: Row): number | undefined => JSON.parse(r.payload).batch;

function failed(db: Database, at: number, r: Row, error: string, outcome?: "unconfirmed") {
  tx(db, () => {
    // Again from now: a send that ran into its time limit has used up the wait set before it.
    db.run("UPDATE outbox SET error = ?, done_at = ?, outcome = ?, next_try_at = ? WHERE id = ?", [error, outcome ? at : null, outcome ?? null, at + backoff(r.attempts + 1), r.id]);
    if (outcome) settledAsk(db, at, r);
    const batch = batchOf(r);
    if (outcome && batch !== undefined) summarize(db, at, r.task_id, batch);
    if (!outcome && r.attempts + 1 !== ALERT_AFTER) return;
    const info = { outbox_id: r.id, op: r.op, attempts: r.attempts + 1, error, ...(outcome && { outcome }) };
    append(db, { at, actorId: null, kind: "task.sync_failed", subjectType: "task", subjectId: r.task_id, payload: info });
    // Every queued status of one phase ends unconfirmed together, so they share one alert.
    const once = outcome && r.op === "phase" ? `phase:T-${r.task_id}:${JSON.parse(r.payload).key}:${outcome}` : `outbox:${r.id}${outcome ? `:${outcome}` : ""}`;
    alert(db, at, r.requested_by, r.task_id, "sync_failed", info, once);
  });
}

type Alert = { task?: string; thread?: { pr: string; branch?: string }; [k: string]: unknown };
// Year 10000: past it `toISOString` throws or prints a six-digit year.
const MAX_DATE = 253_402_300_800_000;
const agent = (p: Alert) => (typeof p.agent === "string" ? p.agent : "the agent");
const utc = (ms: unknown) => (typeof ms === "number" && ms >= 0 && ms < MAX_DATE ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : undefined);
const CAUSES: Record<string, (p: Alert) => string> = {
  auth: (p) => `${agent(p)}'s login was rejected; run \`tender auth ${p.agent ?? "<agent>"}\` on ${p.runner ?? "its runner"}`,
  // No `until`: the runner paused nothing (`tender auth` lifted it) or the pause already ended.
  quota: (p) => `${agent(p)} hit its usage limit${p.until === undefined ? "" : `, so ${p.runner ?? "its runner"} starts no ${p.agent ? `${p.agent} ` : ""}session until ${utc(p.until) ?? "it resets"}`}`,
  rate_limit: (p) => `the provider rate limited ${agent(p)} or was overloaded`,
  network: (p) => `${agent(p)} could not reach its provider`,
  context: () => "the conversation overflowed the model's context",
  refused: () => "the provider's safeguards refused the conversation",
  model: (p) => `model ${p.model ?? "(unnamed)"} was not found or is not available to this login; fix \`agent.model\`, then \`tender task reopen ${p.task}\``,
};
const stopped = (p: Alert) =>
  [Object.hasOwn(CAUSES, String(p.cause)) && CAUSES[String(p.cause)]!(p), p.disk_full && `${p.runner ?? "its runner"}'s disk is full; free some space there`].filter(Boolean).join(", and ") || undefined;
const ALERTS: Record<string, (p: Alert, name: (task: string) => string) => string> = {
  stall: (p) => {
    const mins = `${p.quiet_minutes ?? "some"} minute${p.quiet_minutes === 1 ? "" : "s"}`;
    const unpark = p.thread ? `run \`tender task unpark ${p.task}\`` : "remove the park label (`needs-human` by default)";
    const close = p.thread ? `run \`tender task cancel ${p.task}\`` : "close the ticket";
    if (p.at === "idle") return `its agent ended its turn ${mins} ago with no PR file and no question, so it was parked; ${p.thread ? "" : "comment here what it should do, then "}${unpark} to let it go on, or ${close} if nothing is left to do`;
    if (p.at === "unknown") return `its session reports no state and wrote nothing for ${mins}, with no PR file and no question, so it was parked; type in its window what it should do${p.thread ? "" : " (a comment here may not reach it unless it starts with `!`)"}, then ${unpark}, or ${close} if nothing is left to do`;
    if (p.at === "start") return `its agent did not start within ${mins}, perhaps for want of a network or a login on its runner, so it was parked; once that is fixed, or its agent has started after a login in its window, ${unpark}: it starts again only if it still has not started`;
    return `its session had no activity for ${mins} and was parked; ${unpark} to let it continue`;
  },
  gate_failed: (p) => `${p.pr} was not auto-merged: ${p.reason}`,
  retries_exhausted: (p) => {
    const why = stopped({ ...p, cause: String(p.end_reason).replace(/^agent_/, "") });
    return `it ran out of retries (last end: ${p.end_reason}${why ? `, ${why}` : ""}), so it stays blocked until \`tender task reopen ${p.task}\``;
  },
  pr_unmergeable: (p) =>
    MERGED_OFF.test(String(p.why))
      ? `its PR ${p.pr} was ${p.why}, so it is blocked; \`tender task cancel ${p.task}\` if that finishes the work, or \`tender task reopen ${p.task}\` for a new PR`
    : p.session === false
      ? `its PR ${p.pr} was ${p.why}, so it is blocked; reopening that PR (restore its branch first if it was deleted) or merging it puts it back in review, \`tender task reopen ${p.task}\` starts it again, or, if the work is abandoned, \`tender task cancel ${p.task}\``
      : `its PR ${p.pr} was ${p.why}, so it is blocked; fix that PR (restore its branch first if it was deleted) and it goes back to review, or, for a new PR, \`tender task reopen ${p.task}\` then \`tender task claim ${p.task}\` in the session on its branch; if the work is abandoned, \`tender task cancel ${p.task}\``,
  session_dead: (p) => {
    const why = stopped(p);
    if (!why) return "its session ended without a PR or a report; it was requeued for another try";
    if (p.cause === "model") return `its session stopped and it is blocked: ${why}`;
    return `its session stopped: ${why}; it was requeued for another try${p.cause === "context" ? ", which starts fresh with the run notes" : ""}`;
  },
  need_closed: (p, name) => `it was claimed though work it needs will not be done: ${(p.needs as { task: string; state: string }[]).map((n) => `${name(n.task)} ${n.state}`).join(", ")}`,
  no_runner: (p) => `no runner that may take it has been heard from for ${p.hours} hours${p.more ? `, and ${p.more} more ${p.more === 1 ? "task" : "tasks"} in its repo ${p.more === 1 ? "waits" : "wait"} with nobody to take ${p.more === 1 ? "it" : "them"}` : ""}; \`tender why ${p.task}\` lists the runners and what each is refused for`,
  merged_after_cancel: (p) => `it was canceled while verifying, and its PR ${p.pr} has since merged`,
  sync_failed: (p) => (p.outcome === "unconfirmed" ? `a tracker write (${p.op}) may have landed and is not retried: ${p.error}` : `a tracker write (${p.op}) failed ${p.attempts} times and is still retried: ${p.error}`),
};
const NOTES: Record<string, string> = { stall: "Last pane lines", session_dead: "Last message", retries_exhausted: "Last message" };
/** `text` is untrusted, so it is fenced such that it cannot close the fence. */
export function quoted(label: string, text: string | undefined, to?: string) {
  const cut = excerpt(text);
  if (!cut) return "";
  const body = unmention(cut, to);
  const fence = "`".repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `. ${label}:\n\n${fence}\n${body}\n${fence}`;
}
// The runner puts it last, below the agent's own words.
const killed = (p: Alert) => /(?:^|\n)(memory: .*)$/.exec(String(p.note ?? ""))?.[1];
// Identity 0 is the hub itself: its read position is the last event `notifyOwners` looked at.
const NOTIFIER = 0;

export function notifyOwners(db: Database, at: number, mention: Record<string, string> = {}) {
  return tx(db, () => {
    const from = db.query<{ event_id: number }, [number]>("SELECT event_id FROM read_positions WHERE identity_id = ? AND scope = 'alerts'").get(NOTIFIER)?.event_id ?? 0;
    const alerts = db.query<{ id: number; kind: string; data: string }, [number]>("SELECT id, kind, data FROM events WHERE id > ? AND kind LIKE 'alert.%' ORDER BY id").all(from);
    let queued = 0;
    for (const e of alerts) {
      const p = JSON.parse(e.data) as Alert;
      // A runner's alert (`auth_*`) names no task, so it has no ticket or PR to go to: only the feed has it.
      if (p.task === undefined) continue;
      const taskId = Number(/^T-(\d+)$/.exec(p.task)?.[1]);
      // Bound only for a task with no ticket when raised: a ticket linked later never redirects it.
      const ticket = p.thread ? undefined : ticketRef(db, taskId);
      const ref = ticket ?? (p.thread && { system: PR_THREAD, external_id: p.thread.pr });
      if (!ref) continue;
      const system = ticket ? ref.system : forgeOf().name;
      const kind = e.kind.slice("alert.".length);
      const say = clean(ALERTS[kind]?.(p, (t) => taskName(db, Number(t.slice(2)), taskId)) ?? e.kind, 600);
      if (kind === "session_dead" && p.disk_full) {
        const before = db
          .query<{ data: string }, [number, number, string, string]>(
            "SELECT e.data FROM outbox o JOIN events e ON o.idempotency_key = 'alert:' || e.id WHERE o.task_id = ?2 AND o.adapter_id = ?3 AND json_extract(o.payload, '$.external_id') = ?4 AND e.kind = 'alert.session_dead' AND e.id > (SELECT ifnull(max(id), 0) FROM events WHERE subject_type = 'task' AND subject_id = ?2 AND id < ?1 AND kind IN ('task.reopened', 'task.in_review'))",
          )
          .all(e.id, taskId, ref.system, ref.external_id)
          .map((r) => JSON.parse(r.data) as Alert);
        if (before.some((was) => clean(ALERTS.session_dead!(was, String), 600) === say && [undefined, killed(was)].includes(killed(p)))) continue;
      }
      const note = NOTES[kind] && typeof p.note === "string" ? quoted(p.at === "idle" || p.at === "unknown" ? "Last output" : NOTES[kind], p.note, system) : "";
      enqueue(db, at, null, taskId, { op: "comment", body: `${mention[system] ? `${mention[system]} ` : ""}${p.task}: ${unmention(say, system)}${note}`, ...(!ticket && p.thread?.branch && { branch: p.thread.branch }) }, `alert:${e.id}`, undefined, ref);
      queued++;
    }
    const head = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;
    db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (?, 'alerts', ?) ON CONFLICT DO UPDATE SET event_id = excluded.event_id", [NOTIFIER, head]);
    return queued;
  });
}

export const dueSystems = (db: Database, at: number) => db.query<{ system: string }, [number]>(`SELECT DISTINCT adapter_id AS system FROM outbox WHERE ${QUEUED} AND next_try_at <= ?`).all(at).map((r) => r.system);

export async function drain(db: Database, now: () => number, route: Route, log: (m: string) => void, io?: Io, stopped = () => false, attribution?: (repo: string) => boolean, system?: string) {
  for (let tried = 0; ; tried++) {
    if (stopped()) return tried;
    const at = now();
    // The try is recorded before the send, so a hub that stops mid-send retries once that send must have ended; `failed` sets the real wait.
    const r = tx(db, () => {
      for (;;) {
        const due = db
          .query<Row, [number, string | null]>(`SELECT * FROM outbox o WHERE ${QUEUED} AND next_try_at <= ?1 AND (?2 IS NULL OR adapter_id = ?2) AND NOT (op IN ${MOVES} AND EXISTS (SELECT 1 FROM outbox p WHERE p.task_id = o.task_id AND p.attempt_id IS o.attempt_id AND p.id < o.id AND ${QUEUED} AND p.op IN ${MOVES})) AND NOT (op = 'phase' AND EXISTS (SELECT 1 FROM outbox p WHERE p.task_id = o.task_id AND p.id < o.id AND ${QUEUED} AND p.op = 'phase' AND json_extract(p.payload, '$.key') = json_extract(o.payload, '$.key'))) AND NOT (op = 'unlabel' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = o.task_id AND t.state NOT IN ${inSet(CLOSED)})) ORDER BY next_try_at, id LIMIT 1`)
          .get(at, system ?? null);
        if (!due || !superseded(db, at, due)) {
          if (due) db.run("UPDATE outbox SET attempts = attempts + 1, next_try_at = ? WHERE id = ?", [at + SEND_MS + backoff(due.attempts + 1), due.id]);
          return due;
        }
        db.run("UPDATE outbox SET done_at = ?, outcome = 'superseded' WHERE id = ?", [at, due.id]);
        log(dropped(due));
      }
    });
    if (!r) return tried;
    let outcome: Outcome = "sent";
    let why = "";
    const report = (e: unknown) => {
      const repo = repoOf(db, r.task_id);
      if (repo && !viaPlugin(r.adapter_id)) fault({ event: io?.event, log }, "tracker_write", repo, `T-${r.task_id}`, e);
    };
    try {
      await send(db, now, r, route, io, attribution);
    } catch (e) {
      // A create that may have landed before this try and still cannot be looked up by the 5th try from the one that sent it ends there, so later writes of its phase go on.
      if (e instanceof Unconfirmed || (!(e instanceof Superseded) && maybeSent(r) && r.attempts + 1 - r.maybe_try! >= ALERT_AFTER - 1)) {
        log(`outbox ${r.id} (T-${r.task_id} ${r.op}) unconfirmed: ${(e as Error).message}`);
        failed(db, now(), r, (e as Error).message, "unconfirmed");
        report(e);
        continue;
      }
      if (!(e instanceof Superseded)) {
        log(`outbox ${r.id} (T-${r.task_id} ${r.op}) failed, try ${r.attempts + 1}: ${(e as Error).message}`);
        failed(db, now(), r, (e as Error).message);
        if (r.attempts + 1 === ALERT_AFTER) report(e);
        continue;
      }
      // `resumeReview` gave the row to a newer attempt during the send, so it is due again.
      if (db.run("UPDATE outbox SET next_try_at = ? WHERE id = ? AND NOT (attempt_id IS ? AND fence IS ?)", [now(), r.id, r.attempt_id, r.fence]).changes) continue;
      outcome = e.outcome;
      why = e.message || dropped(r);
      log(why);
    }
    let refiled: number | undefined;
    tx(db, () => {
      db.run("UPDATE outbox SET done_at = ?, error = NULL, outcome = ? WHERE id = ?", [now(), outcome, r.id]);
      settledAsk(db, now(), r);
      if (r.op === "update" && outcome !== "sent") refiled = db.query<{ id: number }, [number, string]>("UPDATE outbox SET done_at = NULL, outcome = NULL, next_try_at = ? WHERE idempotency_key = ? AND op = 'file' AND outcome = 'triaged' RETURNING id").get(now(), r.idempotency_key.slice(0, -":update".length))?.id;
      const batch = batchOf(r);
      if (batch !== undefined) summarize(db, now(), r.task_id, batch);
      if (outcome !== "sent") return;
      // A tracker may keep one PR per ticket, so a link that lands late is followed by the newest one again.
      if (r.op === "link_pr") {
        const ticket: string = JSON.parse(r.payload).external_id;
        if (route(r.adapter_id, ticket)?.tracker.linkPr)
          db.run("UPDATE outbox SET done_at = NULL, outcome = NULL, next_try_at = ?1 WHERE id = (SELECT max(id) FROM outbox WHERE task_id = ?2 AND id > ?3 AND op = 'link_pr' AND outcome = 'sent' AND adapter_id = ?4 AND json_extract(payload, '$.external_id') = ?5)", [now(), r.task_id, r.id, r.adapter_id, ticket]);
      }
      if (r.op === "file" && r.result && batch === undefined) enqueue(db, now(), null, r.task_id, { op: "comment", body: `${FILED}\n- ${r.result} ${JSON.parse(r.payload).title}` }, `${r.idempotency_key}:link`);
      append(db, { at: now(), actorId: null, kind: "task.tracker_sent", subjectType: "task", subjectId: r.task_id, payload: { outbox_id: r.id, op: r.op } });
    });
    if (refiled !== undefined && io?.event) {
      const to = safeRouted(db, route, r.task_id);
      const repo = repoOf(db, r.task_id)!;
      io.event("triage", repo, to?.hit?.ticket.id ?? to?.ref.external_id ?? `T-${r.task_id}`, { action: "new", ref: null, reason: clean(why, 300), row: refiled }, `row ${refiled} refiled`);
    }
  }
}
