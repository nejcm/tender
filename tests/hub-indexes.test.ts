import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { RUN_EVENTS } from "../src/hub/runs";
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
  const p = plan(db, RUN_EVENTS);
  expect(p.match(/USING INDEX events_subject/g)).toHaveLength(2);
  expect(p).not.toContain("events_kind");
  db.close();
});
