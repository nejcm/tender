import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

const HOT = [
  "SELECT json_extract(data, '$.pr') FROM events WHERE subject_type = 'task' AND subject_id = 1 AND kind = 'task.in_review' AND json_extract(data, '$.attempt_id') = 2 ORDER BY id DESC LIMIT 1",
  "SELECT actor_id FROM events WHERE subject_type = 'task' AND subject_id = 1 AND kind IN ('task.canceled', 'task.blocked') ORDER BY id DESC LIMIT 1",
  "SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = 1 AND kind = 'task.blocked'",
  "SELECT count(*) FROM events WHERE subject_type = 'task' AND subject_id = 1 AND kind = 'task.requeued' AND id > 5",
  "SELECT kind FROM events WHERE subject_type IN ('task', 'run') AND subject_id = 1 AND kind IN ('a', 'b') ORDER BY id",
  "SELECT 1 FROM events e WHERE e.kind = 'agent.joined' AND e.subject_type = 'identity' AND e.subject_id = 1",
];

const FEED = `SELECT e.id FROM events e
  LEFT JOIN tasks t ON e.subject_type = 'task' AND t.id = e.subject_id
  LEFT JOIN repos r ON r.id = t.repo_id
  LEFT JOIN identities i ON e.subject_type = 'identity' AND i.id = e.subject_id
  WHERE e.id > 1 AND e.id <= 9 AND ((e.subject_type = 'task' AND (0 OR r.slug IN (SELECT value FROM json_each('[]')))) OR (e.subject_type = 'identity' AND 1 IN (i.id, i.owner_id)))
  ORDER BY e.id LIMIT 100`;

test("queries for one subject's events search the subject index instead of scanning events", () => {
  const db = openHubDb(join(root, "hub.db"));
  for (const sql of HOT) {
    expect(plan(db, sql)).toMatch(/SEARCH e(vents)? USING (COVERING )?INDEX events_subject/);
    expect(plan(db, sql)).not.toMatch(/SCAN e(vents)?\b/);
  }
  expect(plan(db, HOT[0]!)).not.toContain("TEMP B-TREE");
  expect(plan(db, FEED)).toContain("USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
  db.close();
});
