import type { Database } from "bun:sqlite";
import type { Task } from "./tasks";

/** SQL: task `t` is of one of the JSON `kinds` and carries one of the JSON `labels` (any case); a NULL parameter allows any. */
export const IN_SCOPE = (kinds: string, labels: string) =>
  `(${kinds} IS NULL OR t.kind IN (SELECT value FROM json_each(${kinds}))) AND (${labels} IS NULL OR EXISTS (SELECT 1 FROM json_each(t.labels) l WHERE lower(l.value) IN (SELECT lower(value) FROM json_each(${labels}))))`;
/** Whether a runner scoped to `kinds` and `labels` may claim `t`, as `IN_SCOPE` says; a task whose labels the hub has not read carries none. */
export const inScopes = (t: Pick<Task, "kind" | "labels">, s: { kinds?: string[]; labels?: string[] }) => {
  const has = (JSON.parse(t.labels ?? "[]") as string[]).map((l) => l.toLowerCase());
  return (!s.kinds || s.kinds.includes(t.kind)) && (!s.labels || s.labels.some((l) => has.includes(l.toLowerCase())));
};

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
  const p = db.query<Authored, [number]>("SELECT id, parent_id, created_by, author_tracker, author_id FROM tasks WHERE id = ?").get(t.parent_id);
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
