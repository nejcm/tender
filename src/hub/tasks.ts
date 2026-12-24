import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import { type Area, conflicts, fixed, freeAreas, holdArea, observedBy, overlapping } from "./areas";
import { HubError } from "./auth";
import { type AuthState, CLOSED, COMMENTS_PAGE, type FailureCause, INTAKE_KIND, LAUNCH_MARGIN, PLANNER, START_LEASE, STATES, type State } from "../protocol";

export const LEASE = 5 * 60_000;
// How long an orphaned claim waits for its holder past its lapsed lease before the sweep requeues it.
export const ORPHAN_GRACE = 2 * LEASE;
/** Requeues per fault class since the owner last reopened the task; the next end of that class blocks it. */
export const RETRIES = { infra: 3, agent: 1, provider: 5 } as const;
/** Give-backs in a row (since a runner last reported the task `working` or its owner reopened it) that block it. */
export const MAX_GIVEN_BACK = 10;
/** Such a run blocks only once it falls in as many clock-aligned 10-minute spans as this holds (6, so just over 40 minutes from first to last at the least), so a runner's passing fault (a forge outage, a failed clone) blocks nothing healthy. */
export const GIVEN_BACK_SPAN = 60 * 60_000;
/** The end reasons that requeue a task, by who is at fault; the hub counts an unknown cause as infrastructure. */
const FAULTS = { never_started: "infra", session_dead: "infra", lease_lost: "infra", agent_auth: "infra", failed: "agent", stalled: "agent", timed_out: "agent", agent_context: "agent", agent_refused: "agent", agent_quota: "provider", agent_rate_limit: "provider", agent_network: "provider" } as const;
type Fault = keyof typeof FAULTS;
type CauseEnd = `agent_${Exclude<FailureCause, "model">}`;
/** A runner's reading of why its session stopped: `until` (ms) when its pause of that agent ends; `agent` and `model` only name them in the owner's comment. */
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
  requeue_ok: number;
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
  /** When the hub last tried to read its ticket's blockers. */
  blocked_at: number | null;
  /** The PR feedback of the round its next claim works on; cleared by the round's PR report. */
  feedback: string | null;
  /** JSON: how far the gate has read the PR's feedback, and how many rounds it opened. */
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
const WORKABLE: State[] = ["open", ...HOLDING, "orphaned"];
export const OUTCOMES = { working: null, in_review: "completed", failed: "failed" } as const;

export const inSet = (states: readonly State[]) => `(${states.map((s) => `'${s}'`).join(", ")})`;
/** SQL: the task is open or requeued, the TS `claimable`. */
export const CLAIMABLE = "(state = 'open' OR (state = 'orphaned' AND requeue_ok))";
/** SQL: every task the task `id` (a column or parameter) needs is closed. */
export const NEEDS_MET = (id: string) => `NOT EXISTS (SELECT 1 FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = ${id} AND d.state NOT IN ${inSet(CLOSED)})`;
export const claimable = (t: Task) => t.state === "open" || (t.state === "orphaned" && t.requeue_ok === 1);
const get = (db: Database, id: number) => db.query<Task, [number]>("SELECT * FROM tasks WHERE id = ?").get(id) ?? undefined;
const exactRef = (db: Database, system: string, externalId: string) => db.query<{ task_id: number }, [string, string]>("SELECT task_id FROM external_refs WHERE system = ? AND external_id = ?").get(system, externalId)?.task_id;
/** The task with a `pr` ref to `url` in any spelling, since refs are stored as `prKey`s. */
export const prOwner = (db: Database, url: string) => exactRef(db, "pr", forgeOf().prKey(url));
const refTask = (db: Database, system: string, externalId: string) => (system === "pr" ? prOwner(db, externalId) : exactRef(db, system, externalId));
const event = (db: Database, at: number, actor: number | null, kind: string, task: number, payload?: object, once?: string) => append(db, { at, actorId: actor, kind, subjectType: "task", subjectId: task, payload, once });
/** SQL: revokes at `?1` the live session tokens of attempt `?2`. */
export const REVOKE_SESSION_TOKENS = "UPDATE tokens SET revoked_at = ?1 WHERE attempt_id = ?2 AND revoked_at IS NULL";
/** How long `sweep` keeps a revoked session token, which answers `token_revoked` meanwhile and `token_invalid` once gone. */
export const REVOKED_SESSION_KEEP = 86_400_000;
/** SQL: deletes the session tokens revoked before `?1`. */
export const DROP_SESSION_TOKENS = "DELETE FROM tokens WHERE attempt_id IS NOT NULL AND revoked_at < ?1";
/** SQL: dismisses attempt `?1`'s open question. */
export const DISMISS_QUESTIONS = "UPDATE asks SET state = 'dismissed' WHERE task_id = (SELECT task_id FROM attempts WHERE id = ?1) AND attempt_id = ?1 AND kind = 'question' AND state = 'open'";
export const sessionAttempt = (db: Database, id: number | null) => db.query("SELECT 1 FROM attempts WHERE id = ? AND session = 1").get(id) !== null;
export function endAttempt(db: Database, at: number, attemptId: number | null, reason: string) {
  db.run("UPDATE attempts SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL", [at, reason, attemptId]);
  db.run(REVOKE_SESSION_TOKENS, [at, attemptId]);
  db.run(DISMISS_QUESTIONS, [attemptId]);
}
// Blocked on its holder's open question to the owner: the claim and its lease still hold.
export const AWAITING = "state = 'blocked' AND EXISTS (SELECT 1 FROM asks a WHERE a.task_id = tasks.id AND a.attempt_id = tasks.attempt_id AND a.kind = 'question' AND a.state = 'open')";
/** Whether the task is `blocked: awaiting_human`. */
export const awaiting = (db: Database, t: Task) => t.state === "blocked" && db.query(`SELECT 1 FROM tasks WHERE id = ? AND ${AWAITING}`).get(t.id) !== null;

/** The share of their words (Jaccard) at or above which two titles in overlapping areas make a new task a possible duplicate. */
export const DUPLICATE_TITLE = 0.6;

// A title has no length limit, so only its start is compared.
const TITLE_CHARS = 1000;
const words = (title: string) => new Set(title.slice(0, TITLE_CHARS).toLowerCase().match(/[\p{L}\p{N}]+/gu));
function similar(x: Set<string>, y: Set<string>) {
  const common = [...x].filter((w) => y.has(w)).length;
  return common / (x.size + y.size - common || 1);
}

/** Each open task's proposed paths and held declared area in the repo, read once for all the children of a plan; a planner's own children are not each other's or its. */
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

// The tasks of `open` with a similar title and an area overlapping `paths`.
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

/** Refuses a ref whose id is reserved for hub tasks. */
export const checkRef = (r: Ref) => {
  if (reservedId(r.system, r.externalId)) throw new HubError("bad_request", 400, `a ref cannot be ${r.system}:${r.externalId}: T-<n> names a hub task`);
  return r;
};

/** The one refusal of a ticket or PR not known to be `repo`'s, the same whether or not another repo's task has it. */
export const foreignRef = (r: Ref, repo: string) => new HubError("scope_denied", 403, `${r.system}:${r.externalId} is not known to be in ${repo}`);

/** Whether `r` is a PR of another repo than `repo`. */
export const otherRepoPr = (r: Ref, repo: string) => {
  const pr = r.system === "pr" ? forgeOf().parsePr(forgeOf().prKey(r.externalId)) : undefined;
  return !!pr && !forgeOf().sameRepo(pr.repo, repo);
};

function addRef(db: Database, at: number, task: number, r: Ref, role: "origin" | "link") {
  checkRef(r);
  if (r.system === "pr" && get(db, task)?.kind === INTAKE_KIND) throw new HubError("result_expected", 409, `T-${task} is an intake run: it reports its result, not a PR`);
  if (r.system === "pr") {
    const key = forgeOf().prKey(r.externalId);
    const repo = db.query<{ slug: string }, [number]>("SELECT r.slug FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = ?").get(task)!.slug;
    if (otherRepoPr(r, repo)) throw foreignRef(r, repo);
    r = { ...r, externalId: key, url: r.url && forgeOf().prKey(r.url) };
  }
  const owner = refTask(db, r.system, r.externalId);
  if (owner === task) return false;
  if (owner !== undefined) throw new HubError("ref_taken", 409, `${r.system}:${r.externalId} already links T-${owner}`);
  db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [task, r.system, r.kind ?? "other", r.externalId, r.url ?? null, role, at]);
  return true;
}

/** What attempt `h` is to its task at `at`; `mine` is whether `actor` holds the claim. */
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
  if (task.state === "orphaned") return { ...base, as: "orphan", ended: task.requeue_ok === 1 };
  if (task.state === "canceled") return { ...base, as: "canceled" };
  if (!REVIEWING.includes(task.state)) return { ...base, as: "stale" };
  if (task.kind === PLANNER) return { ...base, as: "review", of: "plan" };
  return { ...base, as: "review", of: "work", pr: () => reportedPr(db, h) };
}

/** SQL: task `?1`'s latest `task.in_review` report, of attempt `?2` unless it is NULL. */
export const LAST_REVIEW = "SELECT json_extract(data, '$.pr') AS pr, json_extract(data, '$.branch') AS branch FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND kind = 'task.in_review' AND (?2 IS NULL OR json_extract(data, '$.attempt_id') = ?2) ORDER BY id DESC LIMIT 1";
const lastReview = (db: Database, taskId: number, attemptId: number | null = null) => db.query<{ pr: string | null; branch: string | null }, [number, number | null]>(LAST_REVIEW).get(taskId, attemptId);

/** The PR attempt `h` last reported `in_review` with, if any. */
export const reportedPr = (db: Database, h: Hold) => lastReview(db, h.taskId, h.attemptId)?.pr ?? null;

/** The task when `ok`; else the refusal for a stale attempt (409) or another holder (403). */
export function accepted(s: Standing, actor: number, h: Hold, ok: boolean) {
  if (!ok) throw new HubError("fence_stale", 409, `attempt ${h.attemptId} with fence ${h.fence} no longer holds T-${h.taskId}`);
  if (!s.mine) throw new HubError("forbidden", 403, `identity ${actor} does not hold T-${h.taskId}`);
  return s.task;
}

/** The task while attempt `h` of `actor` holds it under a live lease. */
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

/** Appends `alert.<cause>` about the task (none: about `who` itself) for the owner of `who` (or `who` itself, with no owner), once per `once` key; a task with no ticket binds `thread`, its current attempt's reported PR, if any. */
export function alert(db: Database, at: number, who: number | null, taskId: number | null, cause: string, payload: object, once: string) {
  const owner = db.query<{ id: number }, [number | null]>("SELECT ifnull(owner_id, id) AS id FROM identities WHERE id = ?").get(who)?.id;
  const kind = `alert.${cause}`;
  if (owner === undefined || told(db, kind, once)) return;
  const on = taskId === null ? null : thread(db, taskId);
  append(db, { at, actorId: null, kind, subjectType: "identity", subjectId: owner, payload: { ...(taskId !== null && { task: `T-${taskId}` }), ...payload, ...(on && { thread: { pr: on.pr, ...(on.branch !== null && { branch: on.branch }) } }) }, once });
}

const EXPIRY_ALERT_DAYS = [3, 14];
export const MAX_AUTH_AGENTS = 8;

/** Updates runner `actor`'s agent credential states, keeping those a report leaves out; its owner is alerted once when an agent turns broken, and once per known expiry from each of `EXPIRY_ALERT_DAYS` before it. */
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
function block(db: Database, at: number, actor: number | null, t: Task, cause: string, reason: string) {
  const blocked = { attempt_id: t.attempt_id, fence: t.fence, cause, end_reason: reason };
  const end = t.kind === INTAKE_KIND ? "failed" : "blocked";
  db.run("UPDATE tasks SET state = ?, requeue_ok = 0, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [end, at, t.id]);
  event(db, at, actor, `task.${end}`, t.id, { by: "hub", ...blocked });
  freeAreas(db, at, t.id);
  return blocked;
}

function exhausted(db: Database, at: number, actor: number | null, t: Task, reason: string, last: object = {}) {
  alert(db, at, t.claimed_by, t.id, "retries_exhausted", { ...last, ...block(db, at, actor, t, "retries_exhausted", reason) }, `T-${t.id}@${t.attempt_id}`);
}

/** Ends the held attempt for `reason` and requeues the task; false when `reason`'s fault class has no retry left: the task is blocked (an intake task fails) and the holder's owner alerted, with `last`, what the ending exit said, in the alert. */
export function requeue(db: Database, at: number, actor: number | null, t: Task, reason: Fault, last: object = {}) {
  endAttempt(db, at, t.attempt_id, reason);
  const fault = FAULTS[reason];
  if (since(db, t.id, "task.requeued", "fault", fault).n >= RETRIES[fault]) return exhausted(db, at, actor, t, reason, last), false;
  db.run("UPDATE tasks SET state = 'orphaned', requeue_ok = 1, updated_at = ? WHERE id = ?", [at, t.id]);
  event(db, at, actor, "task.requeued", t.id, { attempt_id: t.attempt_id, fence: t.fence, cause: reason, fault });
  freeAreas(db, at, t.id);
  return true;
}

// A runner's claim that never started goes back open as no attempt, blocking at MAX_GIVEN_BACK in a row spread over GIVEN_BACK_SPAN's 10-minute spans.
function givenBack(db: Database, at: number, actor: number, t: Task, reason: string, uncounted: Uncounted = false) {
  db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
  endAttempt(db, at, t.attempt_id, "given_back");
  // One given back during an outage of a login the hub holds, or while its runner paused the agent, is not counted, so neither blocks a task.
  event(db, at, actor, "task.released", t.id, { attempt_id: t.attempt_id, fence: t.fence, reason, given_back: uncounted || true });
  freeAreas(db, at, t.id);
  if (uncounted) return;
  const run = since(db, t.id, "task.released", "given_back", 1, "task.working");
  if (run.n >= MAX_GIVEN_BACK && run.spread >= GIVEN_BACK_SPAN / 600_000) exhausted(db, at, actor, { ...t, claimed_by: actor }, "given_back");
}

/** The task behind `T-<n>` (also `tender:T-<n>`) or `<system>:<external id>`, e.g. `github:acme/web#12`. */
export function findTask(db: Database, ref: string) {
  const n = /^(?:tender:)?T-(\d+)$/.exec(ref)?.[1];
  const colon = ref.indexOf(":");
  const id = n ? Number(n) : colon > 0 ? refTask(db, ref.slice(0, colon), ref.slice(colon + 1)) : undefined;
  return id === undefined ? undefined : get(db, id);
}

/** Refuses a proposal with a blank repo or title. */
export const checkProposal = (p: Pick<Proposal, "repo" | "title">) => {
  if (!p.repo.trim() || !p.title.trim()) throw new HubError("bad_task", 400, "a task needs a repo and a title");
};

/** SQL for the newest task id this store, or a readable store `hub restore` replaced, handed out; `propose` numbers past it. */
export const TASK_HEAD = "max(ifnull((SELECT max(id) FROM tasks), 0), ifnull((SELECT max(json_extract(data, '$.tasks')) FROM events WHERE kind = 'hub.restored'), 0))";

/** The only way to create a task: an exact external ref, then the repo's dedupe key, returns the existing task instead; a ref hit in the same repo gains the dedupe key if it has none. A new task with `paths` that look like an open task's (see `DUPLICATE_TITLE`) starts `blocked` as a `possible_duplicate` of each; `open` spares the read of `openAreas`. */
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
    const id = Number(
      db.run(`INSERT INTO tasks (id, repo_id, title, body, kind, state, parent_id, dedupe_key, reserved_for, created_by, created_at, updated_at, paths, labels, priority) VALUES (${TASK_HEAD} + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [repo, p.title, p.body ?? "", p.kind ?? "task", p.untilReady || like.length ? "blocked" : "open", p.parentId ?? null, p.dedupeKey ?? null, p.reservedFor ?? null, actor, at, at, p.paths?.length ? JSON.stringify(p.paths) : null, JSON.stringify(p.labels ?? []), p.priority ?? null]).lastInsertRowid,
    );
    for (const r of p.refs ?? []) addRef(db, at, id, r, "origin");
    for (const n of p.needs ?? []) db.run("INSERT OR IGNORE INTO task_needs VALUES (?, ?)", [id, n]);
    event(db, at, actor, "task.created", id, { repo: p.repo, title: p.title, dedupe_key: p.dedupeKey ?? null, refs: p.refs ?? [], needs: p.needs ?? [], reserved_for: p.reservedFor ?? null, ...(p.parentId !== undefined && { parent: `T-${p.parentId}` }) });
    if (p.untilReady) event(db, at, actor, "task.blocked", id, { by: "tracker", seen: "open" });
    if (like.length) event(db, at, actor, "task.blocked", id, { by: "hub", cause: "possible_duplicate", duplicate_of: like });
    return { task: get(db, id)!, result: like.length ? ("possible_duplicate" as const) : ("created" as const), duplicateOf: like };
  });
}

/** Links a foreign id to a task; one foreign id links at most one task. */
export function linkRef(db: Database, at: number, actor: number, taskId: number, r: Ref) {
  tx(db, () => {
    must(db, taskId);
    if (addRef(db, at, taskId, r, "link")) event(db, at, actor, "task.ref_linked", taskId, { system: r.system, external_id: r.externalId });
  });
}

/** Claims an open or requeued task with a new attempt and the next fence, refused while it is paused, another claim holds it or a needed task is still open (one failed or canceled alerts the owner instead); a reserved task only its human or that human's `reservedOnly` (interactive) agents may claim, and those claim nothing else. An exclusive `area` that overlaps another task's is refused with `scope_conflict`, which leaves the task `blocked` until that area is released; one that overlaps a session's observed changes is refused and stays open, unless the task is reserved. An unreserved task is also refused by its repo's `pace`, `backpressure` (only for a kind that goes to review) or `staggered`, and stays open. An intake run needs `intake`, the opt-in only `claimNext` passes. With `fromOwner` (`runner.accept.from: "owner"`), a worker is refused a task not by its owner (`authorOf`) with `not_owner`. A `session` claim is a developer's session's, not a worker's (see `sweep`). With `reserve`, or for a `reservedOnly` session claim, an unreserved task is also reserved for the caller's owner, only if the claim is granted. */
export function claim(db: Database, at: number, actor: number, taskId: number, reservedOnly = false, area?: Area, pace: Pace = {}, session = false, reserve = false, ticketHold?: (t: Task) => HubError | undefined, tokenId: number | null = null, intake = false, fromOwner = false) {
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
        `UPDATE tasks SET state = 'claimed', claimed_by = ?1, fence = fence + 1, lease_expires_at = ?2, requeue_ok = 0, updated_at = ?3 WHERE id = ?4 AND ${CLAIMABLE} AND NOT paused AND ${NEEDS_MET("?4")} RETURNING fence`,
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
      db.run("UPDATE tasks SET state = 'blocked', claimed_by = NULL, fence = fence - 1, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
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
    const unmet = db.query<{ task: string; state: string }, [number]>("SELECT 'T-' || d.id AS task, d.state FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = ? AND d.state IN ('failed', 'canceled') ORDER BY d.id").all(taskId);
    if (unmet.length) alert(db, at, actor, taskId, "need_closed", { needs: unmet }, `T-${taskId}`);
    return { task: get(db, taskId)!, attemptId, fence: won.fence };
  })();
  if (Array.isArray(out)) throw new HubError("scope_conflict", 409, `T-${taskId} is blocked: its area overlaps one held by ${out.map((id) => `T-${id}`).join(", ")}`);
  return out;
}

/** What refuses `t` to any claimer before `claim`'s CAS, in `claim`'s order: its state, a pause and, for a `runner`, its ticket's blockers and `ticketHold`. */
export function refusals(t: Task, runner = false, ticketHold?: (t: Task) => HubError | undefined) {
  const held = runner ? ticketHold?.(t) : undefined;
  return [
    !claimable(t) && new HubError("not_claimable", 409, `T-${t.id} is ${t.state}`),
    !!t.paused && new HubError("paused", 409, `T-${t.id} is paused for a human`),
    runner && !!t.blocked && t.blocked !== UNREAD && new HubError("needs_open", 409, `T-${t.id} waits on its ticket: ${t.blocked}`),
    held,
  ].filter((e): e is HubError => !!e);
}

/** SQL: the latest start of a sibling of task `?2` under parent `?1`, a give-back aside. */
export const LAST_SIBLING = "SELECT a.task_id AS id, a.started_at AS at FROM attempts a JOIN tasks s ON s.id = a.task_id WHERE s.parent_id = ? AND s.id <> ? AND a.end_reason IS NOT 'given_back' ORDER BY a.started_at DESC LIMIT 1";
// Under the claim's write lock, so two racing siblings never both start inside the stagger.
export function paced(db: Database, at: number, t: Task, pace: Pace) {
  // A feedback round's task already has its PR, so it adds none to review; its PR still counts while the round runs, and so does each claim still held on its way to one.
  const open = pace.maxInReview === undefined || t.kind === INTAKE_KIND || t.feedback !== null ? 0 : db.query<{ n: number }, [number, number, string, string]>(`SELECT count(*) AS n FROM tasks WHERE repo_id = ? AND id <> ? AND ((state IN ${inSet(REVIEWING)} AND EXISTS (SELECT 1 FROM external_refs r WHERE r.task_id = tasks.id AND r.system = 'pr')) OR feedback IS NOT NULL OR ((state IN ${inSet(HOLDING)} OR ${AWAITING} OR (state = 'orphaned' AND requeue_ok = 0)) AND kind NOT IN (?, ?) AND reserved_for IS NULL)) AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id = tasks.attempt_id AND a.session = 1)`).get(t.repo_id, t.id, INTAKE_KIND, PLANNER)!.n;
  if (open >= (pace.maxInReview ?? Infinity)) throw new HubError("backpressure", 409, `T-${t.id}: its repo has ${open} agent PRs in review or on their way, its cap of ${pace.maxInReview}`);
  const last = t.parent_id === null || !pace.staggerMs ? undefined : db.query<{ id: number; at: number }, [number, number]>(LAST_SIBLING).get(t.parent_id, t.id);
  if (last && at - last.at < pace.staggerMs!) throw new HubError("staggered", 409, `T-${t.id}: its sibling T-${last.id} started ${Math.floor((at - last.at) / 1000)} s ago; siblings start ${pace.staggerMs! / 1000} s apart`);
}

/** SQL: task `t` is of one of the JSON `kinds` and carries one of the JSON `labels` (any case); a NULL parameter allows any. */
export const IN_SCOPE = (kinds: string, labels: string) =>
  `(${kinds} IS NULL OR t.kind IN (SELECT value FROM json_each(${kinds}))) AND (${labels} IS NULL OR EXISTS (SELECT 1 FROM json_each(t.labels) l WHERE lower(l.value) IN (SELECT lower(value) FROM json_each(${labels}))))`;
/** Whether a runner scoped to `kinds` and `labels` may claim `t`, as `IN_SCOPE` says; a task whose labels the hub has not read carries none. */
export const inScopes = (t: Pick<Task, "kind" | "labels">, s: { kinds?: string[]; labels?: string[] }) => {
  const has = (JSON.parse(t.labels ?? "[]") as string[]).map((l) => l.toLowerCase());
  return (!s.kinds || s.kinds.includes(t.kind)) && (!s.labels || s.labels.some((l) => has.includes(l.toLowerCase())));
};
const json = (xs?: string[]) => (xs ? JSON.stringify(xs) : null);

const RUNNER_LABEL = (l: string) => `substr(lower(trim(${l})), 1, 7) = 'runner:'`;
// A child (one level: children have no children) follows its parent's route unless its own labels carry a `runner:` label.
const ROUTE_LABELS = `CASE WHEN EXISTS (SELECT 1 FROM json_each(t.labels) o WHERE ${RUNNER_LABEL("o.value")}) THEN t.labels ELSE (SELECT p.labels FROM tasks p WHERE p.id = t.parent_id) END`;
/** SQL: task `t`'s route (see `routeOf`) names a worker named `name` (an agent outside a pool, else NULL) or its pool `pool` (else NULL). */
export const ROUTED_HERE = (name: string, pool: string) =>
  `EXISTS (SELECT 1 FROM json_each(${ROUTE_LABELS}) r WHERE ${RUNNER_LABEL("r.value")} AND lower(trim(substr(trim(r.value), 8))) IN (lower(${name}), lower(${pool})))`;
/** SQL: task `t` is open to that worker: `ROUTED_HERE`, or it has no route. */
export const ROUTED = (name: string, pool: string) =>
  `(NOT EXISTS (SELECT 1 FROM json_each(${ROUTE_LABELS}) r WHERE ${RUNNER_LABEL("r.value")}) OR ${ROUTED_HERE(name, pool)})`;
// SQLite's trim() takes only spaces and lower() only ASCII, so the TS twin does the same.
const trimmed = (s: string) => s.replace(/^ +| +$/g, "");
const lowered = (s: string) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
const runnerNames = (labels: string | null) =>
  (JSON.parse(labels ?? "[]") as string[])
    .map(trimmed)
    .filter((l) => lowered(l.slice(0, 7)) === "runner:")
    .map((l) => trimmed(l.slice(7)));
export type Routing = { names: string[]; via?: number };
/** The runner names that route `t`, as `ROUTED` reads them: its own `runner:` labels, else its parent's (`via`); no names = unrouted. */
export function routeOf(db: Database, t: Pick<Task, "labels" | "parent_id">): Routing {
  const own = runnerNames(t.labels);
  if (own.length || t.parent_id === null) return { names: own };
  const names = runnerNames(db.query<{ labels: string | null }, [number]>("SELECT labels FROM tasks WHERE id = ?").get(t.parent_id)?.labels ?? null);
  return names.length ? { names, via: t.parent_id } : { names };
}
/** Whether route `r` names a worker named `name` (outside a pool) or its pool `pool`, as `ROUTED_HERE` says. */
export const routedHere = (r: Routing, w: { name: string | null; pool: string | null }) => r.names.some((n) => [w.name, w.pool].some((x) => x !== null && lowered(x) === lowered(n)));
/** Whether route `r` lets in that worker, as `ROUTED` says. */
export const routedTo = (r: Routing, w: { name: string | null; pool: string | null }) => !r.names.length || routedHere(r, w);
export const routedText = (taskId: number, r: Routing) => `T-${taskId} is routed to ${r.names.map((n) => n || "nobody").join(", ")}${r.via === undefined ? "" : ` through T-${r.via}`}`;
// A task with a ticket is its ticket creator's, linked as owner or allowlisted, only when an adapter or that creator's own identities filed it; one with none is its creator's human.
const HUMAN_OF = (c: string) => `iif(${c}.kind = 'human', ${c}.id, ${c}.owner_id)`;
const OWN_AUTHOR = (t: string) =>
  `CASE WHEN EXISTS (SELECT 1 FROM external_refs x WHERE x.task_id = ${t}.id AND x.kind = 'ticket') THEN (SELECT e.identity_id FROM external_identities e JOIN identities c ON c.id = ${t}.created_by WHERE e.tracker = ${t}.author_tracker AND e.external_user_id = ${t}.author_id AND e.trust IN ('owner', 'allowlisted') AND (c.kind = 'adapter' OR e.identity_id = ${HUMAN_OF("c")})) ELSE (SELECT ${HUMAN_OF("c")} FROM identities c WHERE c.id = ${t}.created_by) END`;
/** SQL: the human task `t` is by (see `authorOf`), resolved now, so a later `hub link` applies; NULL when nobody. */
export const AUTHOR = `iif(t.parent_id IS NULL, ${OWN_AUTHOR("t")}, (SELECT ${OWN_AUTHOR("p")} FROM tasks p WHERE p.id = t.parent_id))`;
/** Who a task is by: `human` (null = nobody); `ticket`, for a task with a ticket, its stored creator (null = none); `filer`, when a linked creator does not count, the human who filed it (null = none); `via`, the parent it resolves through. */
export type Author = { human: number | null; ticket?: { tracker: string; id: string } | null; filer?: number | null; via?: number };
type Authored = Pick<Task, "id" | "parent_id" | "created_by" | "author_tracker" | "author_id">;
function ownAuthor(db: Database, t: Authored): Author {
  const by = t.created_by === null ? null : db.query<{ kind: string; h: number | null }, [number]>(`SELECT c.kind, ${HUMAN_OF("c")} AS h FROM identities c WHERE c.id = ?`).get(t.created_by);
  if (!db.query("SELECT 1 FROM external_refs WHERE task_id = ? AND kind = 'ticket'").get(t.id)) return { human: by?.h ?? null };
  if (t.author_tracker === null || t.author_id === null) return { human: null, ticket: null };
  const ticket = { tracker: t.author_tracker, id: t.author_id };
  const linked = db.query<{ h: number }, [string, string]>("SELECT identity_id AS h FROM external_identities WHERE tracker = ? AND external_user_id = ? AND trust IN ('owner', 'allowlisted')").get(t.author_tracker, t.author_id);
  if (linked && by?.kind !== "adapter" && (by?.h ?? null) !== linked.h) return { human: null, ticket, filer: by?.h ?? null };
  return { human: linked?.h ?? null, ticket };
}
/** The human `t` is by, as `AUTHOR` says: a child through its parent; a task with a ticket through its ticket's creator only, when an adapter or that creator filed it; else `created_by` (a human, or an agent's or node's owner). */
export function authorOf(db: Database, t: Authored): Author {
  if (t.parent_id === null) return ownAuthor(db, t);
  const p = get(db, t.parent_id);
  return { ...(p ? ownAuthor(db, p) : { human: null }), via: t.parent_id };
}
/** Why a runner `name` of `owner` with `runner.accept.from: "owner"` passes over a task by `a`. */
export function notOwnerText(db: Database, name: string, owner: string | null, a: Author) {
  const nameOf = (id: number | null | undefined) => (id == null ? undefined : db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(id)?.name);
  const by = nameOf(a.human);
  const which =
    by !== undefined
      ? `this one is ${by}'s`
      : a.filer !== undefined && a.ticket
        ? `${nameOf(a.filer) ?? "nobody"} filed this one, not its ticket's author ${a.ticket.tracker}:${a.ticket.id}`
        : a.ticket
          ? `its author ${a.ticket.tracker}:${a.ticket.id} is not linked as owner or allowlisted (hub link)`
          : a.ticket === null
            ? "its ticket names no author"
            : "it has no author";
  return `${name} takes only ${owner ?? "its owner"}'s tickets (runner.accept.from); ${which}${a.via === undefined ? "" : ` (through T-${a.via})`}`;
}
type Who = { kind: string; owner: number; name: string | null; pool: string | null };
/** The claimer `actor`: its kind, its owner (itself for a human), and the names a route may give it (see `ROUTED`). */
export const whoIs = (db: Database, actor: number) =>
  db.query<Who, [number]>("SELECT i.kind, ifnull(i.owner_id, i.id) AS owner, iif(i.pool_id IS NULL, i.name, NULL) AS name, p.name AS pool FROM identities i LEFT JOIN pools p ON p.id = i.pool_id WHERE i.id = ?").get(actor);

/** Claims the first task `claim` grants the caller, most urgent priority first, then oldest, in `only` (else any of `repos`) and not in `skip`, of one of `kinds` and carrying one of `labels`, a planner only with `planners`, an intake run only with `intake` and, for a worker with `routedOnly`, only a task routed to it (`ROUTED_HERE`) and, with `fromOwner`, only one by its owner (`AUTHOR`); undefined when none. */
export function claimNext(db: Database, at: number, actor: number, o: { repos: string[]; only?: string[]; full?: string[]; reviewFull?: string[]; skip?: number[]; kinds?: string[]; labels?: string[]; reservedOnly?: boolean; planners?: boolean; intake?: boolean; routedOnly?: boolean; fromOwner?: boolean; pace?: (repo: string) => Pace; ticketHold?: (t: Task) => HubError | undefined; tokenId?: number }) {
  const who = whoIs(db, actor);
  const runner = who?.kind !== "human" && !o.reservedOnly;
  // Leaves out up front the tasks `claim` would refuse whatever their ticket says, so a waiting pull's retries try only the rest.
  const rows = db
    .query<{ id: number; slug: string; kind: string; round: number }, [string | null, number, string, string | null, number, string | null, string, number, string, number, string, number, number | null, string, string, string, string | null, string | null, number, number]>(
      `SELECT t.id, r.slug, t.kind, t.feedback IS NOT NULL AS round FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE ${CLAIMABLE} AND NOT t.paused AND (?1 IS NULL OR lower(r.slug) IN (SELECT lower(value) FROM json_each(?1))) AND (?2 OR r.slug IN (SELECT value FROM json_each(?3))) AND ${IN_SCOPE("?4", "?6")} AND (?5 = 0 OR t.reserved_for IS NOT NULL) AND t.id NOT IN (SELECT value FROM json_each(?7)) AND (?8 OR t.kind <> ?9) AND (?10 OR t.kind <> ?11) AND (t.reserved_for IS NULL OR (t.reserved_for = ?13 AND NOT ?12)) AND (NOT ?12 OR t.blocked IS NULL OR t.blocked = ?14) AND (NOT ?12 OR (${ROUTED("?17", "?18")} AND (NOT ?19 OR ${ROUTED_HERE("?17", "?18")}) AND (NOT ?20 OR ${AUTHOR} = ?13))) AND (t.kind = ?11 OR (lower(r.slug) NOT IN (SELECT lower(value) FROM json_each(?15)) AND (t.feedback IS NOT NULL OR lower(r.slug) NOT IN (SELECT lower(value) FROM json_each(?16))))) AND ${NEEDS_MET("t.id")} ORDER BY ifnull(t.priority, 5), t.id`,
    )
    .all(json(o.only), o.repos.includes("*") ? 1 : 0, JSON.stringify(o.repos), json(o.kinds), o.reservedOnly ? 1 : 0, json(o.labels), JSON.stringify(o.skip ?? []), o.planners === false ? 0 : 1, PLANNER, o.intake ? 1 : 0, INTAKE_KIND, runner ? 1 : 0, who?.owner ?? null, UNREAD, JSON.stringify(o.full ?? []), JSON.stringify(o.reviewFull ?? []), who?.name ?? null, who?.pool ?? null, o.routedOnly ? 1 : 0, o.fromOwner ? 1 : 0);
  const pressed = new Set<string>();
  for (const r of rows) {
    if (pressed.has(r.slug) && !r.round && r.kind !== INTAKE_KIND) continue;
    try {
      return claim(db, at, actor, r.id, o.reservedOnly, undefined, o.pace?.(r.slug), false, false, o.ticketHold, o.tokenId, o.intake, o.fromOwner);
    } catch (e) {
      if (!(e instanceof HubError) || e.status !== 409) throw e;
      if (e.code === "backpressure") pressed.add(r.slug);
    }
  }
}

/** Reserves an `open`, unclaimed task for the caller's human, so workers leave it alone (see `claim`); only that human or their `reservedOnly` (interactive) agent may, and a task already reserved for them is a no-op. */
export function reserve(db: Database, at: number, actor: number, taskId: number, reservedOnly = false) {
  return tx(db, () => {
    const t = must(db, taskId);
    const who = db.query<{ kind: string; owner: number }, [number]>("SELECT kind, ifnull(owner_id, id) AS owner FROM identities WHERE id = ?").get(actor);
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

/** Extends the holder's lease to `at + LEASE`, or `at + START_LEASE` while a runner's claim has not reported `working`; a lapsed lease is renewable until the sweep requeues the task, and an orphan goes back to the state it held. */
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
  db.run("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?", [t.state, at, t.id]);
  event(db, at, actor, "task.revived", t.id, { attempt_id: t.attempt_id, fence: t.fence, state: t.state });
}

/** A held task's lease as its holder reads it: its state, when the lease lapses, and how long after `at` the sweep may requeue it at the earliest (see `grace`). */
export function lease(db: Database, at: number, taskId: number) {
  const t = must(db, taskId);
  return { lease_expires_at: t.lease_expires_at!, requeue_ms: t.lease_expires_at! - at + grace(db, t), state: t.state };
}

/** How long past a held task's lapsed lease the sweep waits before it takes the task back: none for a session's claim or a runner's still `claimed`, else `ORPHAN_GRACE` while it is orphaned. No state change shortens it: an answer puts a question asked while `claimed` back `working`. */
function grace(db: Database, t: Task) {
  const a = db.query<{ session: number; free: number }, [number | null]>(`SELECT session, ${FREE("?1")} AS free FROM attempts WHERE id = ?1`).get(t.attempt_id);
  return a?.session || (!a?.free && t.state === "claimed") ? 0 : ORPHAN_GRACE;
}

/** The holder's progress: `working` keeps the claim, ending a runner's start lease; `in_review` (optionally linking `pr`, with the agent's `merge` file for the gate; a planner reports `plan` instead) and `failed` end the attempt; a runner's `failed` is an agent fault that requeues the task (see `RETRIES`). While the gate holds the task, `in_review` again from the same attempt only replaces `merge`. `branch` is the PR's head the gate accepts besides `agent/<ticket>`; only the hub's own PR linking sets it. `comments` is the hub event id of the newest ticket comment its session was given; a later one is PR feedback. */
export function report(db: Database, at: number, actor: number, h: Hold & { outcome: string; pr?: string; merge?: string; branch?: string; comments?: number }) {
  if (h.pr) h = { ...h, pr: forgeOf().prKey(h.pr) };
  if (!Object.hasOwn(OUTCOMES, h.outcome)) throw new HubError("bad_outcome", 400, `outcome ${JSON.stringify(h.outcome)} is not one of ${Object.keys(OUTCOMES).join(", ")}`);
  const ends = OUTCOMES[h.outcome as keyof typeof OUTCOMES];
  tx(db, () => {
    const s = standing(db, at, actor, h);
    if (h.outcome === "in_review" && s.as === "review" && s.of === "work" && s.mine) {
      const pr = s.pr();
      if (h.pr && h.pr !== pr) throw new HubError("pr_changed", 409, `T-${h.taskId} is in review on ${pr}, not ${h.pr}`);
      // Keeps the branch the hub linked, which the gate reads from the latest report.
      const branch = lastReview(db, h.taskId, h.attemptId)?.branch;
      return event(db, at, actor, "task.in_review", h.taskId, { attempt_id: h.attemptId, fence: h.fence, pr, ...(branch && { branch }), ...(h.merge !== undefined && { merge: h.merge }), ...(h.comments !== undefined && { comments: h.comments }) });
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
    db.run(`UPDATE tasks SET state = ?, updated_at = ?${ends ? ", lease_expires_at = NULL" : h.outcome === "working" ? `, lease_expires_at = ${at + LEASE}` : ""}${h.outcome === "failed" ? ", merging = NULL" : ""}${h.outcome === "in_review" ? ", feedback = NULL" : ""} WHERE id = ?`, [h.outcome, at, h.taskId]);
    if (ends) endAttempt(db, at, h.attemptId, ends);
    event(db, at, actor, `task.${h.outcome}`, h.taskId, { attempt_id: h.attemptId, fence: h.fence, pr: h.pr ?? null, ...(h.merge !== undefined && { merge: h.merge }), ...(h.branch !== undefined && { branch: h.branch }), ...(h.comments !== undefined && { comments: h.comments }) });
    if (h.outcome === "failed") freeAreas(db, at, h.taskId);
  });
}

/** Whether `pinned` blocked the task on `attemptId`, still its attempt. */
export const pinBlocked = (db: Database, taskId: number, attemptId: number) =>
  db.query("SELECT 1 FROM tasks WHERE id = ?1 AND state = 'blocked' AND attempt_id = ?2 AND (SELECT json_extract(data, '$.cause') = 'pr_unmergeable' AND json_extract(data, '$.attempt_id') = ?2 FROM events WHERE subject_type = 'task' AND subject_id = ?1 AND kind = 'task.blocked' ORDER BY id DESC LIMIT 1)").get(taskId, attemptId) !== null;

/** Why a session's reported PR cannot merge, if it cannot. */
export const unmergeable = (state: string, draft: boolean, onBase: boolean) => (state === "closed" ? "closed unmerged" : !onBase ? "retargeted off the merge base" : state === "open" && draft ? "converted to draft" : undefined);

/** Holds a session attempt's review to the PR it reported: `why` (closed, draft, off the merge base) blocks the task and alerts its holder's owner once per attempt; none puts a task it blocked back in review; with `attemptId`, only while that attempt is the task's. True when it moved. */
export function pinned(db: Database, at: number, taskId: number, pr: string, why?: string, attemptId?: number) {
  return tx(db, () => {
    const t = must(db, taskId);
    if (attemptId !== undefined && t.attempt_id !== attemptId) return false;
    if (why && REVIEWING.includes(t.state)) {
      const blocked = { attempt_id: t.attempt_id, fence: t.fence, cause: "pr_unmergeable", pr, why };
      db.run("UPDATE tasks SET state = 'blocked', updated_at = ? WHERE id = ?", [at, taskId]);
      event(db, at, null, "task.blocked", taskId, { by: "hub", ...blocked });
      alert(db, at, t.claimed_by, taskId, "pr_unmergeable", { ...blocked, session: sessionAttempt(db, t.attempt_id) }, `T-${taskId}@${t.attempt_id}`);
      return true;
    }
    if (why || t.attempt_id === null || !pinBlocked(db, taskId, t.attempt_id)) return false;
    db.run("UPDATE tasks SET state = 'in_review', updated_at = ? WHERE id = ?", [at, taskId]);
    event(db, at, null, "task.unblocked", taskId, { by: "hub", pr, state: "in_review" });
    return true;
  });
}

/** The holder gives the task back: it is open again for the next claim. A worker gives back only a claim it never started (still `claimed`), which then counts as no attempt (see `givenBack`); a developer session's or a human's claim goes back from any held state. */
export function release(db: Database, at: number, actor: number, h: Hold & { reason: string }, uncounted: Uncounted = false) {
  tx(db, () => {
    const t = held(db, at, actor, h);
    if (!free(db, h.attemptId)) {
      if (t.state !== "claimed") throw new HubError("not_releasable", 409, `T-${h.taskId} is ${t.state}: a worker gives back only a claim it never started; report or exit it instead`);
      return givenBack(db, at, actor, t, h.reason, uncounted);
    }
    db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, h.taskId]);
    endAttempt(db, at, h.attemptId, "released");
    event(db, at, actor, "task.released", h.taskId, { attempt_id: h.attemptId, fence: h.fence, reason: h.reason });
    freeAreas(db, at, h.taskId);
  });
}

/** Proof that the holder's session is dead: the task is requeued at once, even after its lease expired, and its owner alerted; the attempt ends `agent_<cause>` with the runner's `exit` (a `model` one blocks the task at once), else `stalled` after the holder's `stall` event, else `session_dead`. Without `exit`, a runner's claim never reported `working` is given back instead, with no alert. On a task canceled under that attempt it acks the stop (`task.stopped`). */
export function exited(db: Database, at: number, actor: number, h: Hold, note?: string, outage = false, exit?: Exit) {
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
    const said = { ...exit, ...(exit && { runner: db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(actor)?.name }), ...(note && { note }) };
    const dead = { attempt_id: t.attempt_id, fence: t.fence, ...said };
    if (exit?.cause === "model") {
      endAttempt(db, at, t.attempt_id, "agent_model");
      block(db, at, actor, t, "agent_model", "agent_model");
      return alert(db, at, actor, t.id, "session_dead", dead, once);
    }
    if (!exit && t.state === "claimed" && !free(db, h.attemptId)) return givenBack(db, at, actor, t, "never started", outage && "login_outage");
    const reason: Fault = exit ? (`agent_${exit.cause}` as CauseEnd) : stalled(db, t) ? "stalled" : "session_dead";
    if (requeue(db, at, actor, t, reason, exit && said)) alert(db, at, actor, t.id, "session_dead", dead, once);
  });
}

/** Cancels a task that is not closed yet; only a human may, or the hub itself (`byHub`). */
export function cancel(db: Database, at: number, actor: number, taskId: number, byHub = false) {
  tx(db, () => {
    if (!byHub) mustHuman(db, actor, "cancel");
    const t = must(db, taskId);
    if (CLOSED.includes(t.state)) throw new HubError("task_closed", 409, `T-${taskId} is already ${t.state}`);
    db.run("UPDATE tasks SET state = 'canceled', lease_expires_at = NULL, merging = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
    endAttempt(db, at, t.attempt_id, "canceled");
    event(db, at, actor, "task.canceled", taskId, { attempt_id: t.attempt_id, fence: t.fence });
    freeAreas(db, at, taskId);
  });
}

/** Opens a blocked task again, e.g. one out of retries, which resets its retry and give-back counts; only a human may. */
export function reopen(db: Database, at: number, actor: number, taskId: number) {
  tx(db, () => {
    mustHuman(db, actor, "reopen");
    const t = must(db, taskId);
    if (t.state !== "blocked") throw new HubError("not_blocked", 409, `T-${taskId} is ${t.state}, not blocked`);
    db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, requeue_ok = 0, lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, taskId]);
    endAttempt(db, at, t.attempt_id, "released");
    event(db, at, actor, "task.reopened", taskId, { by: "owner" });
    freeAreas(db, at, taskId);
  });
}

/** Refuses a park once the gate sent a merge for the task's PR, since it may still land. */
export function notMerging(db: Database, taskId: number) {
  if (db.query("SELECT 1 FROM tasks WHERE id = ? AND merging IS NOT NULL").get(taskId)) throw new HubError("merging", 409, `T-${taskId} has a merge sent for its open PR; close the PR to stop it`);
}

/** Whether the task is paused now, read fresh for the gate's last check before a merge. */
export const paused = (db: Database, taskId: number) => db.query("SELECT 1 FROM tasks WHERE id = ? AND paused").get(taskId) !== null;

/** Sets (`on`) or clears the task's pause flag inside the caller's transaction, with `task.parked` or `task.unparked`; false when it already was so. */
export function pause(db: Database, at: number, actor: number | null, taskId: number, on: boolean, payload?: object) {
  if (db.run("UPDATE tasks SET paused = ?1, updated_at = ?2 WHERE id = ?3 AND paused <> ?1", [+on, at, taskId]).changes === 0) return false;
  event(db, at, actor, on ? "task.parked" : "task.unparked", taskId, payload);
  return true;
}

/** Pauses a task that is not closed and has no ticket (one with a ticket is parked on it); only a human may. */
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

/** Clears a task's pause flag; only a human may. */
export function unpark(db: Database, at: number, actor: number, taskId: number) {
  tx(db, () => {
    mustHuman(db, actor, "unpark");
    must(db, taskId);
    pause(db, at, actor, taskId, false);
  });
}

/** SQL: who last canceled or blocked task `?1`. */
export const LAST_STOP = "SELECT actor_id, json_extract(data, '$.by') AS by FROM events WHERE subject_type = 'task' AND subject_id = ? AND kind IN ('task.canceled', 'task.blocked') ORDER BY id DESC LIMIT 1";

/** Follows the tracker: `closed` cancels a task not in review (the gate resolves one in review or blocked on its PR) or a planner in review, `taken` (assigned to someone else) drops its claim and blocks it, `open` (no longer ready) blocks a task `actor` created that was never claimed, and `ready` reopens a task that only the tracker closed or blocked. Returns whether it changed. */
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
    db.run("UPDATE tasks SET state = ?1, claimed_by = iif(?1 = 'canceled', claimed_by, NULL), lease_expires_at = NULL, requeue_ok = 0, merging = iif(?1 = 'canceled', NULL, merging), updated_at = ?2 WHERE id = ?3", [to, at, taskId]);
    endAttempt(db, at, t.attempt_id, to === "canceled" ? "canceled" : "released");
    event(db, at, actor, to === "open" ? "task.reopened" : `task.${to}`, taskId, { by: "tracker", seen, attempt_id: t.attempt_id, fence: t.fence });
    freeAreas(db, at, taskId);
    return true;
  });
}

/** A node heartbeat: when its identity was last heard, for a pool's eviction and the hub's listings. */
export const heartbeat = (db: Database, at: number, actor: number) => void db.run("UPDATE identities SET last_seen_at = ?1 WHERE id = ?2 AND ifnull(last_seen_at, 0) < ?1", [at, actor]);

// The holder recorded a `stall` run event for the task after this attempt's claim, by event order, not clock.
export const stalled = (db: Database, t: Task) =>
  db.query("SELECT 1 FROM events e JOIN attempts a ON a.id = ?1 WHERE e.kind = 'stall' AND e.subject_type = 'run' AND e.subject_id = a.task_id AND e.actor_id = a.agent_id AND e.id > (SELECT max(c.id) FROM events c WHERE c.kind = 'task.claimed' AND c.subject_type = 'task' AND c.subject_id = a.task_id AND json_extract(c.data, '$.attempt_id') = a.id)").get(t.attempt_id) !== null;

/** A runner's startup: each claim of `actor` last taken or renewed under its token `tokenId` that it does not list in `holds` is requeued at once, one never reported `working` as a give-back, else as `session_dead`; one under another token (a replaced pod's), and an intake run, whose command may outlive its runner, keep their deadline. Answers the tasks moved. */
export function startup(db: Database, at: number, actor: number, holds: Hold[], tokenId: number | null = null, outage = false) {
  return tx(db, () => {
    const listed = new Set(holds.map((h) => `${h.taskId}:${h.attemptId}:${h.fence}`));
    const mine = db.query<Task, [number]>(`SELECT * FROM tasks WHERE claimed_by = ? AND (state IN ${inSet(HOLDING)} OR ${AWAITING} OR (state = 'orphaned' AND requeue_ok = 0)) AND NOT ${FREE("tasks.attempt_id")} ORDER BY id`).all(actor);
    const moved = mine.filter((t) => t.kind !== INTAKE_KIND && !listed.has(`${t.id}:${t.attempt_id}:${t.fence}`) && db.query("SELECT 1 FROM attempts WHERE id = ? AND token_id IS ?").get(t.attempt_id, tokenId));
    for (const t of moved) t.state === "claimed" ? givenBack(db, at, actor, t, "not held at runner startup", outage && "login_outage") : requeue(db, at, actor, t, "session_dead");
    return moved.map((t) => t.id);
  });
}

const orphan = (db: Database, at: number, t: Task) => {
  db.run("UPDATE tasks SET state = 'orphaned', updated_at = ? WHERE id = ?", [at, t.id]);
  event(db, at, null, "task.orphaned", t.id, { attempt_id: t.attempt_id, fence: t.fence });
  return t.id;
};

// The claim's heartbeat is its own token's last use, so another token of the identity (a replacement pod's) never holds it;
// an intake run's grace counts from its lease alone, since its restarted runner keeps the token busy and its commands end within the grace.
const due = (db: Database, at: number) =>
  db
    .query<Task, [number, number, string]>(
      "SELECT t.* FROM tasks t JOIN attempts a ON a.id = t.attempt_id WHERE t.state = 'orphaned' AND t.requeue_ok = 0 AND ?1 >= max(t.lease_expires_at, CASE WHEN t.kind = ?3 THEN 0 ELSE ifnull((SELECT last_used_at FROM tokens WHERE id = a.token_id), 0) END) + ?2",
    )
    .all(at, ORPHAN_GRACE, INTAKE_KIND);

/** Orphans now, as `sweep` would at their expiry, the claims of `holder` that have a `grace`, for a holder whose credentials were revoked; their requeue deadline stays. */
export function fence(db: Database, at: number, holder: number) {
  return tx(db, () => db.query<Task, [number]>(`SELECT * FROM tasks WHERE claimed_by = ? AND (state IN ${inSet(HOLDING)} OR ${AWAITING})`).all(holder).filter((t) => grace(db, t)).map((t) => orphan(db, at, t)));
}

/** Takes back each claim whose lease expired by `at` once its `grace` passed: an expired `session` claim (a developer's session's, not a worker run's) reopens, reserved for the holder's owner and listed as requeued, so their node claims it again; a runner's claim still starting is requeued (or, its retries spent, blocked); any other is orphaned, then requeued or blocked once `ORPHAN_GRACE` passed since its expiry and the last use of the token that last renewed it. Drops session tokens revoked `REVOKED_SESSION_KEEP` ago. */
export function sweep(db: Database, at: number) {
  return tx(db, () => {
    const reopened: number[] = [];
    const requeued: number[] = [];
    const blocked: number[] = [];
    const orphaned: number[] = [];
    for (const t of db.query<Task & { owner: number }, [number]>(`SELECT tasks.*, (SELECT ifnull(owner_id, id) FROM identities WHERE id = claimed_by) AS owner FROM tasks WHERE (state IN ${inSet(HOLDING)} OR ${AWAITING}) AND lease_expires_at <= ?1`).all(at)) {
      if (grace(db, t)) orphaned.push(orphan(db, at, t));
      else if (sessionAttempt(db, t.attempt_id)) {
        db.run("UPDATE tasks SET state = 'open', claimed_by = NULL, lease_expires_at = NULL, reserved_for = ?, updated_at = ? WHERE id = ?", [t.reserved_for ?? t.owner, at, t.id]);
        endAttempt(db, at, t.attempt_id, "lease_lost");
        event(db, at, null, "task.orphaned", t.id, { attempt_id: t.attempt_id, fence: t.fence, reopened: true });
        if (t.reserved_for === null) event(db, at, null, "task.reserved", t.id, { reserved_for: t.owner });
        freeAreas(db, at, t.id);
        reopened.push(t.id);
      } else (requeue(db, at, null, t, "never_started") ? requeued : blocked).push(t.id);
    }
    for (const t of due(db, at)) (requeue(db, at, null, t, "lease_lost") ? requeued : blocked).push(t.id);
    db.run(DROP_SESSION_TOKENS, [at - REVOKED_SESSION_KEEP]);
    return { orphaned, requeued: [...reopened, ...requeued], blocked };
  });
}
