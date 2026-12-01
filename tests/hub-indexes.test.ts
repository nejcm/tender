import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { MIGRATIONS, openHubDb, schemaVersion } from "../src/db";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

test("a claim's observed-area check, an ended attempt's question, sibling pacing, planner rollup and finding fan-out search an index", () => {
  const db = openHubDb(join(root, "hub.db"));
  const searches = {
    "SELECT i.name, a.paths FROM areas a JOIN identities i ON i.id = a.holder_id WHERE a.repo_id = 1 AND a.released_at IS NULL AND a.source = 'observed' AND a.expires_at > 0 ORDER BY a.id": /SEARCH a USING INDEX areas_active/,
    "UPDATE asks SET state = 'dismissed' WHERE task_id = (SELECT task_id FROM attempts WHERE id = 1) AND attempt_id = 1 AND kind = 'question' AND state = 'open'": /SEARCH asks USING INDEX asks_task/,
    "SELECT a.task_id, a.started_at FROM attempts a JOIN tasks s ON s.id = a.task_id WHERE s.parent_id = 1 AND s.id <> 2 ORDER BY a.started_at DESC LIMIT 1": /SEARCH s USING (COVERING )?INDEX tasks_parent/,
    "SELECT p.id FROM tasks p WHERE p.state = 'in_review' AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id) AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id AND c.state <> 'done')": /SEARCH c USING (COVERING )?INDEX tasks_parent/,
    "SELECT task_id FROM task_needs WHERE needs_task_id = 1 ORDER BY task_id": /SEARCH task_needs USING COVERING INDEX task_needs_needed/,
  };
  for (const [sql, want] of Object.entries(searches)) expect(plan(db, sql)).toMatch(want);
  db.close();
});

test("a task's run log reads its own and its attempts' events by subject, never by kind across the store", () => {
  const db = openHubDb(join(root, "hub.db"));
  const sql = `SELECT kind FROM (SELECT * FROM events WHERE subject_type IN ('task', 'run') AND subject_id = 1 UNION ALL SELECT e.* FROM attempts a JOIN events e ON e.subject_type = 'attempt' AND e.subject_id = a.id WHERE a.task_id = 1) e WHERE kind IN (SELECT value FROM json_each('["feedback-round"]')) ORDER BY id`;
  const p = plan(db, sql);
  expect(p.match(/USING INDEX events_subject/g)).toHaveLength(2);
  expect(p).not.toContain("events_kind");
  db.close();
});

test("a store at the version before these indexes gains them and keeps its tasks", () => {
  const file = join(root, "hub.db");
  const old = new Database(file);
  old.run("CREATE TABLE schema_version (version INTEGER NOT NULL)");
  for (const sql of MIGRATIONS.slice(0, 18)) old.run(sql);
  old.run("INSERT INTO schema_version VALUES (18)");
  old.run("INSERT INTO task_needs VALUES (2, 1)");
  old.close();
  for (const _ of [1, 2]) {
    const db = openHubDb(file);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('tasks_parent', 'task_needs_needed') ORDER BY name").all()).toEqual([{ name: "task_needs_needed" }, { name: "tasks_parent" }]);
    expect(db.query("SELECT * FROM task_needs").all()).toEqual([{ task_id: 2, needs_task_id: 1 }]);
    db.close();
  }
});
