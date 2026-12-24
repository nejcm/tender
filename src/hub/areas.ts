import type { Database } from "bun:sqlite";
import { append } from "../db";
import { matchesAny, trimSlashes } from "../review/glob";

/** Paths a claim declares it will edit: globs as `matchesAny` reads them; only two exclusive areas can conflict. */
export type Area = { paths: string[]; mode: "exclusive" | "shared" };

/** The glob's segments before its first wildcard, each ended by "/" and uppercased so units matchesAny folds together stay equal; a glob without "/" matches at any depth, so it fixes none. */
export function fixed(glob: string) {
  const g = trimSlashes(glob);
  if (!g.includes("/")) return "";
  const path = `${g.startsWith("/") ? g.slice(1) : g}/`;
  const wild = path.search(/[*?]/);
  return (wild < 0 ? path : path.slice(0, path.lastIndexOf("/", wild) + 1)).toUpperCase();
}

/** Tells of another glob's `fixed` segments whether a path can match both it and one of `globs`: never false when one does, but true for some wildcard pairs that share none (`src/*.md`, `src/a.ts`). */
export function overlapping(globs: readonly string[]) {
  // An entry that extends another is dropped, so of the sorted rest only the two neighbours of a place can extend, or be extended by, what belongs there.
  const starts: string[] = [];
  for (const s of globs.map(fixed).sort()) if (!starts.length || !s.startsWith(starts.at(-1)!)) starts.push(s);
  return (other: string) => {
    let [low, high] = [0, starts.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (starts[mid]! < other) low = mid + 1;
      else high = mid;
    }
    return !!starts[low]?.startsWith(other) || (low > 0 && other.startsWith(starts[low - 1]!));
  };
}

/** The active exclusive areas other tasks than `taskId` hold in the repo. */
export const taken = (db: Database, at: number, repoId: number, taskId: number) =>
  db
    .query<{ task_id: number; paths: string }, [number, number, number]>("SELECT task_id, paths FROM areas WHERE repo_id = ? AND task_id <> ? AND mode = 'exclusive' AND released_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id")
    .all(repoId, taskId, at)
    .map((r) => ({ task: r.task_id, paths: JSON.parse(r.paths) as string[] }));

/** The tasks other than `taskId` holding an active exclusive area in the repo that overlaps `paths`. */
export function conflicts(db: Database, at: number, repoId: number, taskId: number, paths: string[]) {
  const meets = overlapping(paths);
  return [...new Set(taken(db, at, repoId, taskId).filter((r) => r.paths.some((g) => meets(fixed(g)))).map((r) => r.task))];
}

const listed = (paths: string[]) => (paths.length > 10 ? `${paths.slice(0, 10).join(", ")} and ${paths.length - 10} more` : paths.join(", "));

/** Why the gate sends back a PR of the attempt that changes `files`: paths outside the attempt's declared area, or inside another task's active exclusive one. */
export function trespass(db: Database, at: number, repoId: number, taskId: number, attemptId: number, files: string[]) {
  const own = db.query<{ paths: string }, [number, number]>("SELECT paths FROM areas WHERE task_id = ? AND holder_type = 'attempt' AND holder_id = ?").get(taskId, attemptId);
  const area = own && (JSON.parse(own.paths) as string[]);
  const out = area ? files.filter((f) => !matchesAny(area, f)) : [];
  const others = taken(db, at, repoId, taskId).map((t) => ({ task: t.task, files: files.filter((f) => matchesAny(t.paths, f)) }));
  const why = [...(out.length ? [`outside its declared area: ${listed(out)}`] : []), ...others.filter((t) => t.files.length).map((t) => `inside T-${t.task}'s area: ${listed(t.files)}`)];
  return why.length ? why.join("; ") : undefined;
}

/** How long a node's report of its sessions' changed paths holds without a newer one. */
export const OBSERVED_MS = 3 * 60_000;

/** Who cut a report's paths to top-level directories, as bits: its node, over 100 paths, or the hub, for their characters alone. */
export const CUT = { node: 1, hub: 2 };

/** One session's or worker clone's changed paths; `ref` names a developer's session, `taskId` the task it works on, `attemptId` the clone's attempt, `truncated` the `CUT` bits of a report cut to top-level directories. */
export type Observed = { repoId: number; paths: string[]; ref?: string; taskId?: number; attemptId?: number; truncated?: number };

/** Replaces the node's observed areas with each session's changed paths, anchored at the repo root. */
export function observe(db: Database, at: number, nodeId: number, seen: Observed[]) {
  db.run("DELETE FROM areas WHERE source = 'observed' AND holder_id = ?", [nodeId]);
  // The task goes in `observed_task`, not `task_id`, so it never counts as that task's claimed area.
  for (const s of seen) db.run("INSERT INTO areas (repo_id, holder_type, holder_id, paths, mode, source, expires_at, session_ref, observed_task, observed_attempt, truncated) VALUES (?, 'session', ?, ?, 'exclusive', 'observed', ?, ?, ?, ?, ?)", [s.repoId, nodeId, JSON.stringify(s.paths.map((p) => `/${p}`)), at + OBSERVED_MS, s.ref ?? null, s.taskId ?? null, s.attemptId ?? null, s.truncated || null]);
}

/** SQL: repo `?1`'s observed areas unexpired at `?2`, with their nodes. */
export const OBSERVED = "SELECT i.name, a.paths FROM areas a JOIN identities i ON i.id = a.holder_id WHERE a.repo_id = ? AND a.released_at IS NULL AND a.source = 'observed' AND a.expires_at > ? ORDER BY a.id";

/** The nodes whose unexpired observed areas in the repo overlap `paths`. */
export function observedBy(db: Database, at: number, repoId: number, paths: string[]) {
  const rows = db.query<{ name: string; paths: string }, [number, number]>(OBSERVED).all(repoId, at);
  const meets = overlapping(paths);
  return [...new Set(rows.filter((r) => (JSON.parse(r.paths) as string[]).some((g) => meets(fixed(g)))).map((r) => r.name))];
}

export const holdArea = (db: Database, repoId: number, taskId: number, attemptId: number, fence: number, a: Area) =>
  void db.run("INSERT INTO areas (repo_id, holder_type, holder_id, task_id, paths, mode, source, fence) VALUES (?, 'attempt', ?, ?, ?, ?, 'declared', ?)", [repoId, attemptId, taskId, JSON.stringify(a.paths), a.mode, fence]);

/** SQL: the tasks blocked last on an area task `?1` held. */
export const SCOPE_WAITING = "SELECT t.id FROM tasks t JOIN events e ON e.id = (SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind = 'task.blocked') WHERE t.state = 'blocked' AND json_extract(e.data, '$.cause') = 'scope' AND ?1 IN (SELECT value FROM json_each(e.data, '$.held_by'))";

/** Releases the task's areas and opens each task blocked on one of them, whose next claim checks again. */
export function freeAreas(db: Database, at: number, taskId: number) {
  if (!db.run("UPDATE areas SET released_at = ? WHERE task_id = ? AND released_at IS NULL", [at, taskId]).changes) return;
  const waiting = db.query<{ id: number }, [number]>(SCOPE_WAITING).all(taskId);
  for (const { id } of waiting) {
    db.run("UPDATE tasks SET state = 'open', updated_at = ? WHERE id = ?", [at, id]);
    append(db, { at, actorId: null, kind: "task.unblocked", subjectType: "task", subjectId: id, payload: { by: "hub", cause: "scope", released_by: taskId } });
  }
}
