import type { Database } from "bun:sqlite";
import { type Board, type BoardTask, CLOSED, INTAKE_KIND } from "../protocol";
import { type Route, safeRouted } from "./outbox";
import { CLAIMABLE, inSet } from "./tasks";

const LIMIT = 200;
const ROW = `SELECT t.id, r.slug AS repo, t.title, t.state, t.paused, x.external_id AS pr_key, ifnull(x.url, x.external_id) AS pr, a.cli, a.model, a.started_at, (SELECT count(*) FROM attempts WHERE task_id = t.id AND end_reason IS NOT 'given_back') AS attempts, t.created_at, t.updated_at
  FROM tasks t JOIN repos r ON r.id = t.repo_id
  LEFT JOIN external_refs x ON x.rowid = (SELECT max(rowid) FROM external_refs WHERE task_id = t.id AND kind = 'pr')
  LEFT JOIN attempts a ON a.id = (SELECT max(id) FROM attempts WHERE task_id = t.id AND end_reason IS NOT 'given_back')`;
type Row = Omit<BoardTask, "task" | "id" | "url" | "paused" | "pr_state" | "finished_at"> & { id: number; paused: number; pr_key: string | null; updated_at: number };

/** The tasks waiting to start and the latest finished ones, intake runs left out, in the repos of a token's scope. */
export function board(db: Database, route: Route, repos: string[]): Board {
  const scope: [number, string] = [repos.includes("*") ? 1 : 0, JSON.stringify(repos)];
  const where = (states: string) => `WHERE ${states} AND t.kind <> '${INTAKE_KIND}' AND (?1 OR r.slug IN (SELECT value FROM json_each(?2)))`;
  const finished = where(`t.state IN ${inSet(CLOSED)}`);
  const wire = ({ pr_key, updated_at, ...t }: Row): BoardTask => {
    const to = safeRouted(db, route, t.id);
    return {
      ...t,
      task: `T-${t.id}`,
      id: to?.hit?.ticket.id ?? to?.ref.external_id ?? `T-${t.id}`,
      paused: t.paused === 1,
      url: to?.ref.url || to?.hit?.ticket.url || null,
      pr_state: pr_key === null ? null : (db.query<{ state: NonNullable<BoardTask["pr_state"]> }, [string]>("SELECT state FROM prs WHERE url = ?").get(pr_key)?.state ?? null),
      finished_at: CLOSED.includes(t.state) ? updated_at : null,
    };
  };
  const read = (tail: string) => db.query<Row, [number, string]>(`${ROW} ${tail} LIMIT ${LIMIT}`).all(...scope).map(wire);
  return {
    queued: read(`${where(`(${CLAIMABLE} OR t.state = 'blocked')`)} ORDER BY ifnull(t.priority, 5), t.id`),
    finished: read(`${finished} ORDER BY t.updated_at DESC, t.id DESC`),
    finished_total: db.query<{ n: number }, [number, string]>(`SELECT count(*) AS n FROM tasks t JOIN repos r ON r.id = t.repo_id ${finished}`).get(...scope)!.n,
  };
}
