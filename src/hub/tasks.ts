import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import { adapter, issueArg } from "../trackers/registry";
import { type Area, conflicts, freeAreas, holdArea, observedBy, overlapping } from "./areas";
import { fixed } from "../review/glob";
import { HubError } from "./auth";
import { hasLabel, truncate } from "../util";
import { AUTHOR, authorOf, IN_SCOPE, notOwnerText, ROUTED, ROUTED_HERE, routedText, routedTo, routeOf, whoIs } from "./routing";
import { type AuthState, type BlockCause, CLOSED, type FailureCause, INTAKE_KIND, PLANNER, START_LEASE, type State } from "../protocol";

export const LEASE = 5 * 60_000;
// How long an orphaned claim waits for its holder past its lapsed lease before the sweep requeues it.
export const ORPHAN_GRACE = 2 * LEASE;
/** Requeues per fault class since the owner last reopened the task; the next end of that class blocks it. */
export const RETRIES = { infra: 3, agent: 1, provider: 5 } as const;
/** Give-backs in a row (since a runner last reported the task `working` or its owner reopened it) that block it. */
export const MAX_GIVEN_BACK = 10;
/** Such a run blocks only once it falls in as many clock-aligned 10-minute spans as this holds (6, so just over 40 minutes from first to last at the least), so a runner's passing fault (a forge outage, a failed clone) blocks nothing healthy. */
export const GIVEN_BACK_SPAN = 60 * 60_000;
/** The hub counts an unknown cause as infrastructure. */
const FAULTS = { never_started: "infra", session_dead: "infra", lease_lost: "infra", agent_auth: "infra", failed: "agent", stalled: "agent", timed_out: "agent", agent_context: "agent", agent_refused: "agent", agent_quota: "provider", agent_rate_limit: "provider", agent_network: "provider" } as const;
type Fault = keyof typeof FAULTS;
type CauseEnd = `agent_${Exclude<FailureCause, "model">}`;
/** `agent` and `model` only name them in the owner's comment. */
export type Exit = { cause: FailureCause; until?: number; agent?: string; model?: string };
type Uncounted = false | "login_outage" | "agent_paused" | "parked";
export type Task = {
  id: number;
  repo_id: number;
  title: string;
  body: string;
  kind: string;
  state: State;
  parent_id: number | null;
  dedupe_key: string | null;
  reserved_for: number | null;
  claimed_by: number | null;
  attempt_id: number | null;
  fence: number;
  lease_expires_at: number | null;
  /** Set exactly while the task is `blocked`. */
  block_cause: BlockCause | null;
  handoff_state: string | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  paths: string | null;
  /** The needs-human label of a task with no ticket: set by its holder or a human, cleared only by a human. */
  paused: number;
  /** The PR the gate sent a merge for, until it is seen closed or the task is done or canceled. */
  merging: string | null;
  /** Its ticket's labels as a JSON array, followed by intake; null until the hub has seen its ticket's. */
  labels: string | null;
  /** Its ticket's priority, 1 (urgent) to 4 (low); null = none, claimed last. */
  priority: number | null;
  /** Why its ticket holds it from runners (`blocked by …`, `blockers unknown: …`, `UNREAD`); null = clear. */
  blocked: string | null;
  blocked_at: number | null;
  /** The PR feedback of the round its next claim works on; cleared by the round's PR report. */
  feedback: string | null;
  feedback_cursor: string | null;
  /** Its own ticket's creator: the tracker system and user id as `hub link` stores them; null until intake or the blocker pass reads one. */
  author_tracker: string | null;
  author_id: string | null;
};
export type Ref = { system: string; externalId: string; kind?: "ticket" | "error" | "pr" | "other"; url?: string };
/** `paths`: the globs the task expects to touch; `labels` and `priority`: its ticket's; `untilReady`: a new task starts `blocked` until the tracker shows its origin ticket ready (see `follow`); `reservedFor`: the human whose interactive sessions alone may claim it; `parentId`: the planner task it is a child of. */
export type Proposal = { repo: string; title: string; body?: string; kind?: string; dedupeKey?: string; refs?: Ref[]; needs?: number[]; paths?: string[]; labels?: string[]; priority?: number; untilReady?: true; reservedFor?: number; parentId?: number };
export type Hold = { taskId: number; attemptId: number; fence: number };
/** A repo's claim pacing: no claims while `maxInReview` of its agent PRs are in review or on their way, and a planner's children start at least `staggerMs` apart. */
export type Pace = { maxInReview?: number; staggerMs?: number };

export const HOLDING: State[] = ["claimed", "working"];
export const REVIEWING: State[] = ["in_review", "verifying"];
export const UNREAD = "blockers not read yet";
/** Holds a task that just got its first ticket from runners until `readBlockers` reads it (and, when `unseen`, its labels), where its tracker can (see `claim`'s `ticketHold`); the `tasks_unread` trigger does the same when it comes back to claimable. */
export const unread = (db: Database, taskId: number, unseen = false) =>
  db.run("UPDATE tasks SET blocked = ?, blocked_at = NULL, labels = iif(?, NULL, labels) WHERE id = ? AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = tasks.id AND kind = 'ticket')", [UNREAD, unseen, taskId]);
const WORKABLE: State[] = ["open", ...HOLDING, "orphaned", "requeued"];
export const OUTCOMES = { working: null, in_review: "completed", failed: "failed" } as const;

export const inSet = (states: readonly State[]) => `(${states.map((s) => `'${s}'`).join(", ")})`;
const CLAIMABLE_STATES: State[] = ["open", "requeued"];
export const CLAIMABLE = `state IN ${inSet(CLAIMABLE_STATES)}`;
/** Of the `task_needs` row `l`; a declared link is written with its task, never with a `task.needs` event. */
export const GATE_MADE = "EXISTS (SELECT 1 FROM events WHERE subject_type = 'task' AND subject_id = l.task_id AND kind = 'task.needs' AND json_extract(data, '$.by') = 'gate' AND json_extract(data, '$.needs') = 'T-' || l.needs_task_id)";
/** The gate's own links order merges only, so they hold back no claim. */
export const NEEDS_MET = (id: string) => `NOT EXISTS (SELECT 1 FROM task_needs l JOIN tasks d ON d.id = l.needs_task_id WHERE l.task_id = ${id} AND d.state NOT IN ${inSet(CLOSED)} AND NOT ${GATE_MADE})`;
/** Set while the hub has begun a ticket and not ended it: such a ticket closes with its own PR. */
export const ticketWork = (db: Database, system: string, externalId: string) => {
  const t = db.query<{ state: State }, [string, string]>(`SELECT t.state FROM external_refs x JOIN tasks t ON t.id = x.task_id WHERE x.system = ? AND x.external_id = ? AND x.kind = 'ticket' AND t.attempt_id IS NOT NULL AND t.state NOT IN ${inSet(CLOSED)}`).get(system, externalId);
  return t && (REVIEWING.includes(t.state) ? "in review" : "in work");
};
export const claimable = (t: Task) => CLAIMABLE_STATES.includes(t.state);
const get = (db: Database, id: number) => db.query<Task, [number]>("SELECT * FROM tasks WHERE id = ?").get(id) ?? undefined;
const exactRef = (db: Database, system: string, externalId: string) => db.query<{ task_id: number }, [string, string]>("SELECT task_id FROM external_refs WHERE system = ? AND external_id = ?").get(system, externalId)?.task_id;
/** In any spelling, since refs are stored as `prKey`s. */
export const prOwner = (db: Database, url: string) => exactRef(db, "pr", forgeOf().prKey(url));
const refTask = (db: Database, system: string, externalId: string) => (system === "pr" ? prOwner(db, externalId) : exactRef(db, system, externalId));
const event = (db: Database, at: number, actor: number | null, kind: string, task: number, payload?: object, once?: string) => append(db, { at, actorId: actor, kind, subjectType: "task", subjectId: task, payload, once });
export const REVOKE_SESSION_TOKENS = "UPDATE tokens SET revoked_at = ?1 WHERE attempt_id = ?2 AND revoked_at IS NULL";
/** How long `sweep` keeps a revoked session token, which answers `token_revoked` meanwhile and `token_invalid` once gone. */
export const REVOKED_SESSION_KEEP = 86_400_000;
export const DROP_SESSION_TOKENS = "DELETE FROM tokens WHERE attempt_id IS NOT NULL AND revoked_at < ?1";
export const DISMISS_QUESTIONS = "UPDATE asks SET state = 'dismissed' WHERE task_id = (SELECT task_id FROM attempts WHERE id = ?1) AND attempt_id = ?1 AND kind = 'question' AND state = 'open'";
export const sessionAttempt = (db: Database, id: number | null) => db.query("SELECT 1 FROM attempts WHERE id = ? AND session = 1").get(id) !== null;
export function endAttempt(db: Database, at: number, attemptId: number | null, reason: string) {
  db.run("UPDATE attempts SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL", [at, reason, attemptId]);
  db.run(REVOKE_SESSION_TOKENS, [at, attemptId]);
  db.run(DISMISS_QUESTIONS, [attemptId]);
}
// Blocked on its holder's open question to the owner: the claim and its lease still hold.
export const AWAITING = "state = 'blocked' AND EXISTS (SELECT 1 FROM asks a WHERE a.task_id = tasks.id AND a.attempt_id = tasks.attempt_id AND a.kind = 'question' AND a.state = 'open')";
export const awaiting = (db: Database, t: Task) => t.state === "blocked" && db.query(`SELECT 1 FROM tasks WHERE id = ? AND ${AWAITING}`).get(t.id) !== null;

/** The share of their words (Jaccard) at or above which two titles in overlapping areas make a new task a possible duplicate. */
export const DUPLICATE_TITLE = 0.6;

const words = (title: string) => new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu));
function similar(x: Set<string>, y: Set<string>) {
  const common = [...x].filter((w) => y.has(w)).length;
  return common / (x.size + y.size - common || 1);
}

/** Read once for all the children of a plan; a planner's own children are not each other's or its. */
export const openAreas = (db: Database, repoId: number, parentId = -1) =>
  db
    .query<{ id: number; title: string; paths: string }, [number, number]>(
      `SELECT id, title, paths FROM tasks WHERE repo_id = ?1 AND paths IS NOT NULL AND state NOT IN ${inSet(CLOSED)} AND ?2 NOT IN (id, ifnull(parent_id, 0)) UNION ALL SELECT t.id, t.title, a.paths FROM tasks t JOIN areas a ON a.task_id = t.id WHERE t.repo_id = ?1 AND a.source = 'declared' AND a.released_at IS NULL AND t.state NOT IN ${inSet(CLOSED)} AND ?2 NOT IN (t.id, ifnull(t.parent_id, 0))`,
    )
    .all(repoId, parentId)
    .map((r) => {
      let starts: string[] | undefined;
      return { id: r.id, words: words(r.title), starts: () => (starts ??= (JSON.parse(r.paths) as string[]).map(fixed)) };
    });

function lookalikes(open: ReturnType<typeof openAreas>, title: string, paths: string[]) {
  const [own, meets] = [words(title), overlapping(paths)];
  const hits = new Set<number>();
  for (const o of open) if (!hits.has(o.id) && similar(o.words, own) >= DUPLICATE_TITLE && o.starts().some(meets)) hits.add(o.id);
  return [...hits].sort((a, b) => a - b);
}

function must(db: Database, id: number) {
  const t = get(db, id);
  if (!t) throw new HubError("not_found", 404, `no task T-${id}`);
  return t;
}

/** Whether a foreign id reads as a hub task's own `T-<n>` (a ticket's branch would be `agent/T-<n>`), so no ref may hold it and intake skips it. */
export const reservedId = (system: string, externalId: string) => system === "tender" || /^T-\d+$/.test(externalId);

export const checkRef = (r: Ref) => {
  if (reservedId(r.system, r.externalId)) throw new HubError("bad_request", 400, `a ref cannot be ${r.system}:${r.externalId}: T-<n> names a hub task`);
  return r;
};

/** Reads the same whether or not another repo's task has it, so it reveals nothing. */
export const foreignRef = (r: Ref, repo: string) => new HubError("scope_denied", 403, `${r.system}:${r.externalId} is not known to be in ${repo}`);

export const otherRepoPr = (r: Ref, repo: string) => {
  const pr = r.system === "pr" ? forgeOf().parsePr(forgeOf().prKey(r.externalId)) : undefined;
  return !!pr && !forgeOf().sameRepo(pr.repo, repo);
};

export const repoOf = (db: Database, taskId: number): string | undefined => db.query<{ slug: string }, [number]>("SELECT r.slug FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = ?").get(taskId)?.slug;

function addRef(db: Database, at: number, task: number, r: Ref, role: "origin" | "link") {
  checkRef(r);
  if (r.system === "pr" && get(db, task)?.kind === INTAKE_KIND) throw new HubError("result_expected", 409, `T-${task} is an intake run: it reports its result, not a PR`);
  if (r.system === "pr") {
    const key = forgeOf().prKey(r.externalId);
    const repo = repoOf(db, task)!;
    if (otherRepoPr(r, repo)) throw foreignRef(r, repo);
    r = { ...r, externalId: key, url: r.url && forgeOf().prKey(r.url) };
  }
  const owner = refTask(db, r.system, r.externalId);
  if (owner === task) return false;
  if (owner !== undefined) throw new HubError("ref_taken", 409, `${r.system}:${r.externalId} already links T-${owner}`);
  db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [task, r.system, r.kind ?? "other", r.externalId, r.url ?? null, role, at]);
  return true;
}

export type Standing = { task: Task; mine: boolean } & (
  | { as: "holder"; live: boolean }
  | { as: "orphan"; ended: boolean }
  | { as: "review"; of: "plan" }
  | { as: "review"; of: "work"; pr: () => string | null }
  | { as: "canceled" | "stale" }
);

export function standing(db: Database, at: number, actor: number | null, h: Hold): Standing {
  const task = must(db, h.taskId);
  const base = { task, mine: task.claimed_by === actor };
  if (task.attempt_id !== h.attemptId || task.fence !== h.fence) return { ...base, as: "stale" };
  if (HOLDING.includes(task.state) || awaiting(db, task)) return { ...base, as: "holder", live: task.lease_expires_at! > at };
  if (task.state === "orphaned" || task.state === "requeued") return { ...base, as: "orphan", ended: task.state === "requeued" };
  if (task.state === "canceled") return { ...base, as: "canceled" };
  if (!REVIEWING.includes(task.state)) return { ...base, as: "stale" };
  if (task.kind === PLANNER) return { ...base, as: "review", of: "plan" };
  return { ...base, as: "review", of: "work", pr: () => reportedPr(db, h) };
}

export const LAST_REVIEW = "SELECT json_extract(data, '$.pr') AS pr, json_extract(data, '$.branch') AS branch, json_extract(data, '$.head') AS head FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND kind = 'task.in_review' AND (?2 IS NULL OR json_extract(data, '$.attempt_id') = ?2) ORDER BY id DESC LIMIT 1";
const lastReview = (db: Database, taskId: number, attemptId: number | null = null) => db.query<{ pr: string | null; branch: string | null; head: string | null }, [number, number | null]>(LAST_REVIEW).get(taskId, attemptId);

export const reportedPr = (db: Database, h: Hold) => lastReview(db, h.taskId, h.attemptId)?.pr ?? null;

export function accepted(s: Standing, actor: number, h: Hold, ok: boolean) {
  if (!ok) throw new HubError("fence_stale", 409, `attempt ${h.attemptId} with fence ${h.fence} no longer holds T-${h.taskId}`);
  if (!s.mine) throw new HubError("forbidden", 403, `identity ${actor} does not hold T-${h.taskId}`);
  return s.task;
}

export function held(db: Database, at: number, actor: number, h: Hold) {
  const s = standing(db, at, actor, h);
  return accepted(s, actor, h, s.as === "holder" && s.live);
}

function mustHuman(db: Database, actor: number, what: string) {
  if (db.query<{ kind: string }, [number]>("SELECT kind FROM identities WHERE id = ?").get(actor)?.kind !== "human") throw new HubError("forbidden", 403, `only a human can ${what} a task`);
}

const told = (db: Database, kind: string, once: string) => db.query("SELECT 1 FROM events WHERE kind = ? AND repo = '' AND ticket = '' AND once = ?").get(kind, once) !== null;

// With no ticket, the PR the current attempt reported (and the branch the hub linked it by) when the alert is raised: where it is told.
const thread = (db: Database, taskId: number) =>
  db
    .query<{ pr: string; branch: string | null }, [number]>(
      "SELECT json_extract(e.data, '$.pr') AS pr, json_extract(e.data, '$.branch') AS branch FROM events e JOIN tasks t ON t.id = e.subject_id WHERE e.subject_type = 'task' AND e.subject_id = ? AND e.kind = 'task.in_review' AND json_extract(e.data, '$.attempt_id') = t.attempt_id AND json_extract(e.data, '$.pr') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM external_refs x WHERE x.task_id = t.id AND x.kind = 'ticket') ORDER BY e.id DESC LIMIT 1",
    )
    .get(taskId);

/** Whether it raised one. */
export function alert(db: Database, at: number, who: number | null, taskId: number | null, cause: string, payload: object, once: string) {
  const owner = db.query<{ id: number }, [number | null]>("SELECT ifnull(owner_id, id) AS id FROM identities WHERE id = ?").get(who)?.id;
  const kind = `alert.${cause}`;
  if (owner === undefined || told(db, kind, once)) return false;
  // `no_runner` is about the runners, not the task's PR.
  const on = taskId === null || cause === "no_runner" ? null : thread(db, taskId);
  append(db, { at, actorId: null, kind, subjectType: "identity", subjectId: owner, payload: { ...(taskId !== null && { task: `T-${taskId}` }), ...payload, ...(on && { thread: { pr: on.pr, ...(on.branch !== null && { branch: on.branch }) } }) }, once });
  return true;
}

const EXPIRY_ALERT_DAYS = [3, 14];
export const MAX_AUTH_AGENTS = 8;

/** SQL: the agent an intake task `t` asks, NULL for a rule's script. */
export const JUDGE_AGENT = "iif(json_valid(t.body), json_extract(t.body, '$.agent'), NULL)";
/** The agents the runner's last report of its logins calls broken or, still, paused. */
export const heldAgents = (auth: string | null, at: number) =>
  Object.entries(JSON.parse(auth ?? "{}") as Record<string, AuthState>).flatMap(([agent, s]) => (s.status === "broken" || (s.status === "paused" && (s.until ?? 0) > at) ? [agent] : []));

export function reportAuth(db: Database, at: number, actor: number, auth: Record<string, AuthState>) {
  const was = JSON.parse(db.query<{ auth: string | null }, [number]>("SELECT auth FROM identities WHERE id = ?").get(actor)?.auth ?? "{}") as Record<string, AuthState>;
  // A restarted runner reports only agents of repo configs it has read again, so a partial report must not reset the others.
  const merged = { ...was, ...auth };
  const kept = Object.keys(merged).length > MAX_AUTH_AGENTS ? auth : merged;
  db.run("UPDATE identities SET auth = ? WHERE id = ?", [JSON.stringify(kept), actor]);
  const runner = { runner: db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(actor)?.name };
  for (const [agent, s] of Object.entries(auth)) {
    if (s.status === "broken" && was[agent]?.status !== "broken") alert(db, at, actor, null, "auth_broken", { ...runner, agent, source: s.source, reason: s.reason }, `${actor}:${agent}:${at}`);
    const days = s.status === "expiry" ? EXPIRY_ALERT_DAYS.find((d) => s.expires_at! - at <= d * 86_400_000) : undefined;
    if (days) alert(db, at, actor, null, "auth_expiry", { ...runner, agent, source: s.source, expires_at: s.expires_at }, `${actor}:${agent}:${s.expires_at}:${days}`);
  }
}

// Attempt `id` is a developer session's or a human's: no start lease, no retry budget, gives back as `released`.
const FREE = (id: string) => `EXISTS (SELECT 1 FROM attempts a JOIN identities i ON i.id = a.agent_id WHERE a.id = ${id} AND (a.session = 1 OR i.kind = 'human'))`;
export const free = (db: Database, attemptId: number | null) => db.query(`SELECT 1 WHERE ${FREE("?1")}`).get(attemptId) !== null;
/** SQL: task `?1`'s events of kind `?2` whose field `?3` is `?4`, and their 10-minute spans, since its owner last reopened it or its last `?5` event. */
export const SINCE =
  "SELECT count(*) AS n, count(DISTINCT substr(at, 1, 15)) AS spread FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND kind = ?2 AND json_extract(data, '$.' || ?3) = ?4 AND id > ifnull((SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND ((kind = 'task.reopened' AND json_extract(data, '$.by') = 'owner') OR kind = ?5)), 0)";
const since = (db: Database, taskId: number, kind: string, field: string, value: string | number, reset = "") => db.query<{ n: number; spread: number }, [number, string, string, string | number, string]>(SINCE).get(taskId, kind, field, value, reset)!;

// An intake run fails instead, so its rule's next slot schedules a new one.
function block(db: Database, at: number, actor: number | null, t: Task, cause: BlockCause, reason: string) {
  const blocked = { attempt_id: t.attempt_id, fence: t.fence, cause, end_reason: reason };
  const end = t.kind === INTAKE_KIND ? "failed" : "blocked";
  db.run("UPDATE tasks SET state = ?, block_cause = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [end, end === "blocked" ? cause : null, at, t.id]);
  event(db, at, actor, `task.${end}`, t.id, { by: "hub", ...blocked });
  freeAreas(db, at, t.id);
  return blocked;
}

const nameOf = (db: Database, id: number) => db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(id)?.name;

function exhausted(db: Database, at: number, actor: number | null, t: Task, reason: string, last: object = {}) {
  alert(db, at, t.claimed_by, t.id, "retries_exhausted", { ...last, ...block(db, at, actor, t, "retries_exhausted", reason) }, `T-${t.id}@${t.attempt_id}`);
}

export function requeue(db: Database, at: number, actor: number | null, t: Task, reason: Fault, last: object = {}) {
  endAttempt(db, at, t.attempt_id, reason);
  const fault = FAULTS[reason];
  if (since(db, t.id, "task.requeued", "fault", fault).n >= RETRIES[fault]) return exhausted(db, at, actor, t, reason, last), false;
  db.run("UPDATE tasks SET state = 'requeued', block_cause = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
  event(db, at, actor, "task.requeued", t.id, { attempt_id: t.attempt_id, fence: t.fence, cause: reason, fault });
  freeAreas(db, at, t.id);
  return true;
}

function givenBack(db: Database, at: number, actor: number, t: Task, reason: string, uncounted: Uncounted = false, diskFull = false) {
  db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
  endAttempt(db, at, t.attempt_id, "given_back");
  // One given back during an outage of a login the hub holds, or while its runner paused the agent, is not counted, so neither blocks a task.
  event(db, at, actor, "task.released", t.id, { attempt_id: t.attempt_id, fence: t.fence, reason, given_back: uncounted || true });
  freeAreas(db, at, t.id);
  if (uncounted) return;
  const run = since(db, t.id, "task.released", "given_back", 1, "task.working");
  if (run.n >= MAX_GIVEN_BACK && run.spread >= GIVEN_BACK_SPAN / 600_000) exhausted(db, at, actor, { ...t, claimed_by: actor }, "given_back", diskFull ? { runner: nameOf(db, actor), disk_full: true } : {});
}

export function findTask(db: Database, ref: string) {
  const n = /^(?:tender:)?T-(\d+)$/.exec(ref)?.[1];
  const colon = ref.indexOf(":");
  const id = n ? Number(n) : colon > 0 ? refTask(db, ref.slice(0, colon), ref.slice(colon + 1)) : undefined;
  return id === undefined ? undefined : get(db, id);
}

/** The tasks in `repos` (only `task`, if given) that `name` names whole, in any case: `T-<n>` or its ticket's ID, alone or after its repo (`owner/repo/ENG-12`, `owner/repo#37`); `shown` gives the ID its tracker's adapter prints for a ref. */
export function namedTasks(db: Database, name: string, repos: string[], task: number | undefined, shown: (system: string, externalId: string) => string | undefined) {
  const same = (a: string | undefined, b: string | undefined) => a !== undefined && a.toLowerCase() === b?.toLowerCase();
  const [, slug, rest] = /^([^\s/#]+\/[^\s/#]+)(?:\/(?!#)|(?=#))(.+)$/.exec(name) ?? [];
  const rows = db
    .query<{ id: number; repo: string; system: string | null; x: string }, [number, string, number | null]>("SELECT t.id, r.slug AS repo, x.system, x.external_id AS x FROM tasks t JOIN repos r ON r.id = t.repo_id LEFT JOIN external_refs x ON x.task_id = t.id AND x.kind = 'ticket' WHERE (?1 OR r.slug IN (SELECT value FROM json_each(?2))) AND (?3 IS NULL OR t.id = ?3) ORDER BY t.id")
    .all(repos.includes("*") ? 1 : 0, JSON.stringify(repos), task ?? null);
  const hits = rows.filter(({ id, repo, system, x }) => {
    const names = same(slug, repo) ? [name, rest!] : [name];
    const issues = system !== null && adapter(system)?.repoNative ? names.flatMap((n) => issueArg(n) ?? []) : [];
    const ids = [`T-${id}`, ...(system === null ? [] : [x, shown(system, x)])];
    return issues.some((n) => x.endsWith(n)) || ids.some((i) => names.some((n) => same(i, n)));
  });
  return [...new Map(hits.map((h) => [h.id, h])).values()];
}

/** The most a task's title and body hold: every task list carries them whole. An intake run's body is the hub's own JSON, with no limit. */
export const MAX_TASK_TITLE = 500;
export const MAX_TASK_BODY = 32_000;
const REST = "\n\n[cut here: read the rest in the ticket]";
/** A tracker's ticket is cut to the limits, not refused, or it would never become a task. */
export const fitTitle = (s: string) => {
  const line = s.replace(/\p{Cc}+/gu, " ");
  return line.length > MAX_TASK_TITLE ? `${truncate(line, MAX_TASK_TITLE - 1)}…` : line;
};
export const fitBody = (s: string) => (s.length > MAX_TASK_BODY ? truncate(s, MAX_TASK_BODY - REST.length) + REST : s);

export const checkProposal = (p: Pick<Proposal, "repo" | "title" | "body" | "kind">) => {
  const bad = (message: string) => new HubError("bad_task", 400, message);
  if (!p.repo.trim() || !p.title.trim()) throw bad("a task needs a repo and a title");
  if (p.title.length > MAX_TASK_TITLE) throw bad(`title must be at most ${MAX_TASK_TITLE} characters, not ${p.title.length}; put the rest in the body`);
  if (/\p{Cc}/u.test(p.title)) throw bad("title must be one line with no control character");
  if (p.kind !== INTAKE_KIND && (p.body?.length ?? 0) > MAX_TASK_BODY) throw bad(`body must be at most ${MAX_TASK_BODY} characters, not ${p.body!.length}; shorten it or split the task`);
};

/** SQL for the newest task id this store, or a readable store `hub restore` replaced, handed out; `propose` numbers past it. */
export const TASK_HEAD = "max(ifnull((SELECT max(id) FROM tasks), 0), ifnull((SELECT max(json_extract(data, '$.tasks')) FROM events WHERE kind = 'hub.restored'), 0))";

/** The only way to create a task. */
export function propose(db: Database, at: number, actor: number, p: Proposal, open?: ReturnType<typeof openAreas>) {
  checkProposal(p);
  p.refs?.forEach(checkRef);
  return tx(db, () => {
    const repoId = db.query<{ id: number }, [string]>("SELECT id FROM repos WHERE slug = ?").get(p.repo)?.id;
    for (const r of p.refs ?? []) {
      const id = refTask(db, r.system, r.externalId);
      if (id === undefined) continue;
      if (p.dedupeKey) db.run("UPDATE OR IGNORE tasks SET dedupe_key = ? WHERE id = ? AND repo_id = ? AND dedupe_key IS NULL", [p.dedupeKey, id, repoId ?? -1]);
      return { task: must(db, id), result: "existing" as const };
    }
    const dupe = p.dedupeKey && repoId !== undefined ? db.query<Task, [number, string]>("SELECT * FROM tasks WHERE repo_id = ? AND dedupe_key = ?").get(repoId, p.dedupeKey) : null;
    if (dupe) return { task: dupe, result: "existing" as const };
    for (const n of p.needs ?? []) must(db, n);
    const like = p.paths?.length && repoId !== undefined ? lookalikes(open ?? openAreas(db, repoId, p.parentId), p.title, p.paths) : [];
    const repo = repoId ?? Number(db.run("INSERT INTO repos (slug) VALUES (?)", [p.repo]).lastInsertRowid);
    const cause: BlockCause | null = like.length ? "possible_duplicate" : p.untilReady ? "tracker" : null;
    const id = Number(
      db.run(`INSERT INTO tasks (id, repo_id, title, body, kind, state, block_cause, parent_id, dedupe_key, reserved_for, created_by, created_at, updated_at, paths, labels, priority) VALUES (${TASK_HEAD} + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [repo, p.title, p.body ?? "", p.kind ?? "task", cause ? "blocked" : "open", cause, p.parentId ?? null, p.dedupeKey ?? null, p.reservedFor ?? null, actor, at, at, p.paths?.length ? JSON.stringify(p.paths) : null, JSON.stringify(p.labels ?? []), p.priority ?? null]).lastInsertRowid,
    );
    for (const r of p.refs ?? []) addRef(db, at, id, r, "origin");
    for (const n of p.needs ?? []) db.run("INSERT OR IGNORE INTO task_needs VALUES (?, ?)", [id, n]);
    event(db, at, actor, "task.created", id, { repo: p.repo, title: p.title, dedupe_key: p.dedupeKey ?? null, refs: p.refs ?? [], needs: p.needs ?? [], reserved_for: p.reservedFor ?? null, ...(p.parentId !== undefined && { parent: `T-${p.parentId}` }) });
    if (p.untilReady) event(db, at, actor, "task.blocked", id, { by: "tracker", seen: "open" });
    if (like.length) event(db, at, actor, "task.blocked", id, { by: "hub", cause: "possible_duplicate", duplicate_of: like });
    return { task: get(db, id)!, result: like.length ? ("possible_duplicate" as const) : ("created" as const), duplicateOf: like };
  });
}

export function linkRef(db: Database, at: number, actor: number, taskId: number, r: Ref) {
  tx(db, () => {
    must(db, taskId);
    if (addRef(db, at, taskId, r, "link")) event(db, at, actor, "task.ref_linked", taskId, { system: r.system, external_id: r.externalId });
  });
}

/** A refusal leaves the task open, except `scope_conflict`, which leaves it `blocked` until that area is released. */
export function claim(db: Database, at: number, actor: number, taskId: number, o: { reservedOnly?: boolean; area?: Area; pace?: Pace; session?: boolean; reserve?: boolean; ticketHold?: (t: Task) => HubError | undefined; tokenId?: number | null; intake?: boolean; fromOwner?: boolean } = {}) {
  const { reservedOnly = false, area, pace = {}, session = false, reserve = false, ticketHold, tokenId = null, intake = false, fromOwner = false } = o;
  // For a direct call with no outer transaction (HTTP claims already hold BEGIN IMMEDIATE): 50 racing processes would queue for seconds
  // on SQLite's 100 ms busy sleeps, so losers that see the claim refuse without the lock, and a deferred CAS-first transaction waits less.
  const seen = must(db, taskId);
  const [early] = refusals(seen);
  if (early) throw early;
  const who = whoIs(db, actor);
  if (seen.kind === INTAKE_KIND && (!intake || who?.kind === "human" || reservedOnly || session || reserve || area)) throw new HubError("intake_runner", 409, `T-${taskId} is an intake run; only a runner that asks claim-next for intake claims it, with no area`);
  const reserving = (reserve || (session && reservedOnly)) && seen.reserved_for === null;
  if (reserving && (!who || (who.kind !== "human" && !reservedOnly))) throw new HubError("forbidden", 403, "only a human or their interactive agent can reserve a task");
  const reservedFor = reserving ? who!.owner : seen.reserved_for;
  if (reservedFor === null && reservedOnly) throw new HubError("not_reserved", 409, `T-${taskId} is not reserved; this token claims only tasks reserved for its owner`);
  if (reservedFor !== null && (who?.owner !== reservedFor || (who.kind !== "human" && !reservedOnly))) throw new HubError("reserved", 409, `T-${taskId} is reserved for ${who?.owner === reservedFor ? "its owner's interactive sessions" : "another owner"}`);
  const runner = who?.kind !== "human" && !reservedOnly;
  const route = runner ? routeOf(db, seen) : undefined;
  if (route && !routedTo(route, who ?? { name: null, pool: null })) throw new HubError("routed", 409, routedText(taskId, route));
  if (runner && fromOwner) {
    const a = authorOf(db, seen);
    if (a.human === null || a.human !== who?.owner) {
      const me = db.query<{ name: string; owner: string | null }, [number]>("SELECT i.name, o.name AS owner FROM identities i LEFT JOIN identities o ON o.id = i.owner_id WHERE i.id = ?").get(actor);
      throw new HubError("not_owner", 409, `T-${taskId}: ${notOwnerText(db, me?.name ?? "this runner", me?.owner ?? null, a)}`);
    }
  }
  const lease = session || who?.kind === "human" ? LEASE : START_LEASE;
  // Again after the caller's checks, so a reserved task still answers `reserved` before its ticket's hold.
  const [held] = refusals(seen, runner, ticketHold);
  if (held) throw held;
  const out = db.transaction(() => {
    const won = db
      .query<{ fence: number }, [number, number, number, number]>(
        `UPDATE tasks SET state = 'claimed', claimed_by = ?1, fence = fence + 1, lease_expires_at = ?2, updated_at = ?3 WHERE id = ?4 AND ${CLAIMABLE} AND NOT paused AND ${NEEDS_MET("?4")} RETURNING fence`,
      )
      .get(actor, at + lease, at, taskId);
    if (!won) {
      const t = must(db, taskId);
      if (t.paused) throw new HubError("paused", 409, `T-${taskId} is paused for a human`);
      if (claimable(t)) throw new HubError("needs_open", 409, `T-${taskId} needs a task that is not done, failed or canceled`);
      throw new HubError("not_claimable", 409, `T-${taskId} is ${t.state}`);
    }
    if (reservedFor === null) paced(db, at, seen, pace);
    // Checked under the write lock the CAS took, so of two racing overlapping claims the second sees the first's area.
    const held = area?.mode === "exclusive" ? conflicts(db, at, seen.repo_id, taskId, area.paths) : [];
    if (held.length) {
      db.run("UPDATE tasks SET state = 'blocked', block_cause = 'scope', claimed_by = NULL, fence = fence - 1, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
      event(db, at, actor, "task.blocked", taskId, { by: "hub", cause: "scope", paths: area!.paths, held_by: held });
      return held;
    }
    // A session's edits come and go with no release to wait on, so the task stays open for a later claim.
    const seenBy = area?.mode === "exclusive" && reservedFor === null ? observedBy(db, at, seen.repo_id, area.paths) : [];
    if (seenBy.length) throw new HubError("scope_conflict", 409, `T-${taskId}: its area overlaps changes in a session on ${seenBy.join(", ")}`);
    if (reserving) {
      db.run("UPDATE tasks SET reserved_for = ? WHERE id = ?", [reservedFor, taskId]);
      event(db, at, actor, "task.reserved", taskId, { reserved_for: reservedFor });
    }
    const attemptId = Number(db.run("INSERT INTO attempts (task_id, fence, agent_id, token_id, started_at) VALUES (?, ?, ?, ?, ?)", [taskId, won.fence, actor, tokenId, at]).lastInsertRowid);
    db.run("UPDATE tasks SET attempt_id = ? WHERE id = ?", [attemptId, taskId]);
    if (session) db.run("UPDATE attempts SET session = 1 WHERE id = ?", [attemptId]);
    if (area) holdArea(db, seen.repo_id, taskId, attemptId, won.fence, area);
    event(db, at, actor, "task.claimed", taskId, { attempt_id: attemptId, fence: won.fence, lease_expires_at: at + lease, ...(area && { area }) });
    const unmet = db.query<{ task: string; state: string }, [number]>(`SELECT 'T-' || d.id AS task, d.state FROM task_needs l JOIN tasks d ON d.id = l.needs_task_id WHERE l.task_id = ? AND d.state IN ('failed', 'canceled') AND NOT ${GATE_MADE} ORDER BY d.id`).all(taskId);
    if (unmet.length) alert(db, at, actor, taskId, "need_closed", { needs: unmet }, `T-${taskId}`);
    return { task: get(db, taskId)!, attemptId, fence: won.fence };
  })();
  if (Array.isArray(out)) throw new HubError("scope_conflict", 409, `T-${taskId} is blocked: its area overlaps one held by ${out.map((id) => `T-${id}`).join(", ")}`);
  return out;
}

/** In the order `claim` refuses them. */
export function refusals(t: Task, runner = false, ticketHold?: (t: Task) => HubError | undefined) {
  const held = runner ? ticketHold?.(t) : undefined;
  return [
    !claimable(t) && new HubError("not_claimable", 409, `T-${t.id} is ${t.state}`),
    !!t.paused && new HubError("paused", 409, `T-${t.id} is paused for a human`),
    runner && !!t.blocked && t.blocked !== UNREAD && new HubError("needs_open", 409, `T-${t.id} waits on its ticket: ${t.blocked}`),
    held,
  ].filter((e): e is HubError => !!e);
}

export const LAST_SIBLING = "SELECT a.task_id AS id, a.started_at AS at FROM attempts a JOIN tasks s ON s.id = a.task_id WHERE s.parent_id = ? AND s.id <> ? AND a.end_reason IS NOT 'given_back' ORDER BY a.started_at DESC LIMIT 1";
// Under the claim's write lock, so two racing siblings never both start inside the stagger.
export function paced(db: Database, at: number, t: Task, pace: Pace) {
  // A feedback round's task already has its PR, so it adds none to review; its PR still counts while the round runs, and so does each claim still held on its way to one.
  const open = pace.maxInReview === undefined || t.kind === INTAKE_KIND || t.feedback !== null ? 0 : db.query<{ n: number }, [number, number, string, string]>(`SELECT count(*) AS n FROM tasks WHERE repo_id = ? AND id <> ? AND ((state IN ${inSet(REVIEWING)} AND EXISTS (SELECT 1 FROM external_refs r WHERE r.task_id = tasks.id AND r.system = 'pr')) OR feedback IS NOT NULL OR ((state IN ${inSet(HOLDING)} OR ${AWAITING} OR state = 'orphaned') AND kind NOT IN (?, ?) AND reserved_for IS NULL)) AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id = tasks.attempt_id AND a.session = 1)`).get(t.repo_id, t.id, INTAKE_KIND, PLANNER)!.n;
  if (open >= (pace.maxInReview ?? Infinity)) throw new HubError("backpressure", 409, `T-${t.id}: its repo has ${open} agent PRs in review or on their way, its cap of ${pace.maxInReview}`);
  const last = t.parent_id === null || !pace.staggerMs ? undefined : db.query<{ id: number; at: number }, [number, number]>(LAST_SIBLING).get(t.parent_id, t.id);
  if (last && at - last.at < pace.staggerMs!) throw new HubError("staggered", 409, `T-${t.id}: its sibling T-${last.id} started ${Math.floor((at - last.at) / 1000)} s ago; siblings start ${pace.staggerMs! / 1000} s apart`);
}

const json = (xs?: string[]) => (xs ? JSON.stringify(xs) : null);

/** Every spelling of `labels` a claimable task carries, as JSON for `IN_SCOPE`: SQLite's lower() folds only ASCII. */
export const spellings = (db: Database, labels?: string[]) =>
  json(labels && db.query<{ value: string }, []>(`SELECT DISTINCT l.value FROM tasks t, json_each(t.labels) l WHERE t.${CLAIMABLE}`).all().map((r) => r.value).filter((v) => hasLabel(labels, v)));

export function claimNext(db: Database, at: number, actor: number, o: { repos: string[]; only?: string[]; full?: string[]; reviewFull?: string[]; skip?: number[]; kinds?: string[]; labels?: string[]; reservedOnly?: boolean; planners?: boolean; intake?: boolean; routedOnly?: boolean; fromOwner?: boolean; pace?: (repo: string) => Pace; ticketHold?: (t: Task) => HubError | undefined; tokenId?: number }) {
  const who = whoIs(db, actor);
  const runner = who?.kind !== "human" && !o.reservedOnly;
  // Leaves out up front the tasks `claim` would refuse whatever their ticket says, so a waiting pull's retries try only the rest.
  const rows = db
    .query<{ id: number; slug: string; kind: string; round: number }, [string | null, number, string, string | null, number, string | null, string, number, string, number, string, number, number | null, string, string, string, string | null, string | null, number, number, string]>(
      `SELECT t.id, r.slug, t.kind, t.feedback IS NOT NULL AS round FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE ${CLAIMABLE} AND NOT t.paused AND (?1 IS NULL OR lower(r.slug) IN (SELECT lower(value) FROM json_each(?1))) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) AND ${IN_SCOPE("?4", "?6")} AND (?5 = 0 OR t.reserved_for IS NOT NULL) AND t.id NOT IN (SELECT value FROM json_each(?7)) AND (?8 OR t.kind <> ?9) AND (?10 OR t.kind <> ?11) AND (t.kind <> ?11 OR ifnull(${JUDGE_AGENT}, '') NOT IN (SELECT value FROM json_each(?21))) AND (t.reserved_for IS NULL OR (t.reserved_for = ?13 AND NOT ?12)) AND (NOT ?12 OR t.blocked IS NULL OR t.blocked = ?14) AND (NOT ?12 OR (${ROUTED("?17", "?18")} AND (NOT ?19 OR ${ROUTED_HERE("?17", "?18")}) AND (NOT ?20 OR ${AUTHOR} = ?13))) AND (t.kind = ?11 OR (lower(r.slug) NOT IN (SELECT lower(value) FROM json_each(?15)) AND (t.feedback IS NOT NULL OR lower(r.slug) NOT IN (SELECT lower(value) FROM json_each(?16))))) AND ${NEEDS_MET("t.id")} ORDER BY ifnull(t.priority, 5), t.id`,
    )
    .all(json(o.only), o.repos.includes("*") ? 1 : 0, JSON.stringify(o.repos), json(o.kinds), o.reservedOnly ? 1 : 0, spellings(db, o.labels), JSON.stringify(o.skip ?? []), o.planners === false ? 0 : 1, PLANNER, o.intake ? 1 : 0, INTAKE_KIND, runner ? 1 : 0, who?.owner ?? null, UNREAD, JSON.stringify(o.full ?? []), JSON.stringify(o.reviewFull ?? []), who?.name ?? null, who?.pool ?? null, o.routedOnly ? 1 : 0, o.fromOwner ? 1 : 0, JSON.stringify(heldAgents(who?.auth ?? null, at)));
  const pressed = new Set<string>();
  for (const r of rows) {
    if (pressed.has(r.slug) && !r.round && r.kind !== INTAKE_KIND) continue;
    try {
      return claim(db, at, actor, r.id, { reservedOnly: o.reservedOnly, pace: o.pace?.(r.slug), ticketHold: o.ticketHold, tokenId: o.tokenId, intake: o.intake, fromOwner: o.fromOwner });
    } catch (e) {
      if (!(e instanceof HubError) || e.status !== 409) throw e;
      if (e.code === "backpressure") pressed.add(r.slug);
    }
  }
}

export function reserve(db: Database, at: number, actor: number, taskId: number, reservedOnly = false) {
  return tx(db, () => {
    const t = must(db, taskId);
    const who = whoIs(db, actor);
    if (!who || (who.kind !== "human" && !reservedOnly)) throw new HubError("forbidden", 403, "only a human or their interactive agent can reserve a task");
    if (t.kind === INTAKE_KIND) throw new HubError("not_reservable", 409, `T-${taskId} is an intake run, which only a runner claims`);
    if (t.state !== "open" || t.claimed_by !== null) throw new HubError("not_reservable", 409, `T-${taskId} is ${t.state}; only an open, unclaimed task can be reserved`);
    if (t.reserved_for === who.owner) return t;
    if (t.reserved_for !== null) throw new HubError("reserved", 409, `T-${taskId} is reserved for another owner`);
    db.run("UPDATE tasks SET reserved_for = ?, updated_at = ? WHERE id = ?", [who.owner, at, taskId]);
    event(db, at, actor, "task.reserved", taskId, { reserved_for: who.owner });
    return get(db, taskId)!;
  });
}

/** A lapsed lease is renewable until the sweep requeues the task, and an orphan goes back to the state it held. */
export function renew(db: Database, at: number, actor: number, h: Hold, tokenId: number | null = null) {
  return tx(db, () => {
    const s = standing(db, at, actor, h);
    const t = accepted(s, actor, h, s.as === "holder" || (s.as === "orphan" && !s.ended));
    if (s.as === "orphan") revive(db, at, actor, t);
    // The token that renews a claim is the one whose heartbeat keeps it and whose startup may free it.
    if (tokenId !== null) db.run("UPDATE attempts SET token_id = ? WHERE id = ?", [tokenId, h.attemptId]);
    const until = at + (t.state === "claimed" && !free(db, h.attemptId) ? START_LEASE : LEASE);
    // No event: one a minute per held slot would grow the log without bound, and the lease is on the task.
    db.run("UPDATE tasks SET lease_expires_at = ?, updated_at = ? WHERE id = ?", [until, at, h.taskId]);
    return lease(db, at, h.taskId);
  });
}

// An orphan's holder is back before the requeue: blocked again while its question is still open, else working.
function revive(db: Database, at: number, actor: number, t: Task) {
  const asking = db.query("SELECT 1 FROM asks WHERE task_id = ? AND attempt_id = ? AND kind = 'question' AND state = 'open'").get(t.id, t.attempt_id) !== null;
  t.state = asking ? "blocked" : "working";
  db.run("UPDATE tasks SET state = ?, block_cause = ?, updated_at = ? WHERE id = ?", [t.state, asking ? "awaiting_human" : null, at, t.id]);
  event(db, at, actor, "task.revived", t.id, { attempt_id: t.attempt_id, fence: t.fence, state: t.state });
}

export function lease(db: Database, at: number, taskId: number) {
  const t = must(db, taskId);
  return { lease_expires_at: t.lease_expires_at!, requeue_ms: t.lease_expires_at! - at + grace(db, t), state: t.state };
}

/** No state change shortens it: an answer puts a question asked while `claimed` back `working`. */
function grace(db: Database, t: Task) {
  const a = db.query<{ session: number; free: number }, [number | null]>(`SELECT session, ${FREE("?1")} AS free FROM attempts WHERE id = ?1`).get(t.attempt_id);
  return a?.session || (!a?.free && t.state === "claimed") ? 0 : ORPHAN_GRACE;
}

// `Cursor`'s `head` and `wait` in feedback.ts; without a head, both go and the gate takes the first one it sees.
const expectHead = (db: Database, taskId: number, head?: string) =>
  db.run("UPDATE tasks SET feedback_cursor = json_patch(ifnull(feedback_cursor, '{\"seenAt\":0,\"rounds\":0}'), ?) WHERE id = ?", [JSON.stringify(head ? { head, wait: 0 } : { head: null, wait: null }), taskId]);

/** `branch` is the PR head the gate accepts besides `agent/<ticket>`; only the hub's own PR linking sets it. `comments` is the hub event id of the newest ticket comment its session was given; a later one is PR feedback. `head` is the commit its session last pushed to the PR branch. */
export function report(db: Database, at: number, actor: number, h: Hold & { outcome: string; pr?: string; merge?: string; branch?: string; comments?: number; head?: string }) {
  if (h.pr) h = { ...h, pr: forgeOf().prKey(h.pr) };
  if (!Object.hasOwn(OUTCOMES, h.outcome)) throw new HubError("bad_outcome", 400, `outcome ${JSON.stringify(h.outcome)} is not one of ${Object.keys(OUTCOMES).join(", ")}`);
  const ends = OUTCOMES[h.outcome as keyof typeof OUTCOMES];
  tx(db, () => {
    const s = standing(db, at, actor, h);
    if (h.outcome === "in_review" && s.as === "review" && s.of === "work" && s.mine) {
      const pr = s.pr();
      if (h.pr && h.pr !== pr) throw new HubError("pr_changed", 409, `T-${h.taskId} is in review on ${pr}, not ${h.pr}`);
      // Keeps the branch the hub linked, which the gate reads from the latest report, and the head.
      const { branch, head: was } = lastReview(db, h.taskId, h.attemptId)!;
      const head = h.head ?? was;
      if (head && head !== was) expectHead(db, h.taskId, head);
      return event(db, at, actor, "task.in_review", h.taskId, { attempt_id: h.attemptId, fence: h.fence, pr, ...(branch && { branch }), ...(h.merge !== undefined && { merge: h.merge }), ...(h.comments !== undefined && { comments: h.comments }), ...(head && { head }) });
    }
    const t = accepted(s, actor, h, s.as === "holder" && s.live);
    if (h.outcome === "in_review" && t.kind === PLANNER) throw new HubError("plan_expected", 409, `T-${h.taskId} is a planner: it reports its plan, not a PR`);
    if (h.outcome === "in_review" && t.kind === INTAKE_KIND) throw new HubError("result_expected", 409, `T-${h.taskId} is an intake run: it reports its result, not a PR`);
    if (h.outcome === "in_review" && !h.pr) throw new HubError("pr_required", 400, `T-${h.taskId} goes to review only with its PR`);
    const roundPr = t.feedback === null ? undefined : lastReview(db, h.taskId)?.pr;
    if (h.outcome === "in_review" && roundPr && h.pr !== roundPr) throw new HubError("pr_changed", 409, `T-${h.taskId}'s feedback round is on ${roundPr}, not ${h.pr}`);
    if (t.state === "blocked" && h.outcome === "working") throw new HubError("awaiting_human", 409, `T-${h.taskId} waits for its owner's answer`);
    if (h.outcome === "failed" && !free(db, h.attemptId)) return void requeue(db, at, actor, t, "failed");
    if (h.pr) addRef(db, at, h.taskId, { system: "pr", externalId: h.pr, kind: "pr", url: h.pr }, "link");
    db.run(`UPDATE tasks SET state = ?, block_cause = NULL, updated_at = ?${ends ? ", lease_expires_at = NULL" : h.outcome === "working" ? `, lease_expires_at = ${at + LEASE}` : ""}${h.outcome === "failed" ? ", merging = NULL" : ""}${h.outcome === "in_review" ? ", feedback = NULL" : ""} WHERE id = ?`, [h.outcome, at, h.taskId]);
    if (h.outcome === "in_review") expectHead(db, h.taskId, h.head);
    if (ends) endAttempt(db, at, h.attemptId, ends);
    event(db, at, actor, `task.${h.outcome}`, h.taskId, { attempt_id: h.attemptId, fence: h.fence, pr: h.pr ?? null, ...(h.merge !== undefined && { merge: h.merge }), ...(h.branch !== undefined && { branch: h.branch }), ...(h.comments !== undefined && { comments: h.comments }), ...(h.head !== undefined && { head: h.head }) });
    if (h.outcome === "failed") freeAreas(db, at, h.taskId);
  });
}

export const pinBlocked = (db: Database, taskId: number, attemptId: number) =>
  db.query("SELECT 1 FROM tasks WHERE id = ?1 AND state = 'blocked' AND attempt_id = ?2 AND block_cause = 'pr_unmergeable'").get(taskId, attemptId) !== null;

export const unmergeable = (state: string, draft: boolean, onBase: boolean) => (state === "closed" ? "closed unmerged" : !onBase ? (state === "merged" ? "merged into another base" : "retargeted off the merge base") : state === "open" && draft ? "converted to draft" : undefined);

/** Matches the block reason of a PR merged into another base, which nothing done to that PR lifts. */
export const MERGED_OFF = /^merged into /;

export function pinned(db: Database, at: number, taskId: number, pr: string, why?: string, attemptId?: number) {
  return tx(db, () => {
    const t = must(db, taskId);
    if (attemptId !== undefined && t.attempt_id !== attemptId) return false;
    if (why && REVIEWING.includes(t.state)) {
      const blocked = { attempt_id: t.attempt_id, fence: t.fence, cause: "pr_unmergeable", pr, why };
      db.run("UPDATE tasks SET state = 'blocked', block_cause = 'pr_unmergeable', updated_at = ? WHERE id = ?", [at, taskId]);
      event(db, at, null, "task.blocked", taskId, { by: "hub", ...blocked });
      alert(db, at, t.claimed_by, taskId, "pr_unmergeable", { ...blocked, session: sessionAttempt(db, t.attempt_id) }, `T-${taskId}@${t.attempt_id}${MERGED_OFF.test(why) ? ":merged" : ""}`);
      return true;
    }
    if (why || t.attempt_id === null || !pinBlocked(db, taskId, t.attempt_id)) return false;
    db.run("UPDATE tasks SET state = 'in_review', block_cause = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
    event(db, at, null, "task.unblocked", taskId, { by: "hub", pr, state: "in_review" });
    return true;
  });
}

/** A worker gives back only a claim it never started, which then counts as no attempt; a developer session's or a human's goes back from any held state. */
export function release(db: Database, at: number, actor: number, h: Hold & { reason: string; diskFull?: boolean }, uncounted: Uncounted = false) {
  tx(db, () => {
    const t = held(db, at, actor, h);
    if (!free(db, h.attemptId)) {
      if (t.state !== "claimed") throw new HubError("not_releasable", 409, `T-${h.taskId} is ${t.state}: a worker gives back only a claim it never started; report or exit it instead`);
      return givenBack(db, at, actor, t, h.reason, uncounted, h.diskFull);
    }
    db.run("UPDATE tasks SET state = 'open', block_cause = NULL, claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, h.taskId]);
    endAttempt(db, at, h.attemptId, "released");
    event(db, at, actor, "task.released", h.taskId, { attempt_id: h.attemptId, fence: h.fence, reason: h.reason });
    freeAreas(db, at, h.taskId);
  });
}

/** On a task canceled under that attempt it acks the stop (`task.stopped`). */
export function exited(db: Database, at: number, actor: number, h: Hold, note?: string, outage = false, exit?: Exit, diskFull = false) {
  tx(db, () => {
    const s = standing(db, at, actor, h);
    const once = `T-${h.taskId}@${h.attemptId}`;
    if (s.as === "canceled" && s.mine) {
      if (!told(db, "task.stopped", once)) event(db, at, actor, "task.stopped", h.taskId, { attempt_id: h.attemptId, fence: h.fence }, once);
      return;
    }
    // An expired lease still counts here: this is the proof of exit the sweep waits for.
    const t = accepted(s, actor, h, s.as === "holder" || s.as === "orphan");
    if (s.as === "orphan" && s.ended) return;
    const known = exit !== undefined || diskFull;
    const said = { ...exit, ...(known && { runner: nameOf(db, actor) }), ...(diskFull && { disk_full: true }), ...(note && { note }) };
    const dead = { attempt_id: t.attempt_id, fence: t.fence, ...said };
    if (exit?.cause === "model") {
      endAttempt(db, at, t.attempt_id, "agent_model");
      block(db, at, actor, t, "agent_model", "agent_model");
      return alert(db, at, actor, t.id, "session_dead", dead, once);
    }
    if (!exit && t.state === "claimed" && !free(db, h.attemptId)) return givenBack(db, at, actor, t, "never started", outage && "login_outage", diskFull);
    const reason: Fault = exit ? (`agent_${exit.cause}` as CauseEnd) : stalled(db, t) ? "stalled" : "session_dead";
    if (requeue(db, at, actor, t, reason, said)) alert(db, at, actor, t.id, "session_dead", dead, once);
  });
}

export function cancel(db: Database, at: number, actor: number, taskId: number, byHub = false) {
  tx(db, () => {
    if (!byHub) mustHuman(db, actor, "cancel");
    const t = must(db, taskId);
    if (CLOSED.includes(t.state)) throw new HubError("task_closed", 409, `T-${taskId} is already ${t.state}`);
    db.run("UPDATE tasks SET state = 'canceled', block_cause = NULL, lease_expires_at = NULL, merging = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
    endAttempt(db, at, t.attempt_id, "canceled");
    event(db, at, actor, "task.canceled", taskId, { attempt_id: t.attempt_id, fence: t.fence });
    freeAreas(db, at, taskId);
  });
}

export function reopen(db: Database, at: number, actor: number, taskId: number) {
  tx(db, () => {
    mustHuman(db, actor, "reopen");
    const t = must(db, taskId);
    if (t.state !== "blocked") throw new HubError("not_blocked", 409, `T-${taskId} is ${t.state}, not blocked`);
    db.run("UPDATE tasks SET state = 'open', block_cause = NULL, claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
    endAttempt(db, at, t.attempt_id, "released");
    event(db, at, actor, "task.reopened", taskId, { by: "owner" });
    freeAreas(db, at, taskId);
  });
}

/** The merge may still land. */
export function notMerging(db: Database, taskId: number) {
  if (db.query("SELECT 1 FROM tasks WHERE id = ? AND merging IS NOT NULL").get(taskId)) throw new HubError("merging", 409, `T-${taskId} has a merge sent for its open PR; close the PR to stop it`);
}

/** Read fresh for the gate's last check before a merge. */
export const paused = (db: Database, taskId: number) => db.query("SELECT 1 FROM tasks WHERE id = ? AND paused").get(taskId) !== null;

export function pause(db: Database, at: number, actor: number | null, taskId: number, on: boolean, payload?: object) {
  if (db.run("UPDATE tasks SET paused = ?1, updated_at = ?2 WHERE id = ?3 AND paused <> ?1", [+on, at, taskId]).changes === 0) return false;
  event(db, at, actor, on ? "task.parked" : "task.unparked", taskId, payload);
  return true;
}

/** A task with a ticket is parked on that ticket instead. */
export function park(db: Database, at: number, actor: number, taskId: number) {
  tx(db, () => {
    mustHuman(db, actor, "park");
    const t = must(db, taskId);
    if (CLOSED.includes(t.state)) throw new HubError("task_closed", 409, `T-${taskId} is already ${t.state}`);
    if (db.query("SELECT 1 FROM external_refs WHERE task_id = ? AND kind = 'ticket'").get(taskId)) throw new HubError("has_tracker", 409, `T-${taskId} has a tracker ticket; park it there`);
    notMerging(db, taskId);
    pause(db, at, actor, taskId, true, { by: "owner" });
  });
}

export function unpark(db: Database, at: number, actor: number, taskId: number) {
  tx(db, () => {
    mustHuman(db, actor, "unpark");
    must(db, taskId);
    pause(db, at, actor, taskId, false);
  });
}

export const LAST_STOP = "SELECT actor_id, json_extract(data, '$.by') AS by FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind IN ('task.canceled', 'task.blocked') ORDER BY id DESC LIMIT 1";

/** The gate resolves a closed ticket's task that is in review or blocked on its PR, so `closed` leaves those alone. */
export function follow(db: Database, at: number, actor: number, taskId: number, seen: "closed" | "taken" | "open" | "ready") {
  return tx(db, () => {
    const t = must(db, taskId);
    const last = db.query<{ actor_id: number | null; by: string | null }, [number]>(LAST_STOP).get(taskId);
    // The gate cancels for the tracker (actor null) a task in review whose ticket closed unmerged.
    const ours = (t.state === "canceled" || t.state === "blocked") && (last?.actor_id === actor || (last?.actor_id === null && last.by === "tracker"));
    // A review blocked on its PR is the gate's once that PR merges or can again; a round's ticket closing is the gate's drop.
    const gated = (REVIEWING.includes(t.state) && !(t.kind === PLANNER && t.state === "in_review")) || (t.feedback !== null && !CLOSED.includes(t.state)) || (t.attempt_id !== null && pinBlocked(db, taskId, t.attempt_id));
    const to =
      seen === "closed" ? (CLOSED.includes(t.state) || gated ? undefined : "canceled")
      : seen === "taken" ? (WORKABLE.includes(t.state) || awaiting(db, t) || (ours && t.state === "canceled") ? "blocked" : undefined)
      : seen === "open" ? (t.state === "open" && t.attempt_id === null && t.created_by === actor ? "blocked" : undefined)
      : ours ? "open" : undefined;
    if (!to) return false;
    db.run("UPDATE tasks SET state = ?1, block_cause = iif(?1 = 'blocked', 'tracker', NULL), claimed_by = iif(?1 = 'canceled', claimed_by, NULL), lease_expires_at = NULL, merging = iif(?1 = 'canceled', NULL, merging), updated_at = ?2 WHERE id = ?3", [to, at, taskId]);
    endAttempt(db, at, t.attempt_id, to === "canceled" ? "canceled" : "released");
    event(db, at, actor, to === "open" ? "task.reopened" : `task.${to}`, taskId, { by: "tracker", seen, attempt_id: t.attempt_id, fence: t.fence });
    freeAreas(db, at, taskId);
    return true;
  });
}

export const heartbeat = (db: Database, at: number, actor: number) => void db.run("UPDATE identities SET last_seen_at = ?1 WHERE id = ?2 AND ifnull(last_seen_at, 0) < ?1", [at, actor]);

// By event order, not clock.
export const stalled = (db: Database, t: Task) =>
  db.query("SELECT 1 FROM events e JOIN attempts a ON a.id = ?1 WHERE e.kind = 'stall' AND e.subject_type = 'run' AND e.subject_id = a.task_id AND e.actor_id = a.agent_id AND e.id > (SELECT max(c.id) FROM events c WHERE c.kind = 'task.claimed' AND c.subject_type = 'task' AND c.subject_id = a.task_id AND json_extract(c.data, '$.attempt_id') = a.id)").get(t.attempt_id) !== null;

/** A claim under another token (a replaced pod's), and an intake run, whose command may outlive its runner, keep their deadline. */
export function startup(db: Database, at: number, actor: number, holds: Hold[], tokenId: number | null = null, outage = false) {
  return tx(db, () => {
    const listed = new Set(holds.map((h) => `${h.taskId}:${h.attemptId}:${h.fence}`));
    const mine = db.query<Task, [number]>(`SELECT * FROM tasks WHERE claimed_by = ? AND (state IN ${inSet(HOLDING)} OR ${AWAITING} OR state = 'orphaned') AND NOT ${FREE("tasks.attempt_id")} ORDER BY id`).all(actor);
    const moved = mine.filter((t) => t.kind !== INTAKE_KIND && !listed.has(`${t.id}:${t.attempt_id}:${t.fence}`) && db.query("SELECT 1 FROM attempts WHERE id = ? AND token_id IS ?").get(t.attempt_id, tokenId));
    for (const t of moved) t.state === "claimed" ? givenBack(db, at, actor, t, "not held at runner startup", outage && "login_outage") : requeue(db, at, actor, t, "session_dead");
    return moved.map((t) => t.id);
  });
}

const orphan = (db: Database, at: number, t: Task) => {
  db.run("UPDATE tasks SET state = 'orphaned', block_cause = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
  event(db, at, null, "task.orphaned", t.id, { attempt_id: t.attempt_id, fence: t.fence });
  return t.id;
};

// The claim's heartbeat is its own token's last use, so another token of the identity (a replacement pod's) never holds it;
// an intake run's grace counts from its lease alone, since its restarted runner keeps the token busy and its commands end within the grace.
// A use further ahead than a lease was stamped by a clock since set back, and counts for nothing.
const due = (db: Database, at: number) =>
  db
    .query<Task, [number, number, string, number]>(
      "SELECT t.* FROM tasks t JOIN attempts a ON a.id = t.attempt_id WHERE t.state = 'orphaned' AND ?1 >= max(t.lease_expires_at, CASE WHEN t.kind = ?3 THEN 0 ELSE ifnull((SELECT last_used_at FROM tokens WHERE id = a.token_id AND last_used_at <= ?1 + ?4), 0) END) + ?2",
    )
    .all(at, ORPHAN_GRACE, INTAKE_KIND, LEASE);

/** Their requeue deadline stays. */
export function fence(db: Database, at: number, holder: number) {
  return tx(db, () => db.query<Task, [number]>(`SELECT * FROM tasks WHERE claimed_by = ? AND (state IN ${inSet(HOLDING)} OR ${AWAITING})`).all(holder).filter((t) => grace(db, t)).map((t) => orphan(db, at, t)));
}

export function sweep(db: Database, at: number) {
  return tx(db, () => {
    const reopened: number[] = [];
    const requeued: number[] = [];
    const blocked: number[] = [];
    const orphaned: number[] = [];
    for (const t of db.query<Task & { owner: number }, [number]>(`SELECT tasks.*, (SELECT ifnull(owner_id, id) FROM identities WHERE id = claimed_by) AS owner FROM tasks WHERE (state IN ${inSet(HOLDING)} OR ${AWAITING}) AND lease_expires_at <= ?1`).all(at)) {
      if (grace(db, t)) orphaned.push(orphan(db, at, t));
      else if (sessionAttempt(db, t.attempt_id)) {
        db.run("UPDATE tasks SET state = 'open', block_cause = NULL, claimed_by = NULL, lease_expires_at = NULL, reserved_for = ?, updated_at = ? WHERE id = ?", [t.reserved_for ?? t.owner, at, t.id]);
        endAttempt(db, at, t.attempt_id, "lease_lost");
        event(db, at, null, "task.orphaned", t.id, { attempt_id: t.attempt_id, fence: t.fence, reopened: true });
        if (t.reserved_for === null) event(db, at, null, "task.reserved", t.id, { reserved_for: t.owner });
        freeAreas(db, at, t.id);
        reopened.push(t.id);
      } else (requeue(db, at, null, t, "never_started") ? requeued : blocked).push(t.id);
    }
    for (const t of due(db, at)) (requeue(db, at, null, t, "lease_lost") ? requeued : blocked).push(t.id);
    db.run(DROP_SESSION_TOKENS, [at - REVOKED_SESSION_KEEP]);
    db.run(`UPDATE asks SET state = 'dismissed', answered_at = ? WHERE kind = 'hold' AND state = 'open' AND to_owner_id IN (SELECT id FROM identities WHERE kind = 'human') AND EXISTS (SELECT 1 FROM tasks WHERE id = asks.task_id AND state IN ${inSet(CLOSED)})`, [at]);
    return { orphaned, requeued: [...reopened, ...requeued], blocked };
  });
}
