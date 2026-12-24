import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import type { PrFeed, SeenPr } from "../forges/forge";
import { branchTicket, ticketRefs, userKey } from "../trackers";
import type { Changes, Tracker } from "../types";
import { trackerAnswer } from "./asks";
import { createIdentity, HubError, trustOf } from "./auth";
import { enqueue, fromHub, type Route, safeRouted, ticketRef } from "./outbox";
import { alive } from "./pools";
import { STALE_MS } from "./presence";
import { CLAIMABLE, findTask, follow, HOLDING, inSet, linkRef, pinned, prOwner, propose, report, reservedId, REVIEWING, sessionAttempt, unmergeable, unread } from "./tasks";
import { CLOSED } from "../protocol";
import { hasLabel, once as logOnce } from "../util";

export const POLL_MS = 20_000;

type Intake = Changes & { prs?: SeenPr[] };
/** A tracker source, or a forge's PR feed, the hub polls: `adapter` names its cursor and its identity, `system` its refs. Only a `forge` watch's PRs (`prs`, `pr`) are taken, so a plugin's never are. */
export type Watch = {
  adapter: string;
  system: string;
  tracker: Pick<Tracker, "verifyWebhook"> & Partial<Pick<PrFeed, "pr">> & { changes?(cursor?: string, at?: number): Promise<Intake & { cursor: string }>; webhook?(req: Request): Promise<{ delivery: string; changes(): Promise<Intake> }> };
  forge?: boolean;
  /** A repo's `feedbackAuthors`, whose ticket comments are `allowlisted`; set only for a tracker whose comment `author` is a handle no one else can take. */
  authors?: (repo: string) => string[];
  /** The lifecycle labels tender sets on the source's tickets, which a close outside the gate's merge leaves behind; never its ready or needs-human label. Set only for a tracker with `removeLabels`. */
  stateLabels?: string[];
};

/** A line for each source whose comment authors only `tender hub link` can trust (no `authors`) and with no linked user of its tracker. */
export const unlinkedSources = (db: Database, ws: Watch[]) =>
  ws
    .filter((w) => !w.authors && !w.forge && !db.query("SELECT 1 FROM external_identities WHERE tracker = ? AND trust IN ('owner', 'allowlisted')").get(w.system))
    .map((w) => `${w.adapter}: no ${w.system} user is linked (tender hub link): its ticket comments are never trusted, so a reply answers no question and reaches no session`);

/** The `adapter` identity a source writes as, created on first use. */
export const adapterIdentity = (db: Database, at: number, name: string) =>
  db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE kind = 'adapter' AND owner_id IS NULL AND name = ?").get(name)?.id ?? createIdentity(db, at, "adapter", name);

/** Applies `seen` inside the caller's transaction: a ready ticket without a task gets one, a known ticket's ref takes its URL and its task follows its own ticket, `ticketRef`, alone (its state, its title, labels and priority, and its author (`authorId`) while none is stored; labels that are not a list of strings count as not sent), and comments not written by the hub are added to their task with the author's trust, decided here once: its mapping, else `allowlisted` for one of the repo's `authors` (such a comment, or one by the owner, answers its open question). Its own ticket seen closed with any of `stateLabels` on it, once its task was ever claimed (a give-back aside), queues the removal of all of them (`unlabel`); seen open again, any unsent one is dropped as superseded. Returns how many changes it made, counting a change of labels (which can route or unroute a task and its children) but not of title or priority, nor that removal, which append no event. */
export function apply(db: Database, at: number, w: Pick<Watch, "adapter" | "system" | "forge" | "authors" | "stateLabels">, seen: Intake, log: (m: string) => void, readAt = at) {
  const actor = adapterIdentity(db, at, w.adapter);
  let changed = 0;
  for (const t of seen.tickets) {
    if (reservedId(w.system, t.externalId)) {
      log(`${w.adapter}: ${t.externalId} skipped: T-<n> names a hub task`);
      continue;
    }
    const labels = stringList(t.labels) ? t.labels : undefined;
    if (t.labels != null && !labels) log(`${w.adapter}: ${t.externalId}'s labels left unread: not a list of labels`);
    try {
      const task = findTask(db, `${w.system}:${t.externalId}`);
      const to = t.state === "closed" ? "closed" : t.otherAssignee ? "taken" : t.state === "ready" ? "ready" : "open";
      if (task) {
        if (t.url) db.run("UPDATE external_refs SET url = ?1 WHERE system = ?2 AND external_id = ?3 AND url IS NOT ?1", [t.url, w.system, t.externalId]);
        db.run("UPDATE external_refs SET completed = ?1 WHERE system = ?2 AND external_id = ?3 AND completed IS NOT ?1", [t.state === "closed" && t.completed === true ? 1 : 0, w.system, t.externalId]);
        const own = ticketRef(db, task.id);
        if (own?.system === w.system && own.external_id === t.externalId) {
          if (follow(db, at, actor, task.id, to)) changed++;
          // A park sent since the read began is newer than this snapshot's labels.
          const stored = db.query<{ labels: string | null }, [string | null, number | null, number, number, string | null]>("UPDATE tasks SET labels = iif(EXISTS (SELECT 1 FROM outbox WHERE task_id = ?3 AND op = 'park' AND done_at > ?4), labels, ifnull(?1, labels)), priority = ?2, title = ifnull(?5, title) WHERE id = ?3 RETURNING labels").get(labels ? JSON.stringify(labels) : null, t.priority ?? null, task.id, readAt, typeof t.title === "string" && t.title.trim() ? t.title : null)!.labels;
          if (stored !== task.labels) changed++;
          author(db, task.id, w.system, t.authorId);
          if (to === "closed") unlabel(db, at, task.id, own, labels, w.stateLabels);
          else db.run("UPDATE outbox SET done_at = ?1, outcome = 'superseded' WHERE task_id = ?2 AND op = 'unlabel' AND done_at IS NULL AND created_at <= ?3", [at, task.id, readAt]);
        }
      } else if (to === "ready" && !t.repo) {
        // Intake reads a ticket only when it changes, so one past the cursor window waits for its next update.
        log(`${w.adapter}: ${t.externalId} skipped: it names no repo tender may use; once that is fixed, update the ticket (any change) so the hub reads it again`);
      } else if (to === "ready") {
        const p = propose(db, at, actor, { repo: t.repo ?? "", title: t.title, body: t.body, labels, priority: t.priority, refs: [{ system: w.system, externalId: t.externalId, kind: "ticket", url: t.url }] });
        if (p.result === "created") {
          changed++;
          unread(db, p.task.id, !labels);
          author(db, p.task.id, w.system, t.authorId);
        }
      }
    } catch (e) {
      log(`${w.adapter}: ${t.externalId} skipped: ${(e as Error).message}`);
    }
  }
  for (const c of seen.comments) {
    if (reservedId(w.system, c.externalId)) {
      log(`${w.adapter}: comment on ${c.externalId} skipped: T-<n> names a hub task`);
      continue;
    }
    const task = findTask(db, `${w.system}:${c.externalId}`);
    const once = `${w.system}:${c.id}`;
    if (!task || fromHub(c.body) || db.query("SELECT 1 FROM events WHERE kind = 'task.tracker_comment' AND repo = '' AND ticket = '' AND once = ?").get(once)) continue;
    if (c.altered) {
      logOnce({ log }, `${w.adapter}: comment ${c.id} on ${c.externalId} left out: someone other than its author last edited it`);
      continue;
    }
    const repo = db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(task.repo_id)!.slug;
    const listed = !!c.author && !!w.authors?.(repo).some((a) => a.toLowerCase() === c.author!.toLowerCase());
    const mapped = c.authorId ? trustOf(db, w.system, c.authorId) : "other";
    const trust = mapped === "other" && listed ? "allowlisted" : mapped;
    append(db, { at, actorId: actor, kind: "task.tracker_comment", subjectType: "task", subjectId: task.id, payload: { comment_id: c.id, author: c.author ?? null, trust, body: c.body, created_at: c.createdAt }, once });
    trackerAnswer(db, at, w.system, task.id, c, listed);
    changed++;
  }
  if (w.forge) for (const pr of seen.prs ?? []) if (linkPr(db, at, actor, pr, log)) changed++;
  return changed;
}

/** Fills task `id`'s author from its own ticket's `authorId` while none is stored; the creator never changes. */
function author(db: Database, id: number, system: string, authorId: unknown) {
  if (typeof authorId === "string" && authorId) db.run("UPDATE tasks SET author_tracker = ?1, author_id = ?2 WHERE id = ?3 AND author_id IS NULL", [system, userKey(system, authorId), id]);
}

// A ticket closed by hand or by a merge the gate did not make keeps the state labels tender set; the outbox waits for the task to close and reads the ticket fresh before removing them, so a write still queued that adds one is covered too.
function unlabel(db: Database, at: number, taskId: number, ref: { system: string; external_id: string }, labels: string[] = [], state: string[] = []) {
  if (!labels.some((l) => hasLabel(state, l)) || !db.query("SELECT 1 FROM attempts WHERE task_id = ? AND end_reason IS NOT 'given_back'").get(taskId) || db.query("SELECT 1 FROM outbox WHERE task_id = ? AND op = 'unlabel' AND done_at IS NULL").get(taskId)) return;
  enqueue(db, at, null, taskId, { op: "unlabel", labels: state }, `unlabel:T-${taskId}:${crypto.randomUUID()}`, undefined, ref);
}

const REREAD_MS = 3_600_000;
// Session tasks in review or blocked, with the PR their current attempt last reported, including one `pinned` blocked.
const PINNED = `SELECT t.id, (SELECT json_extract(data, '$.pr') FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind = 'task.in_review' AND json_extract(data, '$.attempt_id') = t.attempt_id ORDER BY id DESC LIMIT 1) AS pr FROM tasks t JOIN attempts a ON a.id = t.attempt_id AND a.session = 1 WHERE t.state IN ${inSet([...REVIEWING, "blocked"])}`;

/** Records `pr` in `prs`, holds a session review to it (`pinned`) and settles its branch; `repoId` limits the task writes to that repo. True when it changed a task. */
export function linkPr(db: Database, at: number, actor: number, pr: SeenPr, log: (m: string) => void, repoId?: number) {
  pr = { ...pr, url: forgeOf(pr.repo).prKey(pr.url) };
  type Row = { repo: string; branch: string | null; state: string; draft: number; on_base: number };
  // A merged PR never reopens, so a late observation keeps the merged row and settles from it.
  const row =
    db
      .query<Row, [string, string, string | null, string, number | null, number | null, number]>(
        "INSERT INTO prs (url, repo, branch, state, draft, on_base, seen_at) VALUES (?1, ?2, ?3, ?4, ifnull(?5, 0), ifnull(?6, 0), ?7) ON CONFLICT (url) DO UPDATE SET branch = ifnull(?3, prs.branch), state = ?4, draft = ifnull(?5, prs.draft), on_base = ifnull(?6, prs.on_base), seen_at = ?7 WHERE prs.state <> 'merged' RETURNING repo, branch, state, draft, on_base",
      )
      .get(pr.url, pr.repo, pr.branch ?? null, pr.state, pr.draft === undefined ? null : +pr.draft, pr.onBase === undefined ? null : +pr.onBase, at) ?? db.query<Row, [string]>("SELECT repo, branch, state, draft, on_base FROM prs WHERE url = ?").get(pr.url)!;
  const why = unmergeable(row.state, !!row.draft, !!row.on_base);
  let changed = 0;
  const scope = repoId === undefined ? db.query<{ id: number; pr: string | null }, [string]>(`${PINNED} AND lower((SELECT slug FROM repos WHERE id = t.repo_id)) = lower(?)`).all(row.repo) : db.query<{ id: number; pr: string | null }, [number]>(`${PINNED} AND t.repo_id = ?`).all(repoId);
  for (const p of scope) if (p.pr === pr.url && pinned(db, at, p.id, pr.url, why)) changed++;
  return (row.branch ? settle(db, at, actor, row.repo, row.branch, log, repoId, pr.url) : 0) + changed > 0;
}

/** Settles `repo`'s `branch` from current state (its PRs in `prs`, presence, refs) and `fresh`, the PR just read: only `fresh` gets a ref or a session claim's first link (as the one eligible PR); cached PRs are only handed to `verify` to read. A user's request passes the `repoId` it may act on. See docs/hub-api.md#pr-linking. Returns how many changes it made. */
export function settle(db: Database, at: number, actor: number, repo: string, branch: string, log: (m: string) => void, repoId?: number, fresh?: string, verify?: (url: string) => void) {
  // Worker branches link through their worker's own report.
  if (branch.startsWith("agent/")) return 0;
  const prs = db.query<{ url: string; state: string; draft: number; on_base: number; seen_at: number }, [string, string]>("SELECT url, state, draft, on_base, seen_at FROM prs WHERE lower(repo) = lower(?) AND branch = ? ORDER BY url").all(repo, branch);
  if (!prs.length) return 0;
  const inRepo = (id: number) => (repoId === undefined ? db.query("SELECT 1 FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.id = ? AND lower(r.slug) = lower(?)").get(id, repo) !== null : findTask(db, `T-${id}`)!.repo_id === repoId);
  let changed = 0;
  const bySession = db
    .query<{ id: number }, [string, string, number, number]>(`SELECT DISTINCT p.task_id AS id FROM presence p JOIN tasks t ON t.id = p.task_id JOIN identities i ON i.id = p.identity_id WHERE p.branch = ?1 AND lower(p.repo) = lower(?2) AND t.claimed_by = p.identity_id AND p.attempt_id = t.attempt_id AND p.last_seen_at > ?3 AND ${alive("?4")}`)
    .all(branch, repo, at - STALE_MS, at)
    .map((r) => r.id);
  const ticket = branchTicket(branch);
  const byTicket = ticket ? ticketRefs(repo, ticket).flatMap(([system, id]) => findTask(db, `${system}:${id}`)?.id ?? []) : [];
  const ids = [...new Set([...bySession, ...byTicket])].filter((id) => inRepo(id) && !CLOSED.includes(findTask(db, `T-${id}`)!.state)).sort((a, b) => a - b);
  if (ids.length > 1) log(`${repo}: branch ${branch} matches ${ids.map((id) => `T-${id}`).join(", ")}; not linked`);
  if (ids.length !== 1) return changed;
  const t = findTask(db, `T-${ids[0]}`)!;
  const attempt = (url: string, fn: () => unknown) => {
    try {
      fn();
      changed++;
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      log(`${url}: T-${t.id} not linked: ${e.message}`);
    }
  };
  // Only an open PR into the repo's merge base can be reviewed; GitHub allows one per head and base.
  const eligible = prs.filter((p) => p.state === "open" && !p.draft && p.on_base).map((p) => p.url);
  const session = sessionAttempt(db, t.attempt_id);
  const holds = session && HOLDING.includes(t.state) && bySession.includes(t.id);
  const first = holds && eligible.length === 1 ? eligible[0]! : undefined;
  const linking = holds && !(first && first === fresh);
  // Read fresh: an unowned PR, for its ref, and while the first link waits, each that could be it (one off the merge base hourly, for a changed `baseBranch`).
  if (verify) for (const p of prs) if (p.state === "open" && p.url !== fresh && (prOwner(db, p.url) === undefined || (linking && !p.draft && (p.on_base || p.seen_at < at - REREAD_MS)))) verify(p.url);
  if (first && first === fresh) attempt(first, () => report(db, at, t.claimed_by!, { taskId: t.id, attemptId: t.attempt_id!, fence: t.fence, outcome: "in_review", pr: first, branch }));
  // A ref only from the PR just read, never from a cached row.
  if (fresh && prs.some((p) => p.url === fresh && p.state === "open") && prOwner(db, fresh) !== t.id) attempt(fresh, () => linkRef(db, at, actor, t.id, { system: "pr", externalId: fresh, kind: "pr", url: fresh }));
  return changed;
}

/** Cached open PRs no task has a ref to, on a branch naming the ticket of a task not closed: a fresh read of one can link it. */
export const unlinked = (db: Database) =>
  db
    .query<{ url: string; repo: string; branch: string }, []>("SELECT url, repo, branch FROM prs WHERE state = 'open' AND branch IS NOT NULL AND branch NOT GLOB 'agent/*'")
    .all()
    .filter((p) => {
      const ticket = branchTicket(p.branch);
      return ticket && ticketRefs(p.repo, ticket).some(([system, id]) => !CLOSED.includes(findTask(db, `${system}:${id}`)?.state ?? "done")) && prOwner(db, p.url) === undefined;
    })
    .map((p) => p.url);

const queues = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier `serial` call for `w`'s tracker system, so a tracker read is applied before the next read of any source of that system starts and an older snapshot never lands after a newer one. */
export function serial<T>(w: Pick<Watch, "system">, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(w.system) ?? Promise.resolve()).then(fn);
  queues.set(w.system, run.catch(() => {}));
  return run;
}

export const BLOCKER_READS = 5;
export const BLOCKER_READ_MS = 15_000;

// A plugin's list answer: an array with no holes, all strings.
const stringList = (v: unknown): v is string[] => Array.isArray(v) && Array.from(v).every((x) => typeof x === "string");

// A plugin may reject with any value, even one whose coercion throws.
export const printable = (e: unknown) => {
  try {
    return String(e instanceof Error ? e.message : e);
  } catch {
    return "unprintable error";
  }
};

/** Reads the blockers of up to `BLOCKER_READS` claimable tasks' own tickets per tracker, never-read first by creation time with one slot kept for the least recently attempted re-read, through the source `route` sends each to, and a ticket's labels while the task has none (with its author, while none is stored); stores why each is held as `blocked` as each read settles (one with no answer in `ms` is unknown), and clears a ticket whose route has no `blockers` and needs no labels; `saved` runs for each task it clears. */
export async function readBlockers(db: Database, now: () => number, route: Route, log: (m: string) => void, ms = BLOCKER_READ_MS, saved: () => void = () => {}) {
  const start = now();
  const mark = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()!.id ?? 0;
  const failed = new Map<string, string>();
  const reads = [];
  const late = () => Bun.sleep(ms).then(() => Promise.reject(new Error(`no answer in ${ms < 1000 ? `${ms} ms` : `${ms / 1000} s`}`)));
  const save = (r: { id: number; was: string; system: string; b: string | null; l: string | null; title?: string | null; author?: string | null }) => {
    const by = r.author ? userKey(r.system, r.author) : null;
    // An event since the pass began (a reopen) keeps the mark, and labels, title and author only fill an empty slot, as a listing during the read is newer.
    if (db.run("UPDATE tasks SET blocked = ?1, blocked_at = ?2, labels = ifnull(labels, ?3), title = iif(labels IS NULL AND title = ?7, ifnull(?6, title), title), author_tracker = iif(author_id IS NULL AND ?9 IS NOT NULL, ?8, author_tracker), author_id = ifnull(author_id, ?9) WHERE id = ?4 AND NOT EXISTS (SELECT 1 FROM events WHERE subject_type = 'task' AND subject_id = ?4 AND id > ?5)", [r.b, now(), r.l, r.id, mark, r.title ?? null, r.was, r.system, by]).changes && r.b === null) saved();
    if (r.b?.startsWith("blockers unknown: ")) failed.set(r.system, r.b);
  };
  // A pass waits for every started read and its save attempt to settle, even if setup or another save fails, so no newer pass runs under an older write.
  try {
    const rows = db.query<{ id: number; repo: string; title: string; labels: string | null; read: number }, []>(`SELECT id, (SELECT slug FROM repos WHERE id = repo_id) AS repo, title, labels, blocked_at IS NOT NULL AS read FROM tasks WHERE ${CLAIMABLE} AND id IN (SELECT task_id FROM external_refs WHERE kind = 'ticket') ORDER BY ifnull(blocked_at, created_at), id`).all().map((t) => ({ ...t, r: safeRouted(db, route, t.id)! }));
    const unrouted = ({ labels, r }: (typeof rows)[number]) => !("error" in r) && (!r.hit || (!r.hit.tracker.blockers && labels !== null));
    const queued = new Map<string, { fresh: number[]; old: number[] }>();
    for (const t of rows) {
      if (unrouted(t)) continue;
      const q = queued.get(t.r.ref.system) ?? { fresh: [], old: [] };
      queued.set(t.r.ref.system, q);
      (t.read ? q.old : q.fresh).push(t.id);
    }
    // Never-read tickets take every slot but one, kept for the least recently attempted re-read; a group's spare slots go to the other.
    const picked = new Set<number>();
    for (const { fresh, old } of queued.values()) {
      const n = Math.min(fresh.length, BLOCKER_READS - Math.min(1, old.length));
      for (const id of [...fresh.slice(0, n), ...old.slice(0, BLOCKER_READS - n)]) picked.add(id);
    }
    for (const t of rows) {
      const { id, title, labels, r } = t;
      if (unrouted(t)) {
        if (db.run("UPDATE tasks SET blocked = NULL, blocked_at = ? WHERE id = ? AND blocked IS NOT NULL", [start, id]).changes) saved();
        continue;
      }
      if (!picked.has(id)) continue;
      const hit = r.hit;
      const own = r.ref;
      const ticket = "error" in r ? Promise.reject(r.error) : (hit!.ticket.repo ?? t.repo) !== t.repo ? Promise.reject(new Error(`its ticket is in ${hit!.ticket.repo}`)) : Promise.resolve(hit!.ticket);
      const seen = labels === null ? ticket.then((x) => hit!.tracker.view(x)).then((v) => (stringList(v?.labels) ? { l: JSON.stringify(v.labels), title: typeof v.title === "string" && v.title.trim() ? v.title : null, author: typeof v.authorId === "string" && v.authorId ? v.authorId : null } : Promise.reject(new Error("not a list of labels")))) : null;
      const why = ticket
        .then((x) => (hit!.tracker.blockers ? hit!.tracker.blockers(x) : []))
        .then((b) => {
          if (!stringList(b)) throw new Error("not a list of blocker ids");
          return b.length ? `blocked by ${Array.from(b).sort().join(", ")}` : null;
        });
      const read = Promise.race([Promise.all([why, seen]), late()]).then(([b, v]) => ({ b, l: v?.l ?? null, title: v?.title, author: v?.author }), (e) => ({ b: `blockers unknown: ${printable(e)}`, l: null }));
      reads.push(read.then((r) => save({ id, was: title, system: own.system, ...r })));
    }
  } finally {
    await Promise.allSettled(reads);
    for (const [system, why] of failed) log(`${system}: a blocker read failed (${why}); its tasks wait`);
  }
  await Promise.all(reads);
}

/** One poll from the stored cursor, applied with `apply`. */
export const poll = (db: Database, now: () => number, w: Watch, log: (m: string) => void) =>
  serial(w, async () => {
    const cursor = db.query<{ cursor: string }, [string]>("SELECT cursor FROM tracker_cursors WHERE adapter_id = ?").get(w.adapter)?.cursor;
    const readAt = now();
    const seen = await w.tracker.changes!(cursor, readAt);
    // The cursor moves in the same transaction as the changes, so a hub that dies first polls the same window again.
    return tx(db, () => {
      const at = now();
      const changed = apply(db, at, w, seen, log, readAt);
      db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at", [w.adapter, seen.cursor, at]);
      return changed;
    });
  });
