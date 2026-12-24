import type { Database } from "bun:sqlite";
import { append } from "../db";
import { matchesAny } from "../review/glob";
import { clean } from "../util";
import { CUT, fixed, OBSERVED_MS, overlapping } from "./areas";
import { STALE_MS } from "./presence";
import { inSet } from "./tasks";
import { CLOSED } from "../protocol";

// A developer's session (`s:<node>/<ref>`, whatever task it is on), a worker's current attempt (`w:<attempt>`), or an interactive claim with no reported session (`T-<n>`).
type Unit = { key: string; task: number | null; holder: number; ref?: string; attempt?: number };
type Row = { unit: Unit; source: number; paths: string[]; truncated: number; globs?: string[] };
type Pair = { a: Unit; b: Unit; shared: Set<string>; truncated: number; sources: Map<string, Set<number>> };

/** What a receiving session or worker task (`to`) shares with one counterpart (`other`): another task, or a session with no task; a worker's counterpart is always the session. */
export type Overlap = { to: Unit; other: string; task: number | null; withs: Unit[]; sources: number[]; files: string | null; dirs: string[]; tops: string[] };

// An interactive claim with no reported session may be the claim of any session of its node, so it never overlaps them.
const ownClaim = (claim: Unit, u: Unit) => !claim.ref && !claim.attempt && u.holder === claim.holder;
const isDir = (p: string) => p.endsWith("/");
const ancestors = (p: string) => [...p.slice(0, -1).matchAll(/\//g)].map((m) => p.slice(0, m.index + 1)).slice(1);
const dir = (p: string) => p.slice(1, p.lastIndexOf("/") + 1) || "./";
const top = (p: string) => (p.indexOf("/", 1) > 0 ? `${p.slice(1, p.indexOf("/", 1))}/` : "./");
const memo = <K, V>(f: (k: K) => V) => {
  const known = new Map<K, V>();
  return (k: K) => {
    const v = known.get(k);
    if (v !== undefined || known.has(k)) return v!;
    const made = f(k);
    known.set(k, made);
    return made;
  };
};

function rows(db: Database, at: number, repoId: number) {
  const units = new Map<string, Unit>();
  const unit = (u: Unit) => {
    const o = units.get(u.key);
    if (!o) return units.set(u.key, u), u;
    o.task ??= u.task;
    return o;
  };
  const open = `t.state NOT IN ${inSet(CLOSED)}`;
  // A `**` row is an observed report's fallback: it says nothing about which files. A session's report older than its fresh presence on another task, and a worker clone's report from an attempt that is no longer the task's current one, are skipped.
  const seen = db
    .query<{ holder: number; ref: string | null; task: number | null; attempt: number | null; paths: string; truncated: number | null }, [number, number]>(
      `SELECT a.holder_id AS holder, a.session_ref AS ref, iif(${open}, t.id, NULL) AS task, x.id AS attempt, a.paths, a.truncated FROM areas a LEFT JOIN tasks t ON t.id = a.observed_task LEFT JOIN attempts x ON a.session_ref IS NULL AND x.id = a.observed_attempt AND x.id = t.attempt_id AND x.agent_id = a.holder_id AND x.ended_at IS NULL LEFT JOIN presence p ON p.identity_id = a.holder_id AND p.session_ref = a.session_ref AND p.last_seen_at > ?2 - ${STALE_MS} WHERE a.repo_id = ?1 AND a.source = 'observed' AND a.released_at IS NULL AND a.expires_at > ?2 AND a.paths <> '["/**"]' AND (a.session_ref IS NULL OR p.last_seen_at IS NULL OR p.last_seen_at < a.expires_at - ${OBSERVED_MS} OR p.task_id IS a.observed_task) ORDER BY a.id`,
    )
    .all(repoId, at)
    .flatMap((r) => (r.ref === null && (r.task === null || r.attempt === null) ? [] : [{ unit: unit(r.ref === null ? { key: `w:${r.attempt}`, task: r.task, holder: r.holder, attempt: r.attempt! } : { key: `s:${r.holder}/${r.ref}`, task: r.task, holder: r.holder, ref: r.ref }), source: r.holder, paths: JSON.parse(r.paths) as string[], truncated: r.truncated ?? 0 }]));
  // An interactive claim's area belongs to the one session its claimant last reported holding it, while that report is fresh and no newer report puts the session on another task.
  const declared = db
    .query<{ task: number; attempt: number; agent: number; interactive: number; node: number | null; ref: string | null; paths: string }, [number, number]>(
      `SELECT a.task_id AS task, x.id AS attempt, x.agent_id AS agent, ifnull(x.session, 0) AS interactive, p.identity_id AS node, p.session_ref AS ref, a.paths FROM areas a JOIN attempts x ON x.id = a.holder_id JOIN tasks t ON t.id = a.task_id LEFT JOIN presence p ON x.session AND p.rowid = (SELECT rowid FROM presence WHERE identity_id = x.agent_id AND attempt_id = x.id AND task_id = a.task_id AND last_seen_at > ?2 - ${STALE_MS} ORDER BY last_seen_at DESC, session_ref LIMIT 1) WHERE a.repo_id = ?1 AND a.source = 'declared' AND a.holder_type = 'attempt' AND a.released_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?2) AND ${open} ORDER BY a.id`,
    )
    .all(repoId, at)
    .map((r) => {
      const key = `s:${r.node}/${r.ref}`;
      const held = r.ref !== null && (!units.has(key) || units.get(key)!.task === r.task);
      return {
        unit: unit(held ? { key, task: r.task, holder: r.node!, ref: r.ref! } : r.interactive ? { key: `T-${r.task}`, task: r.task, holder: r.agent } : { key: `w:${r.attempt}`, task: r.task, holder: r.agent, attempt: r.attempt }),
        source: held ? r.node! : r.agent,
        paths: [],
        truncated: 0,
        globs: JSON.parse(r.paths) as string[],
      };
    });
  return { seen, declared };
}

/** Each receiver's overlap with each counterpart in the repo, from the stored reports and claims alone, so the order nodes report in does not change it. */
function pairs(db: Database, at: number, repoId: number) {
  const { seen, declared } = rows(db, at, repoId);
  const exact = new Map<string, Row[]>();
  for (const r of seen) for (const p of r.paths) exact.get(p)?.push(r) ?? exact.set(p, [r]);
  const over = new Map([...exact.keys()].map((p) => [p, ancestors(p).filter((d) => exact.has(d))]));
  const under = new Map<string, Set<Row>>();
  for (const r of seen) for (const p of r.paths) for (const d of over.get(p)!) under.get(d)?.add(r) ?? under.set(d, new Set([r]));
  const claims = declared.map((g) => ({ row: g, globs: g.globs!, meets: overlapping(g.globs!) }));
  // The rows holding directory `d` or one over it, from the one next over it, so nested ones are not joined again for each path.
  const upTo = memo((d: string): Set<Row> => new Set([...(over.get(d)!.length ? upTo(over.get(d)!.at(-1)!) : []), ...exact.get(d)!]));
  // Every row holding a path that meets `p`; the paths under or over it are counted from their own rows.
  const meeting = memo((p: string) => {
    const start = fixed(p);
    const claimed = claims.filter((c) => (isDir(p) ? c.meets(start) : matchesAny(c.globs, p.slice(1))));
    return [...new Set([...exact.get(p)!, ...(under.get(p) ?? []), ...over.get(p)!.slice(-1).flatMap((d) => [...upTo(d)]), ...claimed.map((c) => c.row)])];
  });
  const out = new Map<string, Pair>();
  const pair = (x: Row, y: Row) => {
    const [a, b] = [x.unit, y.unit].sort((u, v) => (u.key < v.key ? -1 : 1)) as [Unit, Unit];
    if (a === b || (a.task !== null && a.task === b.task) || (a.task === null && b.task === null) || (!a.ref && !b.ref) || ownClaim(a, b) || ownClaim(b, a)) return;
    const k = `${a.key}\n${b.key}`;
    const p = out.get(k) ?? (out.set(k, { a, b, shared: new Set(), truncated: 0, sources: new Map([[a.key, new Set()], [b.key, new Set()]]) }), out.get(k)!);
    p.truncated |= x.truncated | y.truncated;
    p.sources.get(x.unit.key)!.add(x.source);
    p.sources.get(y.unit.key)!.add(y.source);
    return p.shared;
  };
  for (const r of seen) {
    const shared = memo((o: Row) => pair(r, o));
    for (const p of r.paths) for (const o of meeting(p)) shared(o)?.add(p);
  }
  const groups = new Map<string, { to: Unit; other: string; task: number | null; withs: Unit[]; shared: Set<string>; truncated: number; sources: Set<number> }>();
  for (const p of out.values())
    for (const [to, w] of [
      [p.a, p.b],
      [p.b, p.a],
    ] as const) {
      if (!to.ref && !to.attempt) continue;
      const other = to.ref && w.task !== null ? `T-${w.task}` : w.key;
      const k = `${to.key}|${other}`;
      const g = groups.get(k) ?? (groups.set(k, { to, other, task: to.ref ? w.task : null, withs: [], shared: new Set(), truncated: 0, sources: new Set() }), groups.get(k)!);
      g.withs.push(w);
      for (const s of p.shared) g.shared.add(s);
      g.truncated |= p.truncated;
      for (const s of p.sources.get(w.key)!) g.sources.add(s);
    }
  return [...groups.values()].map(({ shared: set, truncated, sources, ...g }): Overlap => {
    const shared = [...set];
    const count = new Map<string, number>();
    for (const s of shared) count.set(dir(s), (count.get(dir(s)) ?? 0) + 1);
    const dirs = [...count].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 3).map(([d]) => clean(d));
    // A directory entry (git folds a new untracked one) is not a file, so with none concrete the notice names the directories only, as it does when the hub's cut left the count unknown.
    const files = shared.filter((s) => !isDir(s)).length;
    return { ...g, sources: [...sources], files: truncated & CUT.node ? "100+" : files && !truncated ? String(files) : null, dirs, tops: [...new Set(shared.map(top))].sort() };
  });
}

const humans = (db: Database) => memo((id: number) => db.query<{ id: number | null; name: string | null }, [number]>("SELECT h.id, h.name FROM identities i LEFT JOIN identities h ON h.id = iif(i.kind = 'human', i.id, i.owner_id) WHERE i.id = ?").get(id) ?? { id: null, name: null });
const named = (db: Database, id: number) => db.query<{ name: string; owner: string | null }, [number]>("SELECT i.name, o.name AS owner FROM identities i LEFT JOIN identities o ON o.id = i.owner_id WHERE i.id = ?").get(id)!;
const slug = (db: Database, repoId: number) => db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(repoId)!.slug;
const by = (human: ReturnType<typeof humans>, o: Overlap) => [...new Set(o.withs.map((w) => human(w.holder).name).filter((n) => n !== null))].join(", ") || null;

// The top-level directories receiver `to` was told of, by counterpart. The `|` keys never contain `|` (task ids, node ids, session refs), so `}` (one past it) ends the prefix's range.
const told = (db: Database, repo: string, to: string) => {
  const tops = new Map<string, Set<string>>();
  for (const { once } of db.query<{ once: string }, [string, string, string]>("SELECT once FROM events WHERE kind = 'task.overlap' AND repo = ? AND ticket = '' AND once >= ? AND once < ?").all(repo, `${to}|`, `${to}}`)) {
    const end = once.indexOf("|", to.length + 1);
    const other = once.slice(to.length + 1, end);
    for (const t of JSON.parse(once.slice(end + 1)) as string[]) tops.get(other)?.add(t) ?? tops.set(other, new Set([t]));
  }
  return tops;
};

/** Appends `task.overlap` (with its repo, so the feed scopes it) to each receiving session's node, or worker task's agent, in the repos `repoIds` not yet told of that counterpart in each top-level directory; it carries who reported the counterpart and the trust that gives, so the node holds another human's as it holds their agents' messages. A worker hears only of a session's paths, as its status shows them, with its attempt so a later attempt's ticket does not take it. */
export function notice(db: Database, at: number, repoIds: number[]) {
  const human = humans(db);
  const name = memo((id: number) => named(db, id));
  for (const repoId of new Set(repoIds)) {
    const repo = slug(db, repoId);
    // Read before this call's own notices, each of another receiver or counterpart.
    const heard = memo((to: string) => told(db, repo, to));
    for (const o of pairs(db, at, repoId)) {
      // A counterpart session's notices from before it bound to its task count too.
      const known = [o.other, ...o.withs.filter((w) => w.ref).map((w) => w.key)].flatMap((k) => heard(o.to.key).get(k) ?? []);
      if (o.tops.every((t) => known.some((k) => k.has(t)))) continue;
      const mine = human(o.to.holder).id;
      // A worker's session names the paths its clone reports.
      const trust = mine != null && o.withs.every((w) => !w.attempt) && o.sources.every((s) => human(s).id === mine) ? "local-agent" : "cloud-agent";
      const names = o.sources.map(name);
      const facts = { files: o.files, dirs: o.dirs, tops: o.tops, trust };
      append(db, {
        at,
        actorId: o.sources[0]!,
        kind: "task.overlap",
        subjectType: "identity",
        subjectId: o.to.holder,
        payload: o.to.ref
          ? { task: `T-${(o.to.task ?? o.task)!}`, session: o.to.ref, with: o.task === null ? null : `T-${o.task}`, by: by(human, o), from: names.map((n) => (n.owner ? `${n.name} via ${n.owner}` : n.name)).join(", "), ...facts }
          : { task: `T-${o.to.task!}`, attempt: o.to.attempt, from: names.map((n) => n.name).join(", "), ...facts },
        once: `${o.to.key}|${o.other}|${JSON.stringify(o.tops)}`,
        repo,
      });
    }
  }
}

/** The current overlaps of the sessions of nodes `holders` in the repos `repoIds`, for `status`. */
export function overlapsOf(db: Database, at: number, holders: number[], repoIds: number[]) {
  const human = humans(db);
  return repoIds.flatMap((repoId) => {
    const repo = slug(db, repoId);
    return pairs(db, at, repoId)
      .filter((o) => o.to.ref && holders.includes(o.to.holder))
      .map((o) => ({ session: o.to.ref!, repo, task: o.to.task === null ? null : `T-${o.to.task}`, other: o.task === null ? null : `T-${o.task}`, by: by(human, o), files: o.files, dirs: o.dirs }));
  });
}
