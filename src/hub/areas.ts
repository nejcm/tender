import type { Database } from "bun:sqlite";
import { append } from "../db";
import { globRe } from "../review/merge";
import { quote } from "../util";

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

/** The active exclusive areas other tasks than `taskId` hold in the repo. */
export const taken = (db: Database, at: number, repoId: number, taskId: number) =>
  db
    .query<{ task_id: number; paths: string }, [number, number, number]>("SELECT task_id, paths FROM areas WHERE repo_id = ? AND task_id <> ? AND mode = 'exclusive' AND released_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id")
    .all(repoId, taskId, at)
    .map((r) => ({ task: r.task_id, paths: JSON.parse(r.paths) as string[] }));

/** The tasks other than `taskId` holding an active exclusive area in the repo that overlaps `paths`. */
export const conflicts = (db: Database, at: number, repoId: number, taskId: number, paths: string[]) => [...new Set(taken(db, at, repoId, taskId).filter((r) => r.paths.some((g) => paths.some((p) => overlaps(g, p)))).map((r) => r.task))];

const listed = (paths: string[]) => (paths.length > 10 ? `${paths.slice(0, 10).join(", ")} and ${paths.length - 10} more` : paths.join(", "));

/** Why the gate sends back a PR of the attempt that changes `files`: paths outside the attempt's declared area, or inside another task's active exclusive one. */
export function trespass(db: Database, at: number, repoId: number, taskId: number, attemptId: number, files: string[]) {
  const hit = (globs: string[]) => files.filter((f) => globs.some((g) => globRe(g).test(f)));
  const own = db.query<{ paths: string }, [number, number]>("SELECT paths FROM areas WHERE task_id = ? AND holder_type = 'attempt' AND holder_id = ?").get(taskId, attemptId);
  const inside = own ? hit(JSON.parse(own.paths)) : files;
  const out = files.filter((f) => !inside.includes(f));
  const why = [...(out.length ? [`outside its declared area: ${listed(out)}`] : []), ...taken(db, at, repoId, taskId).flatMap((t) => (hit(t.paths).length ? [`inside T-${t.task}'s area: ${listed(hit(t.paths))}`] : []))];
  return why.length ? why.join("; ") : undefined;
}

/** What a claim's PR must keep to, as the claim answered it: its declared area's globs, and the other tasks' active exclusive ones; `coAuthor`, the trailer its commits carry. */
export type Bounds = { area?: string[]; taken: { task: string; paths: string[] }[]; coAuthor?: string };

/** A session clone's pre-push hook that gives the gate's `trespass` answer before the push, from the areas known at claim time; advice only, since the session controls its `.git`. */
export function prePush(base: string, { area, taken: others }: Bounds) {
  const grep = (flags: string, globs: string[]) => `grep -${flags} ${globs.map((g) => `-e ${quote(globRe(g).source.replaceAll("(?:", "(").replaceAll("\\/", "/"))}`).join(" ")}`;
  const say = (cmd: string, what: string) => `  hit=$(printf '%s\\n' "$files" | ${cmd}) && { echo ${quote(`tender: ${what}:`)} "$hit" >&2; bad=1; }`;
  return [
    "#!/bin/sh",
    "bad=0",
    "while read -r _ sha _ _; do",
    '  case $sha in *[!0]*) ;; *) continue ;; esac',
    `  files=$(git -c core.quotePath=false diff --no-renames --name-only ${quote(`refs/remotes/origin/${base}`)}..."$sha" --) && [ -n "$files" ] || continue`,
    ...(area ? [say(grep("Eiv", area), "outside this task's declared area")] : []),
    ...others.map((o) => say(grep("Ei", o.paths), `inside ${o.task}'s area`)),
    "done",
    "[ $bad = 0 ] || echo 'tender: the gate will send this PR back; push only paths in your area' >&2",
    "exit $bad",
    "",
  ].join("\n");
}

/** A session clone's prepare-commit-msg hook adding the `Co-authored-by` trailer once; advice only, like the pre-push hook. */
export const coAuthorHook = (trailer: string) => `#!/bin/sh\nexec git interpret-trailers --in-place --if-exists addIfDifferent --trailer ${quote(trailer)} "$1"\n`;

/** How long a node's report of its sessions' changed paths holds without a newer one. */
export const OBSERVED_MS = 3 * 60_000;

/** One session's or worker clone's changed paths; `ref` names a developer's session, `taskId` the task it works on, `attemptId` the clone's attempt, `truncated` a report cut to top-level directories. */
export type Observed = { repoId: number; paths: string[]; ref?: string; taskId?: number; attemptId?: number; truncated?: boolean };

/** Replaces the node's observed areas with each session's changed paths, anchored at the repo root. */
export function observe(db: Database, at: number, nodeId: number, seen: Observed[]) {
  db.run("DELETE FROM areas WHERE source = 'observed' AND holder_id = ?", [nodeId]);
  // The task goes in `observed_task`, not `task_id`, so it never counts as that task's claimed area.
  for (const s of seen) db.run("INSERT INTO areas (repo_id, holder_type, holder_id, paths, mode, source, expires_at, session_ref, observed_task, observed_attempt, truncated) VALUES (?, 'session', ?, ?, 'exclusive', 'observed', ?, ?, ?, ?, ?)", [s.repoId, nodeId, JSON.stringify(s.paths.map((p) => `/${p}`)), at + OBSERVED_MS, s.ref ?? null, s.taskId ?? null, s.attemptId ?? null, s.truncated ? 1 : null]);
}

/** The nodes whose unexpired observed areas in the repo overlap `paths`. */
export function observedBy(db: Database, at: number, repoId: number, paths: string[]) {
  const rows = db.query<{ name: string; paths: string }, [number, number]>("SELECT i.name, a.paths FROM areas a JOIN identities i ON i.id = a.holder_id WHERE a.repo_id = ? AND a.released_at IS NULL AND a.source = 'observed' AND a.expires_at > ? ORDER BY a.id").all(repoId, at);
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
