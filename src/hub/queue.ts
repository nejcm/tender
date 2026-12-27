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
const CHECK_MS = 60_000;
// Runners get this long to be heard once the hub starts, wakes or its clock moves.
const SETTLE_MS = 15 * 60_000;
const MAX_GAP = 5 * 60_000;

// The hub does not know which runners take intake runs, and none takes a planner.
function waiting(db: Database, repos: string[]) {
  // All but the body, which no check reads and which would be most of the cost.
  const columns = db.query<{ list: string }, []>("SELECT group_concat('t.' || name) AS list FROM pragma_table_info('tasks') WHERE name <> 'body'").get()!.list;
  return db
    .query<Waiting, [number, string, string, string]>(
      `SELECT ${columns}, r.slug, max(t.updated_at, ifnull((SELECT max(d.updated_at) FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = t.id), 0)) AS since FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE ${CLAIMABLE} AND t.kind NOT IN (?3, ?4) AND ${IN_SCOPE} ORDER BY since, t.id`,
    )
    .all(...scoped(repos), INTAKE_KIND, PLANNER);
}

function holder(db: Database, at: number, { pace, ticketHold }: Deps) {
  // `paced` counts a repo's whole PR load, the same for each of its tasks but a feedback round, so it is counted once.
  const full = new Map<string, boolean>();
  return (t: Waiting) => {
    const counted = t.reserved_for === null && t.feedback === null;
    const known = counted ? full.get(t.slug) : undefined;
    if (known) return true;
    const p = pace(t.slug);
    const by = holds(db, at, t, { pace: known === false ? { ...p, maxInReview: undefined } : p, ticketHold });
    if (counted && known === undefined) full.set(t.slug, by.some((r) => r.code === "backpressure"));
    return by.length > 0;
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

// The hub's own read position marks a repo whose alert was sent and still lasts, so a restart does not repeat it.
const SENT = "no_runner:";

function alertNoRunner(db: Database, at: number, ready: Waiting[], cut: number) {
  const all = claimers(db, at, 0, cut);
  // As in `why`: a reserved task waits for its owner's session, which calls only when used, so a live token is enough.
  const [heard, live] = [all.filter((c) => c.last_seen_at > cut), all.filter((c) => c.live)];
  const stuck = new Map<string, Waiting[]>();
  for (const t of ready) {
    const refused = refuser(db, t, t.slug);
    if ((t.reserved_for === null ? heard : live).some((c) => refused(c)?.length === 0)) continue;
    const same = stuck.get(t.slug);
    if (same) same.push(t);
    else stuck.set(t.slug, [t]);
  }
  return tx(db, () => {
    const sent = new Set(db.query<{ scope: string }, []>(`SELECT scope FROM read_positions WHERE identity_id = 0 AND scope GLOB '${SENT}*'`).all().map((r) => r.scope.slice(SENT.length)));
    for (const repo of sent) if (!stuck.has(repo)) db.run("DELETE FROM read_positions WHERE identity_id = 0 AND scope = ?", [SENT + repo]);
    let alerted = false;
    for (const [repo, [t, ...more]] of stuck) {
      if (sent.has(repo)) continue;
      const who = t!.reserved_for ?? authorOf(db, t!).human ?? db.query<{ id: number }, []>("SELECT id FROM identities WHERE kind = 'human' AND disabled_at IS NULL ORDER BY id LIMIT 1").get()?.id;
      if (who === undefined) continue;
      alert(db, at, who, t!.id, "no_runner", { hours: NO_RUNNER_HOURS, more: more.length, ...(t!.reserved_for !== null && { reserved: true }) }, `T-${t!.id}@${at}`);
      db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (0, ?, ?)", [SENT + repo, t!.id]);
      alerted = true;
    }
    return alerted;
  });
}

/** Call it often: it checks once a minute, and alerts only once runners had time to reconnect. True when it alerted. */
export function noRunnerCheck(db: Database, deps: Deps, elapsed = () => performance.now()) {
  let settling = elapsed();
  let last: { up: number; at: number } | undefined;
  // When each task was last seen held: a hold's end changes no stored time, and the 24 hours start again there.
  const heldAt = new Map<number, number>();
  return (at: number) => {
    const up = elapsed();
    if (last && up - last.up < CHECK_MS) return false;
    if (last && (at < last.at || at - last.at > MAX_GAP)) settling = up;
    last = { up, at };
    const cut = at - NO_RUNNER_HOURS * 3_600_000;
    const held = holder(db, at, deps);
    const ready = waiting(db, ["*"]).filter((t) => {
      if (held(t)) heldAt.set(t.id, at);
      return Math.max(t.since, heldAt.get(t.id) ?? 0) <= cut;
    });
    for (const [id, was] of heldAt) if (was <= cut) heldAt.delete(id);
    return up - settling >= SETTLE_MS && alertNoRunner(db, at, ready, cut);
  };
}
