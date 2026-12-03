import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { forgeOf } from "../forges";
import type { PrFeed, SeenPr } from "../forges/forge";
import { branchTicket, ticketRefs } from "../trackers";
import type { Changes, Tracker } from "../types";
import { trackerAnswer } from "./asks";
import { createIdentity, HubError, trustOf } from "./auth";
import { fromHub } from "./outbox";
import { STALE_MS } from "./presence";
import { CLOSED, findTask, follow, HOLDING, inSet, linkRef, pinned, prOwner, propose, report, reservedId, REVIEWING, unmergeable } from "./tasks";

export const POLL_MS = 20_000;

type Intake = Changes & { prs?: SeenPr[] };
/** A tracker source, or a forge's PR feed, the hub polls: `adapter` names its cursor and its identity, `system` its refs. Only a `forge` watch's PRs (`prs`, `pr`) are taken, so a plugin's never are. */
export type Watch = {
  adapter: string;
  system: string;
  tracker: Pick<Tracker, "verifyWebhook"> & Partial<Pick<PrFeed, "pr">> & { changes?(cursor?: string, at?: number): Promise<Intake & { cursor: string }>; webhook?(req: Request): Promise<{ delivery: string; changes(): Promise<Intake> }> };
  forge?: boolean;
};

/** The `adapter` identity a source writes as, created on first use. */
export const adapterIdentity = (db: Database, at: number, name: string) =>
  db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE kind = 'adapter' AND owner_id IS NULL AND name = ?").get(name)?.id ?? createIdentity(db, at, "adapter", name);

/** Applies `seen` inside the caller's transaction: a ready ticket without a task gets one, a known ticket's task follows the tracker, and comments not written by the hub are added to their task with the author's trust (one by the owner answers its open question). Returns how many changes it made. */
export function apply(db: Database, at: number, w: Pick<Watch, "adapter" | "system" | "forge">, seen: Intake, log: (m: string) => void) {
  const actor = adapterIdentity(db, at, w.adapter);
  let changed = 0;
  for (const t of seen.tickets) {
    if (reservedId(w.system, t.externalId)) {
      log(`${w.adapter}: ${t.externalId} skipped: T-<n> names a hub task`);
      continue;
    }
    try {
      const task = findTask(db, `${w.system}:${t.externalId}`);
      const to = t.state === "closed" ? "closed" : t.otherAssignee ? "taken" : t.state === "ready" ? "ready" : undefined;
      if (task) {
        if (to && follow(db, at, actor, task.id, to)) changed++;
      } else if (to === "ready" && propose(db, at, actor, { repo: t.repo ?? "", title: t.title, body: t.body, refs: [{ system: w.system, externalId: t.externalId, kind: "ticket", url: t.url }] }).result === "created") changed++;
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
    const trust = c.authorId ? trustOf(db, w.system, c.authorId) : "other";
    append(db, { at, actorId: actor, kind: "task.tracker_comment", subjectType: "task", subjectId: task.id, payload: { comment_id: c.id, author: c.author ?? null, trust, body: c.body, created_at: c.createdAt }, once });
    trackerAnswer(db, at, w.system, task.id, c);
    changed++;
  }
  if (w.forge) for (const pr of seen.prs ?? []) if (linkPr(db, at, actor, pr, log)) changed++;
  return changed;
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
    .query<{ id: number }, [string, string, number]>("SELECT DISTINCT p.task_id AS id FROM presence p JOIN tasks t ON t.id = p.task_id WHERE p.branch = ? AND lower(p.repo) = lower(?) AND t.claimed_by = p.identity_id AND p.attempt_id = t.attempt_id AND p.last_seen_at > ?")
    .all(branch, repo, at - STALE_MS)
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
  const session = t.attempt_id !== null && db.query("SELECT 1 FROM attempts WHERE id = ? AND session = 1").get(t.attempt_id) !== null;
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

const queues = new WeakMap<Watch, Promise<unknown>>();

/** Runs `fn` after every earlier `serial` call for `w`, so a tracker read is applied before the next read starts and an older snapshot never lands after a newer one. */
export function serial<T>(w: Watch, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(w) ?? Promise.resolve()).then(fn);
  queues.set(w, run.catch(() => {}));
  return run;
}

/** One poll from the stored cursor, applied with `apply`. */
export const poll = (db: Database, now: () => number, w: Watch, log: (m: string) => void) =>
  serial(w, async () => {
    const cursor = db.query<{ cursor: string }, [string]>("SELECT cursor FROM tracker_cursors WHERE adapter_id = ?").get(w.adapter)?.cursor;
    const seen = await w.tracker.changes!(cursor, now());
    // The cursor moves in the same transaction as the changes, so a hub that dies first polls the same window again.
    return tx(db, () => {
      const at = now();
      const changed = apply(db, at, w, seen, log);
      db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at", [w.adapter, seen.cursor, at]);
      return changed;
    });
  });
