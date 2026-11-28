import type { Database } from "bun:sqlite";
import { append } from "../db";

/** Paths a claim declares it will edit: globs as `globRe` reads them; only two exclusive areas can conflict. */
export type Area = { paths: string[]; mode: "exclusive" | "shared" };

// The segments before the first wildcard, lowercased as globRe matches; a glob without "/" matches at any depth, so it fixes none.
function fixed(glob: string) {
  const g = glob.replace(/\/+$/, "");
  if (!g.includes("/")) return [];
  const segs = g.replace(/^\//, "").toLowerCase().split("/");
  const wild = segs.findIndex((s) => /[*?]/.test(s));
  return wild < 0 ? segs : segs.slice(0, wild);
}

/** Whether a path can match both globs: never false when one does, but true for some wildcard pairs that share none (`src/*.md`, `src/a.ts`). */
export function overlaps(a: string, b: string) {
  const [x, y] = [fixed(a), fixed(b)].sort((p, q) => p.length - q.length);
  return x!.every((s, i) => s === y![i]);
}

/** The tasks other than `taskId` holding an active exclusive area in the repo that overlaps `paths`. */
export function conflicts(db: Database, at: number, repoId: number, taskId: number, paths: string[]) {
  const rows = db.query<{ task_id: number; paths: string }, [number, number, number]>("SELECT task_id, paths FROM areas WHERE repo_id = ? AND task_id <> ? AND mode = 'exclusive' AND released_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id").all(repoId, taskId, at);
  return [...new Set(rows.filter((r) => (JSON.parse(r.paths) as string[]).some((g) => paths.some((p) => overlaps(g, p)))).map((r) => r.task_id))];
}

/** How long a node's report of its sessions' changed paths holds without a newer one. */
export const OBSERVED_MS = 3 * 60_000;

/** Replaces the node's observed areas with each session's changed paths, anchored at the repo root. */
export function observe(db: Database, at: number, nodeId: number, seen: { repoId: number; paths: string[] }[]) {
  db.run("DELETE FROM areas WHERE source = 'observed' AND holder_id = ?", [nodeId]);
  for (const s of seen) db.run("INSERT INTO areas (repo_id, holder_type, holder_id, paths, mode, source, expires_at) VALUES (?, 'session', ?, ?, 'exclusive', 'observed', ?)", [s.repoId, nodeId, JSON.stringify(s.paths.map((p) => `/${p}`)), at + OBSERVED_MS]);
}

/** The nodes whose unexpired observed areas in the repo overlap `paths`. */
export function observedBy(db: Database, at: number, repoId: number, paths: string[]) {
  const rows = db.query<{ name: string; paths: string }, [number, number]>("SELECT i.name, a.paths FROM areas a JOIN identities i ON i.id = a.holder_id WHERE a.repo_id = ? AND a.source = 'observed' AND a.expires_at > ? ORDER BY a.id").all(repoId, at);
  return [...new Set(rows.filter((r) => (JSON.parse(r.paths) as string[]).some((g) => paths.some((p) => overlaps(g, p)))).map((r) => r.name))];
}

export const holdArea = (db: Database, repoId: number, taskId: number, attemptId: number, fence: number, a: Area) =>
  void db.run("INSERT INTO areas (repo_id, holder_type, holder_id, task_id, paths, mode, source, fence) VALUES (?, 'attempt', ?, ?, ?, ?, 'declared', ?)", [repoId, attemptId, taskId, JSON.stringify(a.paths), a.mode, fence]);

/** Releases the task's areas and opens each task blocked on one of them, whose next claim checks again. */
export function freeAreas(db: Database, at: number, taskId: number) {
  if (!db.run("UPDATE areas SET released_at = ? WHERE task_id = ? AND released_at IS NULL", [at, taskId]).changes) return;
  const waiting = db
    .query<{ id: number }, [number]>(
      "SELECT t.id FROM tasks t JOIN events e ON e.id = (SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind = 'task.blocked') WHERE t.state = 'blocked' AND json_extract(e.data, '$.cause') = 'scope' AND ?1 IN (SELECT value FROM json_each(e.data, '$.held_by'))",
    )
    .all(taskId);
  for (const { id } of waiting) {
    db.run("UPDATE tasks SET state = 'open', updated_at = ? WHERE id = ?", [at, id]);
    append(db, { at, actorId: null, kind: "task.unblocked", subjectType: "task", subjectId: id, payload: { by: "hub", cause: "scope", released_by: taskId } });
  }
}
