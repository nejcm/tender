import type { Database } from "bun:sqlite";
import { redact, redactPlain } from "../redact";
import type { Ticket, Tracker } from "../types";
import { hasLabel, truncate } from "../util";
import { asks, undecided } from "./asks";
import { HubError, RUNNER_NAMED, type Scopes } from "./auth";
import type { Cursor } from "./feedback";
import { printable } from "./intake";
import { HELD, QUEUED } from "./outbox";
import { listed } from "./pools";
import { shown } from "./status";
import { type Author, authorOf, inScopes, notOwnerText, routedHere, routedTo, routedText, routeOf } from "./routing";
import { claimable, GATE_MADE, heldAgents, HOLDING, inSet, JUDGE_AGENT, LAST_REVIEW, ORPHAN_GRACE, paced, type Pace, refusals, REVIEWING, stalled, type Task } from "./tasks";
import { type Accept, type AuthState, CLOSED, GONE, INTAKE_KIND, PLANNER, PR_REFUSED } from "../protocol";

export type Reason = { code: string; text: string };
type WhyRunner = { name: string; owner: string | null; pool: string | null; last_seen_at: number; auth?: Record<string, AuthState>; reasons: Reason[] };
type WhyDeps = { viewer: number; pace: Pace; ticketHold?: (t: Task) => HubError | undefined; started?: number };

const GIVE_BACKS = 3;
// Reasons that tell an open task's history or who may take it, not what holds it back.
const INFO = ["given_back", "feedback", "outbox", "triage", "intake_runner"];
const said = (e: HubError): Reason => ({ code: e.code, text: redact(e.message) });
const iso = (ms: number) => new Date(ms).toISOString();

const LIVE = `i.disabled_at IS NULL AND (i.pool_id IS NULL OR ${listed("?1")}) AND t.revoked_at IS NULL AND t.idle_expires_at > ?1 AND t.expires_at > ?1`;
const CLAIMERS = `SELECT i.id, i.name, o.name AS owner, ifnull(i.owner_id, i.id) AS owner_id, i.auth, i.accept, ?2 IN (i.id, i.owner_id) AS mine, t.scopes, t.last_used_at AS last_seen_at, p.name AS pool FROM tokens t JOIN identities i ON i.id = t.identity_id LEFT JOIN identities o ON o.id = i.owner_id LEFT JOIN pools p ON p.id = i.pool_id
  WHERE i.kind IN ('agent', 'node') AND t.attempt_id IS NULL AND ((${LIVE}) OR t.last_used_at > ?3) AND EXISTS (SELECT 1 FROM json_each(t.scopes, '$.actions') WHERE value IN ('*', 'tasks:claim')) ORDER BY i.name, i.id, t.id`;
type Claimer = { name: string; owner: string | null; owner_id: number; pool: string | null; scopes: Scopes; accept: Accept | null };

/** Each token a runner or an interactive session may claim with: the live ones, and any last used after `heard`. */
export const claimers = (db: Database, at: number, viewer: number, heard = Number.MAX_SAFE_INTEGER) =>
  db
    .query<Omit<Claimer, "scopes" | "accept"> & { id: number; auth: string | null; accept: string | null; mine: number; scopes: string; last_seen_at: number }, [number, number, number]>(CLAIMERS)
    .all(at, viewer, heard)
    .map((r) => ({ ...r, scopes: JSON.parse(r.scopes) as Scopes, accept: r.accept === null ? null : (JSON.parse(r.accept) as Accept) }));

/** What open task `t` in `repo` is refused a claimer for, in `claim`'s order with claim-next's planner skip last; undefined when its token does not cover the repo. */
export function refuser(db: Database, t: Task, repo: string) {
  const route = routeOf(db, t);
  let author: Author | undefined;
  return (c: Claimer): Reason[] | undefined => {
    const s = c.scopes;
    const runner = { name: c.pool === null ? c.name : null, pool: c.pool };
    const reservedOnly = s.claim === "reserved";
    if (!s.repos.includes("*") && !s.repos.includes(repo)) return undefined;
    if (!inScopes(t, s)) return [{ code: "scope_denied", text: `this token does not cover T-${t.id}'s kind or labels` }];
    if (t.kind === INTAKE_KIND && reservedOnly) return [{ code: "intake_runner", text: `T-${t.id} is an intake run; an interactive token never claims one` }];
    if (t.reserved_for === null && reservedOnly) return [{ code: "not_reserved", text: `T-${t.id} is not reserved; this token's claim-next takes only tasks reserved for its owner, while \`tender task claim\` reserves and takes it` }];
    if (t.reserved_for !== null && (c.owner_id !== t.reserved_for || !reservedOnly)) return [{ code: "reserved", text: `T-${t.id} is reserved for ${c.owner_id === t.reserved_for ? "its owner's interactive sessions" : "another owner"}` }];
    if (!reservedOnly && !routedTo(route, runner)) return [{ code: "routed_elsewhere", text: routedText(t.id, route) }];
    if (!reservedOnly && c.accept?.routed_only && !routedHere(route, runner)) return [{ code: "routed_only", text: `this runner takes only tickets routed to it (runner.accept.routedOnly), and T-${t.id} is not` }];
    if (!reservedOnly && c.accept?.from === "owner" && (author ??= authorOf(db, t)).human !== c.owner_id) return [{ code: "not_owner", text: notOwnerText(db, c.name, c.owner, author) }];
    if (t.kind === PLANNER && !reservedOnly) return [{ code: "planner", text: `T-${t.id} is a planner; a runner's claim-next passes over it` }];
    return [];
  };
}

function runners(db: Database, at: number, t: Task, repo: string, viewer: number): WhyRunner[] {
  const by = new Map<number, WhyRunner>();
  const refused = refuser(db, t, repo);
  const judge = t.kind === INTAKE_KIND ? db.query<{ agent: string | null }, [number]>(`SELECT ${JUDGE_AGENT} AS agent FROM tasks t WHERE t.id = ?`).get(t.id)?.agent : undefined;
  for (const r of claimers(db, at, viewer)) {
    const reasons = refused(r);
    if (!reasons) continue;
    const down = heldAgents(r.auth, at);
    if (!reasons.length && judge && down.includes(judge)) reasons.push({ code: "agent_unavailable", text: `T-${t.id} is run by ${judge}, whose login ${r.name} reports broken or paused` });
    // Only the runner knows which agent a ticket gets, so the hub is sure only when it has none left.
    if (!reasons.length && t.kind !== INTAKE_KIND && down.length && down.length === Object.keys(JSON.parse(r.auth!)).length) reasons.push({ code: "agent_unavailable", text: `${r.name} starts nothing: it reports each of its agents' logins broken or paused (${down.join(", ")})` });
    const had = by.get(r.id);
    if (had) {
      had.last_seen_at = Math.max(had.last_seen_at, r.last_seen_at);
      if (reasons.length < had.reasons.length) had.reasons = reasons;
      continue;
    }
    by.set(r.id, { name: r.name, owner: r.owner, pool: r.pool, last_seen_at: r.last_seen_at, ...(r.auth && { auth: shown(JSON.parse(r.auth), !!r.mine) }), reasons });
  }
  return [...by.values()];
}

const lastEvent = (db: Database, taskId: number, kinds: string[]) =>
  db.query<{ at: string; data: string | null; actor: string | null }, [number, string]>("SELECT e.at, e.data, i.name AS actor FROM events e LEFT JOIN identities i ON i.id = e.actor_id WHERE e.subject_type = 'task' AND e.subject_id = ? AND e.kind IN (SELECT value FROM json_each(?)) ORDER BY e.id DESC LIMIT 1").get(taskId, JSON.stringify(kinds));

const unmet = (db: Database, id: number, declared = false) =>
  db.query<{ id: number; state: string }, [number]>(`SELECT d.id, d.state FROM task_needs l JOIN tasks d ON d.id = l.needs_task_id WHERE l.task_id = ? AND d.state NOT IN ${inSet(CLOSED)}${declared ? ` AND NOT ${GATE_MADE}` : ""} ORDER BY d.id`).all(id).map((n) => `T-${n.id} (${n.state})`).join(", ");

/** What holds open task `t` back from whoever may claim it. */
export function holds(db: Database, at: number, t: Task, deps: Pick<WhyDeps, "pace" | "ticketHold">) {
  const unreserved = t.reserved_for === null;
  const out = refusals(t, unreserved, deps.ticketHold).map(said);
  const needs = unmet(db, t.id, true);
  if (needs) out.push({ code: "needs_open", text: `T-${t.id} needs ${needs} to be done, failed or canceled first` });
  if (unreserved) {
    try {
      paced(db, at, t, deps.pace);
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      out.push(said(e));
    }
  }
  return out;
}

function queued(db: Database, at: number, t: Task, deps: WhyDeps) {
  const out = holds(db, at, t, deps);
  if (t.kind === INTAKE_KIND) out.push({ code: "intake_runner", text: `T-${t.id} is an intake run; only a runner that asks claim-next for intake claims it` });
  const route = t.reserved_for === null ? routeOf(db, t) : undefined;
  if (route?.names.length && !route.names.some((n) => db.query(RUNNER_NAMED).get(n)))
    out.push({ code: "route_unknown", text: `${route.names.map((n) => `runner:${n}`).join(", ")} ${route.names.length > 1 ? "name" : "names"} no runner on this hub${route.via === undefined ? "" : ` (through T-${route.via})`}` });
  const back = db.query<{ at: string; reason: string | null; actor: string | null }, [number, number]>("SELECT e.at, json_extract(e.data, '$.reason') AS reason, i.name AS actor FROM events e LEFT JOIN identities i ON i.id = e.actor_id WHERE e.subject_type = 'task' AND e.subject_id = ? AND e.kind = 'task.released' AND json_extract(e.data, '$.given_back') IS NOT NULL ORDER BY e.id DESC LIMIT ?").all(t.id, GIVE_BACKS);
  for (const b of back) out.push({ code: "given_back", text: `given back by ${b.actor ?? "a runner"} at ${b.at}: ${b.reason ?? "no reason"}` });
  if (t.feedback !== null) out.push({ code: "feedback", text: "a PR feedback round waits for a runner to take it" });
  return out;
}

function holding(db: Database, t: Task) {
  const a = db.query<{ started_at: number; name: string; n: number }, [number]>("SELECT a.started_at, i.name, (SELECT count(*) FROM attempts WHERE task_id = a.task_id AND end_reason IS NOT 'given_back') AS n FROM attempts a JOIN identities i ON i.id = a.agent_id WHERE a.id = ?").get(t.attempt_id ?? -1);
  const out: Reason[] = [{ code: t.state, text: `held by ${a?.name ?? "unknown"} since ${a ? iso(a.started_at) : "unknown"}, attempt ${a?.n ?? 0}${t.lease_expires_at === null ? "" : `, lease until ${iso(t.lease_expires_at)}`}` }];
  if (t.feedback !== null) out.push({ code: "feedback", text: "it is working a PR feedback round" });
  if (stalled(db, t)) {
    const note = db.query<{ note: string | null }, [string, number | null]>("SELECT json_extract(data, '$.note') AS note FROM events WHERE kind = 'alert.stall' AND json_extract(data, '$.task') = ? AND json_extract(data, '$.attempt_id') = ? ORDER BY id DESC LIMIT 1").get(`T-${t.id}`, t.attempt_id)?.note;
    // Only the runner's own line: the rest of the note is the agent's screen, for the owner alone.
    const refused = note?.split("\n").findLast((l) => l.startsWith(PR_REFUSED));
    out.push({ code: "stalled", text: `its runner reported the session stalled${refused ? `: ${refused}` : ""}` });
  }
  return out;
}

function reviewing(db: Database, t: Task, held: boolean) {
  const pr = db.query<{ pr: string | null }, [number, number | null]>(LAST_REVIEW).get(t.id, t.attempt_id)?.pr;
  const waits = t.kind === PLANNER ? "waits for its child tasks to close" : `${t.state === "verifying" ? "the gate sent a merge for" : "waits on the gate and PR review of"} ${pr ?? "its PR"}`;
  const out: Reason[] = [{ code: t.state, text: waits }];
  const needs = t.kind === PLANNER ? "" : unmet(db, t.id);
  if (needs) out.push({ code: "needs_open", text: `not auto-merged before ${needs} closes: it needs it, or its older PR changes the same files` });
  const cur = t.feedback_cursor ? (JSON.parse(t.feedback_cursor) as Cursor) : undefined;
  const g = cur?.gate;
  // A hold set or a pause lifted since that look makes its verdict untrue; a label may be newer in the gate's own read, so a held verdict stays.
  if (g && g.attempt === t.attempt_id && (held ? g.held : g.held !== "pause")) out.push({ code: "gate", text: `the gate's last look, at ${iso(g.at)}${g.head ? ` on commit ${g.head.slice(0, 12)}` : ""}: ${redact(g.text)}` });
  if (cur?.hold?.by === "foreign") out.push({ code: "feedback", text: `PR feedback waiting: its branch changed by someone else (now at ${cur.hold.head.slice(0, 12)}): a human is needed` });
  else if (cur?.hold?.by === "cap") out.push({ code: "feedback", text: `PR feedback stopped after ${cur.rounds} round${cur.rounds === 1 ? "" : "s"}: a human is needed` });
  else if (cur?.hold?.by === "red") out.push({ code: "feedback", text: "its PR's checks fail or it conflicts with its base, and no further feedback round is scheduled: a human is needed" });
  else if (cur?.rounds) out.push({ code: "feedback", text: `${cur.rounds} PR feedback round${cur.rounds === 1 ? "" : "s"} used; it waits for new feedback` });
  return out;
}

function stopped(db: Database, t: Task, repo: string, viewer: number, ticketed: boolean) {
  const e = lastEvent(db, t.id, ["task.blocked", "task.failed", "task.canceled", "task.done"]);
  const d = (e?.data ? JSON.parse(e.data) : {}) as { by?: string; cause?: string; end_reason?: string; seen?: string; held_by?: number[]; why?: string; reason?: string; duplicate_of?: number[]; ask_id?: number };
  const when = e ? ` at ${e.at}` : "";
  const who = d.by ?? e?.actor ?? "the hub";
  if (t.state === "done") return [{ code: "done", text: `done${when}` }];
  const reopen = t.state !== "blocked" ? (d.by === "tracker" && ticketed ? "make its ticket ready again to reopen it" : "it is closed for good; file a new task for it") : t.block_cause === "tracker" ? "it reopens when its ticket is ready again" : `reopen: tender task reopen T-${t.id}`;
  if (t.block_cause === "scope") return [{ code: "scope_conflict", text: `blocked${when}: its area overlaps one held by ${(d.held_by ?? []).map((id) => `T-${id}`).join(", ")}; it opens again when that area is released` }];
  if (t.block_cause === "awaiting_human") {
    const q = (asks(db, viewer, [repo], t.id, "open") as { id: number; question: string }[]).find((a) => a.id === d.ask_id);
    const held = undecided(db, t.id, 0) === undefined ? "" : "; a comment on its ticket waits until the hub confirms that the question was posted there";
    return [{ code: "ask_open", text: `${q ? `waits on an answer to ask ${q.id}: ${truncate(q.question, 200)}; its owner answers with tender asks answer ${q.id} <answer>` : `waits on its owner's answer to ask ${d.ask_id}`}${held}` }];
  }
  const cause = t.block_cause ?? d.cause;
  const what = [cause !== "tracker" && cause, d.duplicate_of?.length && `of ${d.duplicate_of.map((id) => `T-${id}`).join(", ")}`, d.end_reason && d.end_reason !== cause && `(${d.end_reason})`, d.seen && `its ticket was seen ${d.seen}`, d.why, d.reason].filter(Boolean).join(" ");
  return [{ code: "stopped", text: `${t.state} by ${who}${when}${what ? `: ${what}` : ""}; ${reopen}` }];
}

export function why(db: Database, at: number, t: Task, repo: string, deps: WhyDeps) {
  const ticketed = !!db.query("SELECT 1 FROM external_refs WHERE task_id = ? AND kind = 'ticket'").get(t.id);
  const open = claimable(t);
  const parked = HOLDING.includes(t.state) || REVIEWING.includes(t.state) || t.state === "orphaned" ? deps.ticketHold?.(t) : undefined;
  const refused = open ? [] : [...refusals(t), ...(parked?.code === "paused" ? [parked] : [])].map(said);
  const own = open ? queued(db, at, t, deps)
    : t.state === "orphaned" ? [{ code: "orphaned", text: `its holder stopped renewing its lease${t.lease_expires_at === null ? "" : ` (ran out ${iso(t.lease_expires_at)})`}; ${t.lease_expires_at === null ? "the hub requeues it once its grace passes" : `the hub requeues it at ${iso(t.lease_expires_at + ORPHAN_GRACE)} at the earliest`}` }]
    : HOLDING.includes(t.state) ? holding(db, t)
    : REVIEWING.includes(t.state) ? reviewing(db, t, refused.some((r) => r.code === "paused"))
    : stopped(db, t, repo, deps.viewer, ticketed);
  const unsent = db.query<{ op: string; attempts: number; error: string | null; held: number | null }, [number, number]>(`SELECT op, attempts, error, iif(${HELD} AND next_try_at > ?2, next_try_at, NULL) AS held FROM outbox WHERE task_id = ?1 AND ${QUEUED} ORDER BY id`).all(t.id, at);
  const held = unsent.flatMap((o) => o.held ?? []);
  const outbox = unsent.filter((o) => o.held === null).map((o) => ({ code: "outbox", text: `tracker write ${o.op} ${o.attempts ? `not sent yet after ${o.attempts} ${o.attempts === 1 ? "try" : "tries"}` : "waits to be sent"}${o.error ? `: ${redact(o.error)}` : ""}` }));
  if (held.length) outbox.push({ code: "triage", text: `${held.length === 1 ? "a finding waits" : `${held.length} findings wait`} for triage at the next \`tender intake\`; without one, filed as written from ${iso(Math.min(...held))}` });
  const rs = open ? runners(db, at, t, repo, deps.viewer) : [];
  const able = rs.filter((r) => !r.reasons.length);
  const heard = able.filter((r) => t.reserved_for !== null || r.last_seen_at > at - GONE);
  const taken = heard.length > 0;
  const up = at - (deps.started ?? 0);
  const down = !able.length && rs.flatMap((r) => r.reasons).find((r) => r.code === "agent_unavailable");
  const none = open && !taken ? [down || { code: "no_runner", text: able.length ? `every runner that may claim T-${t.id} in ${repo} has been silent for over ${GONE / 60_000} minutes${up < GONE ? `; the hub started only ${Math.max(0, Math.round(up / 60_000))} min ago, so they may not have reached it yet` : ""}` : `no live runner token may claim T-${t.id} in ${repo}` }] : [];
  const reasons = [...refused, ...own, ...none, ...outbox];
  const free = open && reasons.every((r) => INFO.includes(r.code));
  // A runner with one login down may still turn out to need that one.
  const unsure = heard.every((r) => heldAgents(JSON.stringify(r.auth ?? {}), at).length);
  const next = t.reserved_for !== null ? `, but it is reserved: no runner takes it, only its owner's interactive session, with \`tender task claim T-${t.id}\`` : `: a runner below whose tender.json lists ${repo} takes it on its next pull${unsure ? ", unless it needs an agent whose login is broken or paused there" : ""}`;
  return { state: t.state, reasons: free ? [{ code: "claimable", text: `nothing holds it back${next}` }, ...reasons] : reasons, runners: rs };
}

export async function untasked(hit: { tracker: Pick<Tracker, "view">; ticket: Ticket; label?: string; readyLabel?: string }): Promise<Reason[]> {
  let v: Awaited<ReturnType<Tracker["view"]>>;
  try {
    v = await hit.tracker.view(hit.ticket);
  } catch (e) {
    return [{ code: "ticket_unread", text: `its tracker failed to read it: ${redactPlain(printable(e))}` }];
  }
  if (!v.open) return [{ code: "ticket_closed", text: "its ticket is closed" }];
  const out: Reason[] = [];
  if (hit.label && hasLabel(v.labels, hit.label)) out.push({ code: "paused", text: `its ticket carries the ${hit.label} label` });
  if (hit.readyLabel && !hasLabel(v.labels, hit.readyLabel)) out.push({ code: "not_ready", text: `its ticket lacks the ${hit.readyLabel} label, so intake skips it unless its tracker also takes an assignment to the hub's user as ready` });
  return out.length ? out : [{ code: "no_task", text: "its ticket is open with the ready label but has no task: it is not in its source's ready status, names no repo tender may use, is assigned to someone else, or the hub has not read it since it changed" }];
}
