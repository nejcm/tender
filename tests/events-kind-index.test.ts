import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { MIGRATIONS, openHubDb, schemaVersion } from "../src/db";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

// The intake reads of guardrail candidates, judge verdicts and the dashboard's history.
const BY_KIND = [
  `SELECT f.repo, f.ticket, max(f.at), (SELECT json_extract(m.data, '$.pr') FROM events m WHERE m.kind IN ('merged', 'done') AND m.repo = f.repo AND m.ticket = f.ticket AND m.actor_id IS NULL AND m.at >= '2026' AND json_extract(m.data, '$.pr') IS NOT NULL ORDER BY m.id DESC LIMIT 1) AS pr
   FROM events f WHERE f.kind = 'feedback-round' AND (f.actor_id IS NULL OR f.subject_type = 'attempt') GROUP BY f.repo, f.ticket HAVING pr IS NOT NULL ORDER BY max(f.id)`,
  "SELECT 1 FROM events WHERE kind = 'judge' AND repo = 'acme/web' AND ticket = 'gh-1' AND actor_id IS NULL",
  "SELECT json_extract(data, '$.rule'), count(*) FROM events WHERE kind = 'recheck' GROUP BY 1",
  "SELECT max(at) FROM events WHERE kind = 'judge'",
  "SELECT 1 FROM events WHERE kind = 'guardrail' AND repo = 'acme/web' AND once = 'x' AND actor_id IS NULL",
];

test("intake's reads of one kind's events search the kind index instead of scanning events", () => {
  const db = openHubDb(join(root, "hub.db"));
  for (const sql of BY_KIND) {
    expect(plan(db, sql)).toMatch(/SEARCH (events|f) USING (COVERING )?INDEX events_kind/);
    expect(plan(db, sql)).not.toMatch(/SCAN (events|f|m)\b/);
  }
  db.close();
});

test("a store at the version before the index gains it and keeps its events", () => {
  const file = join(root, "hub.db");
  const old = new Database(file);
  old.run("CREATE TABLE schema_version (version INTEGER NOT NULL)");
  for (const sql of MIGRATIONS.slice(0, 17)) old.run(sql);
  old.run("INSERT INTO schema_version VALUES (17)");
  old.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-1', 'judge')");
  old.close();
  for (const _ of [1, 2]) {
    const db = openHubDb(file);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'events_kind'").get()).toBeTruthy();
    expect(db.query("SELECT kind FROM events").all()).toEqual([{ kind: "judge" }]);
    db.close();
  }
});
