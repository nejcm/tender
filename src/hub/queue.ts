import type { Database } from "bun:sqlite";
import { tx } from "../db";
import { type HubStatus, INTAKE_KIND, PLANNER } from "../protocol";
import type { Caller, HubError, Scopes } from "./auth";
import { POOL_SHOWN } from "./pools";
import { IN_SCOPE, scoped } from "./presence";
import { authorOf } from "./routing";
import { alert, AWAITING, CLAIMABLE, HOLDING, inSet, type Pace, type Task } from "./tasks";
import { claimers, holds, refuser } from "./why";

type Deps = { pace: (repo: string) => Pace; ticketHold: (t: Task) => HubError | undefined };
type Waiting = Task & { slug: string; since: number };

export const NO_RUNNER_HOURS = 24;
const NO_RUNNER_MS = NO_RUNNER_HOURS * 3_600_000;
const CHECK_MS = 60_000;
// Runners get this long to be heard once the hub starts, wakes or its clock moves.
const SETTLE_MS = 15 * 60_000;
const MAX_GAP = 5 * 60_000;

// The hub does not know which runners take intake runs, and none takes a planner.
const waiting = (db: Database, repos: string[]) =>
  db
    .query<Waiting, [number, string, string, string]>(
      `SELECT t.*, r.slug, max(t.updated_at, ifnull((SELECT max(d.updated_at) FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = t.id), 0)) AS since FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE ${CLAIMABLE} AND t.kind NOT IN (?3, ?4) AND ${IN_SCOPE}`,
    )
    .all(...scoped(repos), INTAKE_KIND, PLANNER)
    // Not in SQL, whose sort copies every body.
    .sort((a, b) => a.since - b.since || a.id - b.id);

const PACING = ["backpressure", "staggered"];

function holder(db: Database, at: number, { pace, ticketHold }: Deps) {
  // `paced` counts a repo's whole PR load, the same for each of its tasks but a feedback round, so it is counted once.
  const full = new Map<string, boolean>();
  return (t: Waiting) => {
    const counted = t.reserved_for === null && t.feedback === null;
    const known = counted ? full.get(t.slug) : undefined;
    const p = pace(t.slug);
    // A failed read pauses the clock as pacing does: it says nothing about the ticket, and the next pass reads again.
    const unknown = t.reserved_for === null && !!t.blocked?.startsWith("blockers unknown: ");
    const by = holds(db, at, unknown ? { ...t, blocked: null } : t, { pace: known === undefined ? p : { ...p, maxInReview: undefined }, ticketHold });
    if (counted && known === undefined) full.set(t.slug, by.some((r) => r.code === "backpressure"));
    if (by.some((r) => !PACING.includes(r.code))) return "own";
    return known || unknown || by.length ? "paced" : undefined;
  };
}

/** What waits for a runner in the caller's repos, and what each pool it may see could take of that, live instances or not. */
export function queue(db: Database, at: number, c: Pick<Caller, "identityId" | "scopes">, deps: Deps): NonNullable<HubStatus["queue"]> {
  const pools = db
    .query<{ name: string; owner: string; owner_id: number; scopes: string; running: number }, [number, string, number]>(
      `SELECT p.name, o.name AS owner, p.owner_id, p.scopes, (SELECT count(*) FROM tasks JOIN identities i ON i.id = tasks.claimed_by JOIN repos r ON r.id = tasks.repo_id WHERE i.pool_id = p.id AND (state IN ${inSet(HOLDING)} OR ${AWAITING}) AND ${IN_SCOPE}) AS running FROM pools p JOIN identities o ON o.id = p.owner_id WHERE p.revoked_at IS NULL AND ${POOL_SHOWN} ORDER BY p.name`,
    )
    .all(...scoped(c.scopes.repos), c.identityId)
    .map((p) => ({ ...p, pool: p.name, scopes: JSON.parse(p.scopes) as Scopes, accept: null, unclaimed: 0 }));
  const repos = new Map<string, { ready: number; oldest_ready_ms: number }>();
  const held = holder(db, at, deps);
  for (const t of waiting(db, c.scopes.repos)) {
    if (t.reserved_for !== null || held(t)) continue;
    const repo = repos.get(t.slug);
    if (repo) repo.ready++;
    else repos.set(t.slug, { ready: 1, oldest_ready_ms: Math.max(0, at - t.since) });
    const refused = refuser(db, t, t.slug);
    for (const p of pools) if (refused(p)?.length === 0) p.unclaimed++;
  }
  return { repos: Object.fromEntries(repos), pools: Object.fromEntries(pools.map((p) => [p.name, { unclaimed: p.unclaimed, running: p.running }])) };
}

// The hub's own read position marks a repo whose alert was sent and still lasts, with the task it named, so a restart does not repeat it.
const SENT = "no_runner:";
const sentTo = (db: Database) => new Map(db.query<{ scope: string; event_id: number }, []>(`SELECT scope, event_id FROM read_positions WHERE identity_id = 0 AND scope GLOB '${SENT}*'`).all().map((r) => [r.scope.slice(SENT.length), r.event_id]));

type Stuck = { t: Waiting; held: boolean };

function alertNoRunner(db: Database, at: number, stuck: Map<string, Stuck[]>, sent: Map<string, number>) {
  return tx(db, () => {
    for (const repo of sent.keys()) if (!stuck.has(repo)) db.run("DELETE FROM read_positions WHERE identity_id = 0 AND scope = ?", [SENT + repo]);
    let alerted = false;
    for (const [repo, tasks] of stuck) {
      const [t, ...more] = tasks.flatMap((x) => (x.held ? [] : [x.t]));
      if (!t || sent.has(repo)) continue;
      const who = t.reserved_for ?? authorOf(db, t).human ?? db.query<{ id: number }, []>("SELECT id FROM identities WHERE kind = 'human' AND disabled_at IS NULL ORDER BY id LIMIT 1").get()?.id;
      if (who === undefined) continue;
      alert(db, at, who, t.id, "no_runner", { hours: NO_RUNNER_HOURS, more: more.length, ...(t.reserved_for !== null && { reserved: true }) }, `T-${t.id}@${at}`);
      db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (0, ?, ?)", [SENT + repo, t.id]);
      alerted = true;
    }
    return alerted;
  });
}

/** Call it often: it checks once a minute, and alerts only once runners had time to reconnect. True when it alerted. */
export function noRunnerCheck(db: Database, deps: Deps, elapsed = () => performance.now()) {
  let settling = elapsed();
  let last: { up: number; at: number } | undefined;
  // How long each waiting task has waited in vain since its last change or the last call (`seen`) of a runner that may take it.
  let clocks = new Map<number, { since: number; seen: number; waited: number }>();
  return (at: number) => {
    const up = elapsed();
    if (last && up - last.up < CHECK_MS) return false;
    if (last && (at < last.at || at - last.at > MAX_GAP)) settling = up;
    const step = last ? up - last.up : 0;
    last = { up, at };
    const all = claimers(db, at, 0, at - NO_RUNNER_MS);
    const held = holder(db, at, deps);
    const sent = sentTo(db);
    const next: typeof clocks = new Map();
    const stuck = new Map<string, Stuck[]>();
    for (const t of waiting(db, ["*"])) {
      const refused = refuser(db, t, t.slug);
      const able = (c: (typeof all)[number]) => refused(c)?.length === 0;
      const seen = t.reserved_for === null ? Math.max(0, ...all.filter(able).map((c) => c.last_seen_at)) : 0;
      const hold = held(t);
      const was = clocks.get(t.id);
      // Pacing comes and goes with the repo's other work, so it only stops the clock; first seen held, a task may have been held all along, unless its alert was sent.
      let waited = was ? was.waited + (hold ? 0 : step) : hold && sent.get(t.slug) !== t.id ? 0 : Infinity;
      // Once the wall clock is set back, a token records no new call until its last one is past, so its runner counts as heard till then.
      if (was?.since !== t.since || was.seen !== seen || seen > at) waited = Math.min(waited, Math.max(0, at - Math.max(t.since, seen)));
      if (hold === "own") waited = 0;
      next.set(t.id, { since: t.since, seen, waited });
      // As in `why`: a reserved task waits for its owner's session, which calls only when used, so a live token is enough.
      if (waited < NO_RUNNER_MS || (t.reserved_for !== null && all.some((c) => c.live && able(c)))) continue;
      const same = stuck.get(t.slug);
      if (same) same.push({ t, held: !!hold });
      else stuck.set(t.slug, [{ t, held: !!hold }]);
    }
    clocks = next;
    return up - settling >= SETTLE_MS && alertNoRunner(db, at, stuck, sent);
  };
}
